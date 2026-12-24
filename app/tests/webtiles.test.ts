// The web version's pictures (lib/platform/webtiles.ts): which tiles a view needs and where they go, resizing, and
// the canvas path browsers use. And thumbnails (lib/thumbs.ts): never another slide's picture.
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { eq, ok, test } from "./harness";
import { platform } from "../src/lib/backend";
import {
  blit, canvasImaging, countViewstates, dzLevelSize, dzMaxLevel, fit, LIBRARY, planRegion, pureImaging, resizeRgba, scanEntry, slidePaths, toSlideInfo, whiteRgba,
  type CatalogSlide, type RegionPlan, type Rgba, type WebSlideInfo,
} from "../src/lib/platform/webtiles";
import { clearThumbFailures, TaskQueue, thumbKey, useThumb } from "../src/lib/thumbs";
import type { ScanEntry } from "../src/lib/types";

const failure = (f: () => unknown) => {
  try {
    f();
    return "";
  } catch (e) {
    return String(e);
  }
};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the library

const S = (slug: string, name: string, dir?: string): CatalogSlide => ({ slug, name, width: 1, height: 1, mppX: 1, mppY: 1, calibrated: true, vendor: null, tiles: 1, bytes: 7, dir });

test("web library: every slide has its own path, also with the same name", () => {
  eq([...slidePaths([S("a", "K.ndpi"), S("b", "K.ndpi"), S("c", "K.ndpi", "/Week 1/x/")])].map(([p, s]) => [p, s.slug]), [[`${LIBRARY}/K.ndpi`, "a"], [`${LIBRARY}/K.ndpi (b)`, "b"], [`${LIBRARY}/Week 1/x/K.ndpi`, "c"]], "paths");
  const e = scanEntry(`${LIBRARY}/w/K.NDPI (b)`, S("b", "K.NDPI", "/w/"), { path: "p.ndpa", text: "<ndpviewstate id='1'/><ndpviewstate/><ndpviewstates/>" });
  eq([e.name, e.dir, e.ext, e.size, e.annotationPath, e.annotationCount], ["K.NDPI (b)", "w", ".ndpi", 7, "p.ndpa", 2], "as the browser shows it, with its annotations counted");
  eq([scanEntry("/x", S("b", "noext"), null).ext, scanEntry("/x", S("b", ".hidden"), null).ext, scanEntry("/x", S("b", "x.y"), null).annotationCount], ["", "", null], "no extension; no annotation file");
  eq(countViewstates(""), 0, "none in an empty file");
});

test("web slides: a sparse info.json is filled in", () => {
  const w = { width: 5, height: 6, tileSize: 512, maxLevel: 3, mppX: 1, mppY: 2, calibrated: false, format: "f" } as WebSlideInfo;
  const i = toSlideInfo(3, "/p", w);
  eq([i.id, i.path, i.vendor, i.xOffsetNm, i.yOffsetNm, i.levels, i.associated, i.seriesKind, i.zPlanes], [3, "/p", null, 0, 0, [], [], "Image", [{ index: 0, offsetNm: null, label: "Z 1" }]], "defaults");
  const z = (index: number) => ({ index, offsetNm: index * 10, label: `p${index}` });
  eq(toSlideInfo(1, "/p", { ...w, zPlanes: [z(1), z(0)] }).zPlanes, [z(0)], "plane 0 wherever it is listed");
  eq(toSlideInfo(1, "/p", { ...w, zPlanes: [z(4)] }).zPlanes, [{ index: 0, offsetNm: 40, label: "p4" }], "the only plane is number 0 here");
  const o = toSlideInfo(1, "/p", { ...w, xOffsetNm: 12, yOffsetNm: -5, vendor: "v" });
  eq([o.xOffsetNm, o.yOffsetNm, o.vendor], [12, -5, "v"], "offsets kept: annotations depend on them");
  eq(toSlideInfo(1, "/p", { ...w, levels: [{ width: 5, height: 6, downsample: 1 }] }).levels, [{ width: 5, height: 6, downsample: 1 }], "levels");
});

// ---------------------------------------------------------------- tiles

test("web tiles: levels halve from full size, rounded up", () => {
  eq([1, 2, 3, 1024, 1025].map((n) => dzMaxLevel(n, 1)), [0, 1, 2, 10, 11], "number of halvings down to one pixel");
  eq([dzLevelSize(1025, 600, 11), dzLevelSize(1025, 600, 10), dzLevelSize(1025, 600, 0)], [{ lw: 1025, lh: 600, ds: 1 }, { lw: 513, lh: 300, ds: 2 }, { lw: 1, lh: 1, ds: 2048 }], "sizes");
  eq([fit(4000, 1000, 100), fit(50, 40, 100), fit(10000, 1, 100)], [{ width: 100, height: 25 }, { width: 50, height: 40 }, { width: 100, height: 1 }], "fitted: never enlarged, never empty");
});

test("web tiles: which tiles a view needs, and where they go", () => {
  const img = { width: 4096, height: 2048, tileSize: 512 }; // full size is level 12
  const plan = (x: number, y: number, width: number, height: number, outWidth: number, outHeight: number) => planRegion(img, { x, y, width, height, outWidth, outHeight });
  const p = plan(500, 512, 512, 512, 512, 512);
  eq([p.level, p.width, p.height, p.tiles], [12, 512, 512, [{ x: 0, y: 1, px: -500, py: 0 }, { x: 1, y: 1, px: 12, py: 0 }]], "1:1: two tiles across; not the row above or below");
  eq(plan(0, 0, 2048, 1024, 512, 256).level, 10, "a quarter of the size: two levels down");
  eq(plan(0, 0, 1024, 1024, 256, 256).tiles, [{ x: 0, y: 0, px: 0, py: 0 }], "at a quarter size: only the tile in view");
  eq([plan(0, 0, 1023, 1023, 512, 512).level, plan(0, 0, 1024, 1024, 512, 512).level], [12, 11], "never a level coarser than the picture asked for");
  eq(plan(0, 0, 2048, 512, 512, 512).level, 12, "judged by the side shrunk least");
  eq(plan(0, 0, 100, 100, 400, 400).level, 12, "enlarged: full size");
  const left = plan(-100, -50, 300, 200, 300, 200);
  eq(left.tiles, [{ x: 0, y: 0, px: 100, py: 50 }], "starting outside the slide: the tile is moved in, leaving white");
  const q = plan(2048, 1024, 2048, 1024, 512, 256);
  eq([q.width, q.height, q.tiles], [512, 256, [{ x: 1, y: 0, px: 0, py: -256 }]], "a quarter size, bottom right: one tile of level 10");
  eq([plan(5000, 0, 100, 100, 100, 100).tiles, plan(0, -200, 100, 100, 100, 100).tiles], [[], []], "beside the slide: no tiles, all white");
  for (const bad of [[0, 5, 5, 5], [5, 0, 5, 5], [5, 5, 0, 5], [5, 5, 5, 0]] as const) ok(/empty region/.test(failure(() => plan(0, 0, ...bad))), `refused: ${bad}`);
  const big = { width: 100_000, height: 100_000, tileSize: 512 };
  const huge = (n: number) => failure(() => planRegion(big, { x: 0, y: 0, width: n, height: 8192, outWidth: n, outHeight: 8192 }));
  eq([huge(8192), /too large/.test(huge(8193))], ["", true], "the largest picture is 8192 × 8192");
});

const grey = (width: number, height: number, v: number[]): Rgba => ({ width, height, data: new Uint8Array(v.flatMap((x) => [x, x, x, 255])) });
const values = (r: Rgba) => Array.from({ length: r.width * r.height }, (_, i) => r.data[i * 4]);

test("web tiles: tiles are clipped where they overlap the edge of the picture", () => {
  const paste = (px: number, py: number) => {
    const d = grey(3, 2, [0, 0, 0, 0, 0, 0]);
    blit(d, grey(2, 2, [1, 2, 3, 4]), px, py);
    return values(d);
  };
  eq([paste(0, 0), paste(2, 1), paste(-1, -1), paste(1, 0)], [[1, 2, 0, 3, 4, 0], [0, 0, 0, 0, 0, 1], [4, 0, 0, 0, 0, 0], [0, 1, 2, 0, 3, 4]], "each corner");
  eq([paste(3, 0), paste(0, 2), paste(-2, 0)], Array(3).fill([0, 0, 0, 0, 0, 0]), "wholly outside");
  eq(values(whiteRgba(2, 1)), [255, 255], "white to start with");
});

test("web tiles: resizing averages when shrinking and blends when enlarging", () => {
  // half size: each result pixel is centred between two pixels, weights ¼ ¾ ¾ ¼ over those that exist
  eq(values(resizeRgba(grey(4, 1, [0, 40, 80, 120]), 2, 1)), [29, 91], "(¾·0 + ¾·40 + ¼·80) / 1¾ = 28.6…");
  eq(values(resizeRgba(grey(2, 1, [0, 100]), 4, 1)), [0, 25, 75, 100], "twice the size: ¼ and ¾ between the two");
  eq(values(resizeRgba(grey(1, 2, [0, 100]), 1, 4)), [0, 25, 75, 100], "the same downwards");
  eq(values(resizeRgba(grey(2, 2, [10, 20, 30, 40]), 1, 1)), [25], "to one pixel: the average");
  const same = grey(2, 1, [1, 2]);
  ok(resizeRgba(same, 2, 1) === same, "same size: untouched");
});

const plan4: RegionPlan = { level: 3, width: 4, height: 1, outWidth: 4, outHeight: 1, tiles: [0, 1, 2].map((x) => ({ x, y: 0, px: x, py: 0 })) };

test("web tiles: at most 8 tiles are fetched at once, and one that fails fails the picture", async () => {
  let now = 0, most = 0, n = 0;
  const im = pureImaging(async (b) => grey(1, 1, [b[0]]));
  const tiles = Array.from({ length: 20 }, (_, x) => ({ x, y: 0, px: x, py: 0 }));
  const out = await im.compose({ ...plan4, width: 20, outWidth: 20, tiles }, async (x) => {
    most = Math.max(most, ++now);
    await tick();
    now--;
    n++;
    return new Uint8Array([x]);
  }, "rgba");
  eq([most, n, [...out].filter((_, i) => i % 4 === 0)], [8, 20, tiles.map((t) => t.x)], "every tile once, in its place");
  let err = "";
  await im.compose(plan4, async (x) => (x === 1 ? Promise.reject(new Error("HTTP 500")) : new Uint8Array([x])), "rgba").catch((e) => (err = String(e)));
  ok(/HTTP 500/.test(err), "not a picture with a hole in it");
});

test("web tiles: the browser's canvas gets the same tiles on white, then the size and format asked for", async () => {
  const g = globalThis as unknown as Record<string, unknown>;
  const had = ["OffscreenCanvas", "createImageBitmap"].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
  const log: string[] = [];
  let open = 0;
  g.createImageBitmap = async (b: Blob) => (open++, { name: `tile${new Uint8Array(await b.arrayBuffer())[0]}`, width: 300, height: 100, close: () => open-- });
  g.OffscreenCanvas = class {
    name: string;
    constructor(public width: number, public height: number) {
      this.name = `${width}x${height}`;
    }
    getContext() {
      const c = this;
      return {
        fillStyle: "",
        fillRect(...a: number[]) { log.push(`fill ${this.fillStyle} ${a}`); },
        drawImage: (src: { name: string }, ...a: number[]) => log.push(`${src.name} on ${c.name} at ${a}`),
        getImageData: (...a: number[]) => ({ data: new Uint8ClampedArray(a) }),
      };
    }
    convertToBlob = async (o: { type: string; quality?: number }) => new Blob([`${this.name} ${o.type} ${o.quality ?? ""}`]);
  };
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  const tile = async (x: number) => new Uint8Array([x]);
  try {
    const im = canvasImaging();
    eq([...(await im.compose(plan4, tile, "rgba"))], [0, 0, 4, 1], "raw pixels of the whole picture");
    eq(log.splice(0).sort(), ["fill #ffffff 0,0,4,1", "tile0 on 4x1 at 0,0", "tile1 on 4x1 at 1,0", "tile2 on 4x1 at 2,0"], "white first, each tile in its place, no resizing");
    eq(text(await im.compose({ ...plan4, outWidth: 2 }, tile, "jpeg")), "2x1 image/jpeg 0.9", "resized when only the width differs, as JPEG");
    eq(log.splice(0).at(-1), "4x1 on 2x1 at 0,0,2,1", "the stitched picture drawn into the smaller one");
    eq(text(await im.compose({ ...plan4, outHeight: 3 }, tile, "png")), "4x3 image/png ", "or only the height, as PNG");
    eq([text(await im.convert(new Uint8Array([9]), 150, "png")), text(await im.convert(new Uint8Array([9]), undefined, "png"))], ["150x50 image/png ", "300x100 image/png "], "a label fitted into 150 px, or whole");
    eq(open, 0, "every decoded tile is released");
  } finally {
    for (const [k, d] of had) d ? Object.defineProperty(globalThis, k, d) : delete g[k];
  }
});

// ---------------------------------------------------------------- thumbnails

test("thumbs: a job that fails is reported to everyone waiting and doesn't block the rest", async () => {
  const q = new TaskQueue<string>(1);
  const runs: string[] = [];
  const job = (k: string, fail = false) => q.push(k, async () => (runs.push(k), await tick(), fail ? Promise.reject(new Error(`no ${k}`)) : k));
  const res = (p: Promise<string>) => p.catch((e) => String(e));
  const a = job("a", true), a2 = job("a"), b = job("b"), b2 = job("b");
  const gone = res(b.promise);
  b.cancel();
  b.cancel(); // twice does no harm
  await tick();
  const late = job("a"); // joins the running one
  late.cancel(); // too late to cancel
  eq([await res(a.promise), await res(a2.promise), await res(late.promise)], Array(3).fill("Error: no a"), "all three get the error");
  eq([await gone, await res(b2.promise)], ["Error: cancelled", "b"], "one of two rows scrolled away: the other still gets its picture");
  eq([await job("a").promise, runs], ["a", ["a", "b", "a"]], "asked again later: tried again");
});

test("thumbs: a row used for another slide never shows the slide before's picture", async () => {
  const dom = new JSDOM('<div id="r"></div>').window;
  const g = globalThis as unknown as Record<string, unknown>;
  const { slideThumbnail } = platform, { createObjectURL } = URL, warn = console.error;
  const asked: string[] = [];
  const answer = new Map<string, (fail?: boolean) => void>();
  platform.slideThumbnail = (p) => (asked.push(p), new Promise((ok_, no) => answer.set(p, (fail) => (fail ? no(new Error("damaged")) : ok_(new TextEncoder().encode(p))))));
  let blobs = 0;
  URL.createObjectURL = () => `blob:${++blobs}`;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  console.error = () => {};
  const entry = (name: string) => ({ path: `/t/${name}`, size: 1, modifiedMs: 1 }) as ScanEntry;
  let shown: ReturnType<typeof useThumb>;
  const Row = (p: { e: ScanEntry | null; visible: boolean }) => ((shown = useThumb(p.e, p.visible)), null);
  // react-dom looks at the global document when it loads
  const doc = g.document;
  g.document = dom.document;
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.document.getElementById("r")!);
  const show = (e: ScanEntry | null, visible = true) => act(async () => (root.render(createElement(Row, { e, visible })), await tick()));
  const finish = (name: string, fail = false) => act(async () => (answer.get(`/t/${name}`)!(fail), await tick()));
  try {
    await show(entry("a"), false);
    eq([asked, shown!], [[], { url: null, error: null }], "not on screen: not asked for");
    await show(entry("a"));
    await show(entry("b")); // the list scrolled while a was loading
    await finish("a");
    eq(shown!.url, null, "a's picture arriving late isn't put on b");
    await finish("b");
    eq(shown!, { url: "blob:2", error: null }, "b's is");
    await show(entry("a"));
    eq([shown!.url, asked.length], ["blob:1", 2], "a was kept, so it isn't loaded again");
    await show(entry("c"));
    await finish("c", true);
    eq(shown!, { url: null, error: "Error: damaged" }, "one that fails says so");
    await show(entry("d"));
    await show(entry("e"));
    await finish("d", true);
    eq(shown!.error, null, "an error arriving late isn't put on the next slide");
    await show(entry("a"));
    await show(entry("c"));
    eq([shown!.error, asked.length], ["Error: damaged", 5], "and isn't tried again on every scroll");
    clearThumbFailures();
    await show(null);
    eq(shown!, { url: null, error: null }, "an empty row");
    await show(entry("c"));
    eq(asked.length, 6, "after Refresh it is");
    await finish("c");
    eq(shown!.url, "blob:3", "and shown");
    ok(new Set([thumbKey({ path: "/a", size: 1, modifiedMs: 1 }), thumbKey({ path: "/a", size: 2, modifiedMs: 1 }), thumbKey({ path: "/b", size: 1, modifiedMs: 1 })]).size === 3, "another file, or another size, is another picture");
  } finally {
    await act(async () => root.unmount());
    platform.slideThumbnail = slideThumbnail;
    URL.createObjectURL = createObjectURL;
    console.error = warn;
    if (doc) g.document = doc;
    else delete g.document;
    delete g.IS_REACT_ACT_ENVIRONMENT;
    dom.close();
  }
});
