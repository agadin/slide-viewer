/**
 * The web build's static tile tree (issue #4), as written by `cargo run --example webexport`
 * (src-tauri/src/web.rs):
 *
 *   <root>/catalog.json                    { tileSize, bytes, slides: [{ slug, name, width, height, … }] }
 *   <root>/slides/<slug>/info.json         the desktop SourceInfo fields + name, tileSize, maxLevel, associatedFiles
 *   <root>/slides/<slug>/<level>/<x>_<y>.jpg   Deep-Zoom levels (0 = 1×1, maxLevel = full resolution), z plane 0
 *   <root>/slides/<slug>/thumb.jpg         256 px, what the folder browser shows
 *   <root>/slides/<slug>/assoc/<name>.jpg  associated images
 *
 * Pure helpers for web.ts (tested in tests/web-platform.test.ts): the catalog as the browser's folder,
 * info.json → SlideInfo, and slide regions composited from tiles the way the desktop's Rust
 * `region_from_tiles` does it (src-tauri/src/source/mod.rs), with a canvas (browsers) or plain RGBA
 * arrays (no canvas: tests).
 */
import type { LevelInfo, ScanEntry, SlideInfo, ZPlane } from "../types";
import type { ImgFormat, RegionRect } from "./types";

// ---------------------------------------------------------------- the catalog and info.json

export interface CatalogSlide {
  slug: string;
  name: string;
  width: number;
  height: number;
  mppX: number;
  mppY: number;
  calibrated: boolean;
  vendor: string | null;
  tiles: number;
  bytes: number;
  /** optional folder inside the library ("a/b"); the converter writes none yet */
  dir?: string;
}

export interface Catalog {
  tileSize: number;
  bytes: number;
  slides: CatalogSlide[];
}

/** slides/<slug>/info.json */
export interface WebSlideInfo extends Omit<SlideInfo, "id" | "path"> {
  name: string;
  tileFormat: string;
  tiles: number;
  bytes: number;
  associatedFiles: { name: string; file: string }[];
}

/** the folder the browser shows for the catalog */
export const LIBRARY = "/Slide Library";

/** the virtual path of each catalog slide (`/Slide Library/VMS104.ndpi`); unique even when names repeat */
export function slidePaths(slides: CatalogSlide[]): Map<string, CatalogSlide> {
  const out = new Map<string, CatalogSlide>();
  for (const s of slides) {
    const dir = (s.dir ?? "").replace(/^\/+|\/+$/g, "");
    const base = `${LIBRARY}${dir ? `/${dir}` : ""}/`;
    let p = `${base}${s.name}`;
    if (out.has(p)) p = `${base}${s.name} (${s.slug})`;
    out.set(p, s);
  }
  return out;
}

const extOf = (name: string) => {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i).toLowerCase() : "";
};

/** number of annotations in an .ndpa text (its ndpviewstate elements, as scan.rs counts them) */
export const countViewstates = (xml: string) => (xml.match(/<ndpviewstate\b/g) ?? []).length;

/** a catalog slide as the browser's ScanEntry (annotation: the stored .ndpa text, if any) */
export function scanEntry(path: string, s: CatalogSlide, annotation: { path: string; text: string } | null): ScanEntry {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return {
    path,
    name,
    dir: (s.dir ?? "").replace(/^\/+|\/+$/g, ""),
    ext: extOf(s.name),
    size: s.bytes ?? 0,
    modifiedMs: 0,
    annotationPath: annotation ? annotation.path : null,
    annotationCount: annotation ? countViewstates(annotation.text) : null,
  };
}

/**
 * info.json → the SlideInfo `open_slide` returns on the desktop (same keys, same order). Only what was
 * exported is offered: focal plane 0, no time points, series 0, and the associated images that have a file.
 */
export function toSlideInfo(id: number, path: string, w: WebSlideInfo): SlideInfo {
  const plane: ZPlane = w.zPlanes?.find((p) => p.index === 0) ?? w.zPlanes?.[0] ?? { index: 0, offsetNm: null, label: "Z 1" };
  return {
    id,
    path,
    tileSize: w.tileSize,
    maxLevel: w.maxLevel,
    format: w.format,
    vendor: w.vendor ?? null,
    width: w.width,
    height: w.height,
    mppX: w.mppX,
    mppY: w.mppY,
    calibrated: w.calibrated,
    xOffsetNm: w.xOffsetNm ?? 0,
    yOffsetNm: w.yOffsetNm ?? 0,
    levels: (w.levels ?? []).map((l: LevelInfo) => ({ width: l.width, height: l.height, downsample: l.downsample })),
    zPlanes: [{ ...plane, index: 0 }],
    associated: (w.associatedFiles ?? []).map((a) => a.name),
    timePoints: [],
    series: [],
    seriesIndex: 0,
    seriesKind: w.seriesKind ?? "Image",
  };
}

// ---------------------------------------------------------------- regions from tiles (mirrors source/mod.rs)

/** largest stitched canvas (the desktop's MAX_STITCH_PIXELS) */
export const MAX_STITCH_PIXELS = 8192 * 8192;

/** Deep-Zoom level of full resolution */
export const dzMaxLevel = (w: number, h: number) => Math.ceil(Math.log2(Math.max(w, h, 1)));

/** size of Deep-Zoom `level` and its downsample from level 0 */
export function dzLevelSize(w: number, h: number, level: number): { lw: number; lh: number; ds: number } {
  const ds = 2 ** Math.max(0, dzMaxLevel(w, h) - level);
  return { lw: Math.ceil(w / ds), lh: Math.ceil(h / ds), ds };
}

/** the size slide_overview / the Rust `fit` produce (never upscales) */
export function fit(w: number, h: number, maxPx: number): { width: number; height: number } {
  const s = Math.min(1, maxPx / Math.max(w, h, 1));
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
}

export interface RegionPlan {
  level: number;
  /** stitched canvas at `level` (white where no tile covers it) */
  width: number;
  height: number;
  /** tiles to draw and where their top-left goes on the canvas (may be negative) */
  tiles: { x: number; y: number; px: number; py: number }[];
  outWidth: number;
  outHeight: number;
}

/**
 * Which tiles a level-0 rect needs, as the desktop's `region_from_tiles`: the Deep-Zoom level just finer
 * than the output, its tiles stitched on a white canvas covering the rect, then resized to out size.
 */
export function planRegion(img: { width: number; height: number; tileSize: number }, r: RegionRect): RegionPlan {
  const x = Math.round(r.x), y = Math.round(r.y), w = Math.round(r.width), h = Math.round(r.height);
  const outWidth = Math.round(r.outWidth), outHeight = Math.round(r.outHeight);
  if (w <= 0 || h <= 0 || outWidth <= 0 || outHeight <= 0) throw new Error("empty region");
  const T = img.tileSize;
  const max = dzMaxLevel(img.width, img.height);
  const need = Math.max(1, Math.min(w / outWidth, h / outHeight));
  const drop = Math.max(0, Math.floor(Math.log2(need)));
  const level = Math.max(0, max - drop);
  const { lw, lh, ds } = dzLevelSize(img.width, img.height, level);
  const lx0 = Math.min(Math.max(0, Math.floor(x / ds)), lw);
  const ly0 = Math.min(Math.max(0, Math.floor(y / ds)), lh);
  const lx1 = Math.min(Math.max(0, Math.ceil((x + w) / ds)), lw);
  const ly1 = Math.min(Math.max(0, Math.ceil((y + h) / ds)), lh);
  const width = Math.max(1, Math.ceil(w / ds));
  const height = Math.max(1, Math.ceil(h / ds));
  if (width * height > MAX_STITCH_PIXELS) throw new Error("region too large");
  const tiles: RegionPlan["tiles"] = [];
  if (lx1 > lx0 && ly1 > ly0) {
    const ox = Math.floor(x / ds), oy = Math.floor(y / ds);
    for (let ty = Math.floor(ly0 / T); ty <= Math.floor((ly1 - 1) / T); ty++)
      for (let tx = Math.floor(lx0 / T); tx <= Math.floor((lx1 - 1) / T); tx++) tiles.push({ x: tx, y: ty, px: tx * T - ox, py: ty * T - oy });
  }
  return { level, width, height, tiles, outWidth, outHeight };
}

// ---------------------------------------------------------------- pixels

/** decoded RGBA pixels */
export interface Rgba {
  width: number;
  height: number;
  data: Uint8Array | Uint8ClampedArray;
}

/** Turns fetched image bytes into the requested encoding: the canvas one in browsers, `pureImaging` without. */
export interface Imaging {
  /** stitch the plan's tiles (bytes from `tile`), resize to its out size, encode */
  compose(plan: RegionPlan, tile: (x: number, y: number) => Promise<Uint8Array>, format: ImgFormat): Promise<Uint8Array>;
  /** one image (e.g. an associated image), fitted into maxPx when given, encoded */
  convert(bytes: Uint8Array, maxPx: number | undefined, format: ImgFormat): Promise<Uint8Array>;
}

/** run `jobs` with at most `n` at a time */
async function pool<T>(items: T[], n: number, job: (t: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) await job(items[i++]);
    }),
  );
}

const TILE_FETCHES = 8;

/** a white RGBA image */
export function whiteRgba(width: number, height: number): Rgba {
  return { width, height, data: new Uint8Array(width * height * 4).fill(255) };
}

/** copy `src` onto `dst` with its top-left at (px, py), clipped */
export function blit(dst: Rgba, src: Rgba, px: number, py: number) {
  const x0 = Math.max(0, px), y0 = Math.max(0, py);
  const x1 = Math.min(dst.width, px + src.width), y1 = Math.min(dst.height, py + src.height);
  if (x1 <= x0 || y1 <= y0) return;
  for (let y = y0; y < y1; y++) {
    const s = ((y - py) * src.width + (x0 - px)) * 4;
    dst.data.set(src.data.subarray(s, s + (x1 - x0) * 4), (y * dst.width + x0) * 4);
  }
}

/** one pass of a separable triangle (bilinear, widened when shrinking) resize along x */
function resizeX(src: Rgba, ow: number): Rgba {
  const { width: sw, height: h } = src;
  const out = new Uint8Array(ow * h * 4);
  const ratio = sw / ow;
  const scale = Math.max(1, ratio);
  for (let x = 0; x < ow; x++) {
    const c = (x + 0.5) * ratio;
    const lo = Math.max(0, Math.floor(c - scale)), hi = Math.min(sw - 1, Math.ceil(c + scale));
    const ws: number[] = [];
    let sum = 0;
    for (let i = lo; i <= hi; i++) {
      const v = Math.max(0, 1 - Math.abs((i + 0.5 - c) / scale));
      ws.push(v);
      sum += v;
    }
    for (let y = 0; y < h; y++) {
      for (let k = 0; k < 4; k++) {
        let acc = 0;
        for (let i = lo; i <= hi; i++) acc += src.data[(y * sw + i) * 4 + k] * ws[i - lo];
        out[(y * ow + x) * 4 + k] = Math.min(255, Math.max(0, Math.round(sum ? acc / sum : src.data[(y * sw + Math.min(sw - 1, Math.floor(c))) * 4 + k])));
      }
    }
  }
  return { width: ow, height: h, data: out };
}

function transpose(src: Rgba): Rgba {
  const { width: w, height: h } = src;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) for (let k = 0; k < 4; k++) out[(x * h + y) * 4 + k] = src.data[(y * w + x) * 4 + k];
  return { width: h, height: w, data: out };
}

/** resize with a triangle filter (like the desktop's FilterType::Triangle); same size: unchanged */
export function resizeRgba(src: Rgba, ow: number, oh: number): Rgba {
  if (src.width === ow && src.height === oh) return src;
  return transpose(resizeX(transpose(resizeX(src, ow)), oh));
}

// ---- PNG (for the canvas-less path; browsers use the canvas encoder)

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (b: Uint8Array) => {
  let c = 0xffffffff;
  for (const v of b) c = CRC[(c ^ v) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

async function zlib(data: Uint8Array): Promise<Uint8Array> {
  const s = new Blob([data as BlobPart]).stream().pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

/** an RGBA PNG (8 bit, no filter) */
export async function encodePng(img: Rgba): Promise<Uint8Array> {
  const { width: w, height: h } = img;
  const raw = new Uint8Array((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) raw.set(img.data.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  const chunk = (type: string, body: Uint8Array) => {
    const out = new Uint8Array(12 + body.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, body.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(body, 8);
    dv.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", await zlib(raw)), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

async function encodeRgba(img: Rgba, format: ImgFormat): Promise<Uint8Array> {
  if (format === "rgba") return new Uint8Array(img.data);
  if (format === "png") return encodePng(img);
  throw new Error("JPEG output needs a canvas");
}

/** Plain-array imaging (no canvas): `decode` turns fetched bytes into RGBA. JPEG output is unavailable. */
export function pureImaging(decode: (bytes: Uint8Array) => Promise<Rgba>): Imaging {
  return {
    async compose(plan, tile, format) {
      const canvas = whiteRgba(plan.width, plan.height);
      await pool(plan.tiles, TILE_FETCHES, async (t) => blit(canvas, await decode(await tile(t.x, t.y)), t.px, t.py));
      return encodeRgba(resizeRgba(canvas, plan.outWidth, plan.outHeight), format);
    },
    async convert(bytes, maxPx, format) {
      let img = await decode(bytes);
      if (maxPx) {
        const f = fit(img.width, img.height, maxPx);
        img = resizeRgba(img, f.width, f.height);
      }
      return encodeRgba(img, format);
    },
  };
}

// ---- canvas (browsers)

type Canvas2D = OffscreenCanvasRenderingContext2D;

async function canvasOut(c: OffscreenCanvas, format: ImgFormat): Promise<Uint8Array> {
  if (format === "rgba") {
    const g = c.getContext("2d") as Canvas2D;
    return new Uint8Array(g.getImageData(0, 0, c.width, c.height).data.buffer);
  }
  const blob = await c.convertToBlob(format === "png" ? { type: "image/png" } : { type: "image/jpeg", quality: 0.9 });
  return new Uint8Array(await blob.arrayBuffer());
}

function resizedCanvas(src: OffscreenCanvas | ImageBitmap, ow: number, oh: number): OffscreenCanvas {
  const o = new OffscreenCanvas(ow, oh);
  const g = o.getContext("2d") as Canvas2D;
  g.imageSmoothingEnabled = true;
  g.imageSmoothingQuality = "high";
  g.drawImage(src, 0, 0, ow, oh);
  return o;
}

const bitmap = (bytes: Uint8Array) => createImageBitmap(new Blob([bytes as BlobPart]));

/** OffscreenCanvas imaging: tiles decode in the browser and resizing is the canvas's own smoothing */
export function canvasImaging(): Imaging {
  return {
    async compose(plan, tile, format) {
      const c = new OffscreenCanvas(plan.width, plan.height);
      const g = c.getContext("2d", { willReadFrequently: format === "rgba" }) as Canvas2D;
      g.fillStyle = "#ffffff";
      g.fillRect(0, 0, plan.width, plan.height);
      await pool(plan.tiles, TILE_FETCHES, async (t) => {
        const b = await bitmap(await tile(t.x, t.y));
        g.drawImage(b, t.px, t.py);
        b.close();
      });
      const out = plan.width === plan.outWidth && plan.height === plan.outHeight ? c : resizedCanvas(c, plan.outWidth, plan.outHeight);
      return canvasOut(out, format);
    },
    async convert(bytes, maxPx, format) {
      const b = await bitmap(bytes);
      const f = maxPx ? fit(b.width, b.height, maxPx) : { width: b.width, height: b.height };
      const c = resizedCanvas(b, f.width, f.height);
      b.close();
      return canvasOut(c, format);
    },
  };
}

/** what this page can use: the canvas when there is one */
export const defaultImaging = (): Imaging =>
  typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap !== "undefined"
    ? canvasImaging()
    : pureImaging(async () => {
        throw new Error("no image decoder in this environment");
      });
