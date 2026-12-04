// The web platform (src/lib/platform/web.ts, issue #4) against a tiny generated tile tree served by a
// mocked fetch: the catalog as the browser's folder, openSlide's SlideInfo (the desktop's keys, read from the
// Rust structs), tile URLs, regions composited from tiles (pixel-exact on a patterned image), and .ndpa
// files stored in the browser (write → read byte-identical, .bak, badges). No course data.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { JSDOM } from "jsdom";
import { eq, ok, test } from "./harness";
import { createWebPlatform } from "../src/lib/platform/web";
import { memoryStore } from "../src/lib/platform/webstore";
import { LIBRARY, dzLevelSize, encodePng, fit, planRegion, pureImaging, type Rgba } from "../src/lib/platform/webtiles";
import { platform as desktop } from "../src/lib/platform/desktop";
import { loadNdpa, serializeNdpa } from "../src/lib/ndpa";
import { makeAnnotation } from "../src/lib/annotations";
import { choosePaths, importNdpaText } from "../src/lib/autosave";
import { useStore } from "../src/lib/store";

(globalThis as { XMLSerializer?: unknown }).XMLSerializer ??= new JSDOM("").window.XMLSerializer;

// ---------------------------------------------------------------- fixture: a patterned 1500 × 1000 slide

const W = 1500, H = 1000, T = 512, SLUG = "pattern", NAME = "Pattern.png";
/** level-0 pixel colour: every pixel of a 1500 px row differs, and rows differ too */
const px = (x: number, y: number): [number, number, number] => [x & 255, y & 255, ((x >> 8) * 40 + (y >> 8) * 90 + ((x + y) & 15)) & 255];

/** the level image the converter would write (nearest sample of level 0, enough for exact checks) */
function levelPixel(level: number, x: number, y: number) {
  const { ds } = dzLevelSize(W, H, level);
  return px(Math.min(W - 1, x * ds), Math.min(H - 1, y * ds));
}

function tileRgba(level: number, tx: number, ty: number): Rgba {
  const { lw, lh } = dzLevelSize(W, H, level);
  const w = Math.min(T, lw - tx * T), h = Math.min(T, lh - ty * T);
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const [r, g, b] = levelPixel(level, tx * T + x, ty * T + y);
      data.set([r, g, b, 255], (y * w + x) * 4);
    }
  return { width: w, height: h, data };
}

/** independent PNG reader (RGBA 8 bit, filter 0, as encodePng writes) */
function decodePng(b: Uint8Array): Rgba {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b[0] !== 137 || b[1] !== 80) throw new Error("not a PNG");
  let o = 8, w = 0, h = 0;
  const idat: Uint8Array[] = [];
  while (o < b.length) {
    const len = dv.getUint32(o);
    const type = String.fromCharCode(...b.subarray(o + 4, o + 8));
    const body = b.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") {
      w = dv.getUint32(o + 8);
      h = dv.getUint32(o + 12);
      if (body[8] !== 8 || body[9] !== 6) throw new Error("expected RGBA 8 bit");
    } else if (type === "IDAT") idat.push(body);
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    if (raw[y * (w * 4 + 1)] !== 0) throw new Error("unexpected PNG filter");
    data.set(raw.subarray(y * (w * 4 + 1) + 1, (y + 1) * (w * 4 + 1)), y * w * 4);
  }
  return { width: w, height: h, data };
}

const ROOT = "/fx-tiles";
const maxLevel = Math.ceil(Math.log2(Math.max(W, H)));
const levels = [0, 1, 2].map((i) => ({ width: Math.ceil(W / 2 ** i), height: Math.ceil(H / 2 ** i), downsample: 2 ** i }));
const info = {
  associated: ["label", "macro"],
  associatedFiles: [{ name: "label", file: "assoc/label.jpg" }],
  bytes: 1234,
  calibrated: true,
  format: "plain",
  height: H,
  levels,
  maxLevel,
  mppX: 0.5,
  mppY: 0.5,
  name: NAME,
  series: ["a", "b"],
  seriesIndex: 0,
  seriesKind: "Image",
  tileFormat: "jpg",
  tileSize: T,
  tiles: 99,
  timePoints: [{ index: 0, seconds: 0, label: "0 s" }],
  vendor: null,
  width: W,
  xOffsetNm: 0,
  yOffsetNm: 0,
  zPlanes: [
    { index: 0, offsetNm: 0, label: "0 µm" },
    { index: 1, offsetNm: 1000, label: "+1 µm" },
  ],
};
const catalog = {
  tileSize: T,
  bytes: 5678,
  slides: [
    { slug: SLUG, name: NAME, width: W, height: H, mppX: 0.5, mppY: 0.5, calibrated: true, vendor: null, tiles: 99, bytes: 1234 },
    { slug: "other", name: "Other.ndpi", width: 100, height: 80, mppX: 1, mppY: 1, calibrated: false, vendor: "hamamatsu", tiles: 1, bytes: 10 },
  ],
};

async function fixture() {
  const files = new Map<string, Uint8Array | string>();
  files.set(`${ROOT}/catalog.json`, JSON.stringify(catalog));
  files.set(`${ROOT}/slides/${SLUG}/info.json`, JSON.stringify(info));
  files.set(`${ROOT}/slides/${SLUG}/thumb.jpg`, new Uint8Array([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]));
  for (let level = maxLevel - 3; level <= maxLevel; level++) {
    const { lw, lh } = dzLevelSize(W, H, level);
    for (let ty = 0; ty * T < lh; ty++) for (let tx = 0; tx * T < lw; tx++) files.set(`${ROOT}/slides/${SLUG}/${level}/${tx}_${ty}.jpg`, await encodePng(tileRgba(level, tx, ty)));
  }
  // the label: 300 × 100, left half red, right half blue
  const label = new Uint8Array(300 * 100 * 4);
  for (let i = 0; i < 300 * 100; i++) label.set((i % 300) < 150 ? [255, 0, 0, 255] : [0, 0, 255, 255], i * 4);
  files.set(`${ROOT}/slides/${SLUG}/assoc/label.jpg`, await encodePng({ width: 300, height: 100, data: label }));
  const requests: string[] = [];
  const fetchMock = async (url: string) => {
    requests.push(url);
    const body = files.get(url);
    if (body === undefined) return new Response("not found", { status: 404 });
    return new Response(body as BodyInit, { status: 200 });
  };
  const downloads: { name: string; data: Uint8Array; type: string }[] = [];
  const web = createWebPlatform({
    root: `${ROOT}/`,
    fetch: fetchMock,
    store: memoryStore(),
    imaging: pureImaging(async (b) => decodePng(b)),
    download: (name, data, type) => void downloads.push({ name, data, type }),
  });
  return { web, requests, downloads };
}

/** the keys `open_slide` returns on the desktop, in order: SlideInfo with SourceInfo flattened (source/mod.rs) */
function desktopSlideInfoKeys(): string[] {
  const rs = fs.readFileSync(path.resolve("src-tauri/src/source/mod.rs"), "utf8");
  const fields = (name: string) => {
    const m = rs.match(new RegExp(`pub struct ${name} \\{([\\s\\S]*?)\\n\\}`));
    if (!m) throw new Error(`no struct ${name}`);
    return [...m[1].matchAll(/^\s*pub (\w+):/gm)].map((x) => x[1]);
  };
  const camel = (s: string) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
  return fields("SlideInfo").flatMap((f) => (f === "source" ? fields("SourceInfo") : [f])).map(camel);
}

const pixelAt = (img: Rgba, x: number, y: number) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)];

// ---------------------------------------------------------------- the contract

test("web platform: the interface and capabilities match the desktop's", () => {
  eq(Object.keys(createWebPlatform({ root: "/t" })).sort(), Object.keys(desktop).sort(), "same members as the desktop platform");
  eq(Object.keys(createWebPlatform({ root: "/t" }).can).sort(), Object.keys(desktop.can).sort(), "same capabilities");
  const can = createWebPlatform({ root: "/t" }).can;
  ok(!can.openFolder && !can.openFile && !can.saveToDisk && !can.updater && !can.nativeMenu, "no folders, file pickers, disk writes, updates or native menu");
  ok(can.importNdpa && !desktop.can.importNdpa, "web offers .ndpa import, the desktop doesn't (files sit next to the slide)");
  eq([createWebPlatform({ root: "/t" }).library, desktop.library], [LIBRARY, null], "web has a fixed library, the desktop picks folders");
});

test("web platform: the catalog is the browser's folder", async () => {
  const { web, requests } = await fixture();
  const scan = await web.scanFolder(LIBRARY);
  eq(scan.root, LIBRARY, "root");
  eq(scan.errors, [], "no errors");
  eq(
    scan.entries.map((e) => [e.path, e.name, e.dir, e.ext, e.size, e.annotationPath]),
    [
      [`${LIBRARY}/${NAME}`, NAME, "", ".png", 1234, null],
      [`${LIBRARY}/Other.ndpi`, "Other.ndpi", "", ".ndpi", 10, null],
    ],
    "one entry per catalog slide, virtual paths under the library",
  );
  ok(requests.includes(`${ROOT}/catalog.json`), "read from <root>/catalog.json (the trailing slash of the root is dropped)");
  let refused = "";
  await web.scanFolder("/Users/x").catch((e) => (refused = String(e)));
  ok(/slide library/.test(refused), "any other folder is refused");
  ok(await web.pathExists(LIBRARY), "the library exists");
  ok(await web.pathExists(`${LIBRARY}/${NAME}`), "its slides exist");
  ok(!(await web.pathExists(`${LIBRARY}/nope.svs`)), "others don't");
  eq(await web.listFiles(LIBRARY, [".png"]), [`${LIBRARY}/${NAME}`], "listFiles by suffix");
  const thumb = await web.slideThumbnail(`${LIBRARY}/${NAME}`, 256);
  eq([thumb[0], thumb[1], thumb.length], [0xff, 0xd8, 7], "thumbnail = the slide's thumb.jpg bytes");
  const seen: unknown[] = [];
  const un = await web.listen("scan-progress", (p) => seen.push(p));
  await web.scanFolder(LIBRARY);
  un();
  eq(seen, [{ root: LIBRARY, folders: 1, found: 2 }], "scan-progress arrives through listen");
});

test("web platform: openSlide gives the desktop's SlideInfo (same keys, only what was exported)", async () => {
  const { web } = await fixture();
  const p = `${LIBRARY}/${NAME}`;
  const s = await web.openSlide(p);
  const keys = desktopSlideInfoKeys();
  ok(keys.length >= 20 && keys[0] === "id" && keys.includes("seriesKind"), `desktop keys read from the Rust structs (${keys.length})`);
  eq(Object.keys(s), keys, "same keys in the same order as the desktop's open_slide");
  eq([s.path, s.tileSize, s.maxLevel, s.width, s.height, s.format], [p, 512, maxLevel, W, H, "plain"], "path, 512 px tiles, levels, size");
  eq(s.zPlanes, [{ index: 0, offsetNm: 0, label: "0 µm" }], "focal plane 0 only (the converter's)");
  eq([s.timePoints, s.series, s.seriesIndex], [[], [], 0], "no time points or other series");
  eq(s.associated, ["label"], "associated: only images that were exported");
  eq(await web.slideInfo(s.id), s, "slideInfo(id)");
  eq(await web.slideZPlanes(s.id), s.zPlanes, "slideZPlanes(id)");
  const again = await web.openSlide(p);
  eq(again.id, s.id, "one id per open slide (as the desktop registry)");
  const other = `${LIBRARY}/Other.ndpi`;
  let err = "";
  await web.openSlide(other).catch((e) => (err = String(e)));
  ok(/HTTP 404/.test(err), "a slide whose info.json is missing fails clearly");
  err = "";
  await web.openSlide(`${LIBRARY}/missing.svs`).catch((e) => (err = String(e)));
  ok(/not in the slide library/.test(err), "a path outside the catalog is refused");
  ok(await web.closeSlide(s.id), "closeSlide");
  eq(await web.slideInfo(s.id), null, "closed");
});

test("web platform: tile URLs", async () => {
  const { web } = await fixture();
  const s = await web.openSlide(`${LIBRARY}/${NAME}`);
  eq(web.tileUrl(s.id, 11, 2, 1), `${ROOT}/slides/${SLUG}/11/2_1.jpg`, "<root>/slides/<slug>/<level>/<x>_<y>.jpg");
  eq(web.tileUrl(s.id, 3, 0, 0, 0), `${ROOT}/slides/${SLUG}/3/0_0.jpg`, "z 0");
});

test("web platform: slideRegion composites tiles pixel-exactly", async () => {
  const { web } = await fixture();
  const s = await web.openSlide(`${LIBRARY}/${NAME}`);
  // 1:1 across four tiles (512 boundaries in x and y)
  const r = { x: 400, y: 300, width: 300, height: 400, outWidth: 300, outHeight: 400 };
  const rgba = await web.slideRegion(s.id, r, "rgba");
  eq(rgba.length, 300 * 400 * 4, "rgba is raw width*height*4");
  let bad = 0;
  for (let y = 0; y < 400; y++)
    for (let x = 0; x < 300; x++) {
      const o = (y * 300 + x) * 4;
      const [R, G, B] = px(400 + x, 300 + y);
      if (rgba[o] !== R || rgba[o + 1] !== G || rgba[o + 2] !== B || rgba[o + 3] !== 255) bad++;
    }
  eq(bad, 0, "every pixel of a 1:1 region spanning four tiles equals the source");
  // past the right/bottom edge: white, like the desktop's canvas
  const edge = await web.slideRegion(s.id, { x: 1400, y: 900, width: 200, height: 200, outWidth: 200, outHeight: 200 }, "rgba");
  const e = { width: 200, height: 200, data: edge };
  eq([pixelAt(e, 99, 99), pixelAt(e, 150, 50), pixelAt(e, 50, 150)], [px(1499, 999), [255, 255, 255], [255, 255, 255]], "inside = source, outside the image = white");
  // half size: the level below, exactly (no resampling needed)
  const half = await web.slideRegion(s.id, { x: 512, y: 0, width: 800, height: 600, outWidth: 400, outHeight: 300 }, "rgba");
  const h = { width: 400, height: 300, data: half };
  eq([pixelAt(h, 0, 0), pixelAt(h, 399, 299), pixelAt(h, 123, 77)], [levelPixel(maxLevel - 1, 256, 0), levelPixel(maxLevel - 1, 655, 299), levelPixel(maxLevel - 1, 379, 77)], "½ scale reads the next level down");
  eq(planRegion(s, { x: 512, y: 0, width: 800, height: 600, outWidth: 400, outHeight: 300 }).level, maxLevel - 1, "…as the desktop's level choice");
  // png: the same pixels
  const png = decodePng(await web.slideRegion(s.id, r, "png"));
  eq([png.width, png.height, Buffer.compare(Buffer.from(png.data), Buffer.from(rgba))], [300, 400, 0], "png decodes to the same pixels");
  // a scaled region: right size, and flat areas keep their colour
  const ov = await web.slideOverview(s.id, 256, 0, "rgba");
  const f = fit(W, H, 256);
  eq(ov.length, f.width * f.height * 4, `overview size = fit(w, h, 256) = ${f.width}×${f.height}`);
  let threw = "";
  await web.slideRegion(s.id, { x: 0, y: 0, width: 0, height: 10, outWidth: 1, outHeight: 1 }).catch((x) => (threw = String(x)));
  ok(/empty region/.test(threw), "an empty region is refused");
  threw = "";
  await web.slideRegion(s.id, r, "jpeg").catch((x) => (threw = String(x)));
  ok(/canvas/.test(threw), "without a canvas JPEG output says so (browsers encode it with the canvas)");
});

test("web platform: associated images, resized to maxPx", async () => {
  const { web } = await fixture();
  const s = await web.openSlide(`${LIBRARY}/${NAME}`);
  const full = decodePng(await web.slideAssociated(s.id, "label", undefined, "png"));
  eq([full.width, full.height, pixelAt(full, 10, 10), pixelAt(full, 290, 90)], [300, 100, [255, 0, 0], [0, 0, 255]], "label, full size");
  const small = await web.slideAssociated(s.id, "label", 150, "rgba");
  eq(small.length, 150 * 50 * 4, "fitted into 150 px");
  const sm = { width: 150, height: 50, data: small };
  eq([pixelAt(sm, 5, 25), pixelAt(sm, 145, 25)], [[255, 0, 0], [0, 0, 255]], "flat areas keep their colour");
  let err = "";
  await web.slideAssociated(s.id, "macro").catch((e) => (err = String(e)));
  ok(/no associated image/.test(err), "an image that wasn't exported is refused");
});

test("web platform: .ndpa files live in the browser (byte-identical round trip, .bak, badges)", async () => {
  const { web, downloads } = await fixture();
  const slide = `${LIBRARY}/${NAME}`;
  await web.openSlide(slide);
  const p0 = await web.annotationPaths(slide);
  eq(p0, { primary: `${slide}.ndpa`, primaryExists: false, primaryWritable: true, fallback: `${slide}.ndpa`, fallbackExists: false }, "annotationPaths: <slide>.ndpa, writable");
  eq(choosePaths(p0), { read: null, write: `${slide}.ndpa`, fallback: false }, "autosave reads nothing and writes the primary");
  // a file with things the app doesn't understand, CRLF line ends and non-ASCII text
  const original =
    '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\r\n<annotations>\r\n\t<ndpviewstate id="7">\r\n\t\t<title>Glomérulus ✓</title>\r\n\t\t<details/>\r\n\t\t<coordformat>nanometers</coordformat>\r\n\t\t<lens>10</lens>\r\n\t\t<x>0</x><y>0</y><z>0</z>\r\n\t\t<showtitle>1</showtitle>\r\n\t\t<mystery a="1"><b/></mystery>\r\n\t\t<annotation type="pin" displayname="AnnotatePin" color="#00ff00">\r\n\t\t\t<x>100</x><y>-200</y>\r\n\t\t\t<icon>pingreen</icon><stricon>iconpingreen</stricon>\r\n\t\t</annotation>\r\n\t</ndpviewstate>\r\n</annotations>\r\n';
  await web.writeText(p0.primary, original, true);
  eq(await web.readText(p0.primary), original, "write → read is byte-identical");
  ok(!(await web.pathExists(`${p0.primary}.bak`)), "no .bak before there was a previous version");
  // the app's own writer: add a pin, save with backup, read back
  const { doc, items } = loadNdpa(await web.readText(p0.primary));
  const pin = makeAnnotation("pin", [{ x: 5000, y: 6000 }], { color: "#ff0000", items, title: "Q2", lens: 20, z: 0 });
  const xml = serializeNdpa(doc, [...items, pin]);
  await web.writeText(p0.primary, xml, true);
  eq(await web.readText(p0.primary), xml, "the serialized file reads back byte-identical");
  eq(await web.readText(`${p0.primary}.bak`), original, "keepBackup keeps the previous version as .bak");
  ok(xml.includes('<mystery a="1"><b/></mystery>') && xml.includes("Glomérulus ✓"), "unknown XML and non-ASCII text survive");
  eq(loadNdpa(await web.readText(p0.primary)).items.map((a) => a.title), ["Glomérulus ✓", "Q2"], "reloads with both annotations");
  const p1 = await web.annotationPaths(slide);
  ok(p1.primaryExists && choosePaths(p1).read === p0.primary, "after a save the file exists and autosave reads it");
  const bytes = await web.readBytes(p0.primary);
  eq(Buffer.from(bytes).toString("utf8"), xml, "readBytes = the UTF-8 bytes");
  let big = "";
  await web.readText(p0.primary, 10).catch((e) => (big = String(e)));
  ok(/larger than/.test(big), "readText honours maxBytes");
  // the browser shows the badge and the count
  const e = (await web.scanFolder(LIBRARY)).entries.find((x) => x.path === slide)!;
  eq([e.annotationPath, e.annotationCount], [p0.primary, 2], "scan: annotationPath and annotationCount from the stored file");
  eq(await web.listFiles(LIBRARY, [".ndpa"]), [p0.primary], "listFiles finds the stored .ndpa");
  let missing = "";
  await web.readText(`${LIBRARY}/Other.ndpi.ndpa`).catch((x) => (missing = String(x)));
  ok(/No such file/.test(missing), "another slide has no file");
  // snapshots download
  await web.savePng(`${LIBRARY}/shot.png`, new Uint8Array([137, 80]));
  eq(downloads.map((d) => [d.name, d.type, d.data.length]), [["shot.png", "image/png", 2]], "savePng downloads the PNG");
});

test("web platform: the annotation store is keyed by slide slug (survives a reload)", async () => {
  const store = memoryStore();
  const mk = async () =>
    createWebPlatform({ root: ROOT, store, fetch: async (u) => (u.endsWith("catalog.json") ? new Response(JSON.stringify(catalog)) : new Response("", { status: 404 })) });
  const a = await mk();
  await a.writeText(`${LIBRARY}/${NAME}.ndpa`, "<annotations/>", false);
  eq(await store.keys(), [`ndpa:${SLUG}`], "stored under ndpa:<slug>");
  const b = await mk();
  eq(await b.readText(`${LIBRARY}/${NAME}.ndpa`), "<annotations/>", "a new page (same store) reads it back");
});

test("web platform: in-page events, windows and the shell", async () => {
  const { web } = await fixture();
  const got: unknown[] = [];
  const un = await web.listen<string>("menu", (p) => got.push(p));
  await web.emit("menu", "check_updates");
  un();
  await web.emit("menu", "after");
  eq(got, ["check_updates"], "emit reaches listen in the same page; unlisten stops it");
  let r = 0;
  await web.openPreferencesWindow().catch(() => r++);
  await web.openHelpWindow("index").catch(() => r++);
  await web.pickFile({ title: "x" }).catch(() => r++);
  eq(r, 3, "no Preferences/Help windows (the app uses its in-page fallbacks) and no file picker");
  eq([await web.pickFolder("x"), await web.pickSavePath("a.png", []), await web.checkForUpdate()], [null, null, null], "no folder picker, save dialog or updates");
});

test("import .ndpa (web): replaces the open slide's annotations, keeps unknown XML, clears undo", async () => {
  const { web } = await fixture();
  const slide = await web.openSlide(`${LIBRARY}/${NAME}`);
  const st = useStore.getState();
  st.setSlide({ path: slide.path, info: slide });
  st.commit([makeAnnotation("pin", [{ x: 1, y: 2 }], { color: "#00ff00", items: [], title: "old", lens: 10, z: 0 })]);
  const file = '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<annotations>\n\t<ndpviewstate id="3">\n\t\t<title>Imported</title>\n\t\t<keepme/>\n\t\t<annotation type="pin" displayname="AnnotatePin" color="#ff0000">\n\t\t\t<x>1</x><y>2</y>\n\t\t</annotation>\n\t</ndpviewstate>\n</annotations>\n';
  ok(await importNdpaText(file, "x.ndpa"), "imported (no confirm() outside a browser)");
  const a = useStore.getState().annotations;
  eq([a.items.map((i) => i.title), a.save, a.undo.length], [["Imported"], "dirty", 0], "the file's annotations, marked for autosave, no undo into the old document");
  ok(serializeNdpa(a.doc as never, a.items) === file, "saving writes the imported file back unchanged (unknown XML kept)");
  ok(!(await importNdpaText("<annotations><oops></annotations>", "bad.ndpa")), "a broken file is refused");
  eq(useStore.getState().annotations.items.map((i) => i.title), ["Imported"], "…and changes nothing");
  ok(/Couldn't import bad\.ndpa/.test(useStore.getState().ui.toast?.text ?? ""), "…and says why");
  st.setSlide({ path: null, info: null });
});
