// Annotations kept in the browser (lib/retention.ts, lib/zip.ts): the store-only ZIP writer (parsed back
// here, and checked with `unzip -t` when it is installed), the 7-day expiry with a fake clock, the web
// platform's storedAnnotations / removeStoredAnnotations / lastVisit / recordVisit against an in-memory
// store, and both capabilities off on the desktop.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { JSDOM } from "jsdom";
import { eq, ok, test } from "./harness";
import { crc32, zipStore } from "../src/lib/zip";
import {
  DAY_MS,
  RETENTION_DAYS,
  RETENTION_MS,
  answerExpiry,
  archiveFiles,
  archiveName,
  downloadAllAnnotations,
  downloadArchive,
  expireNow,
  isExpired,
  noteVisit,
  startCheck,
  useExpiry,
  type RetentionDeps,
} from "../src/lib/retention";
import { makeAnnotation, useAnnUi } from "../src/lib/annotations";
import { loadAnnotationFile, saveNow } from "../src/lib/autosave";
import { rescan } from "../src/lib/browser";
import { useStore } from "../src/lib/store";
import type { SlideInfo } from "../src/lib/types";
import { LAST_VISIT_KEY, annotationKeys, createWebPlatform } from "../src/lib/platform/web";
import { memoryStore } from "../src/lib/platform/webstore";
import { platform as desktop } from "../src/lib/platform/desktop";

(globalThis as { XMLSerializer?: unknown }).XMLSerializer ??= new JSDOM("").window.XMLSerializer;
const enc = new TextEncoder();
const dec = new TextDecoder();

/** an independent ZIP reader: every local header, the central directory and the end record must agree */
function readZip(b: Uint8Array) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const eocd = b.length - 22;
  if (dv.getUint32(eocd, true) !== 0x06054b50) throw new Error("no end of central directory record at the end");
  const count = dv.getUint16(eocd + 10, true);
  if (dv.getUint16(eocd + 8, true) !== count) throw new Error("entries on this disk ≠ entries in all");
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdStart = dv.getUint32(eocd + 16, true);
  if (cdStart + cdSize !== eocd) throw new Error("central directory doesn't end at the end record");
  const files: { name: string; data: Uint8Array; crc: number; method: number; flags: number }[] = [];
  let o = cdStart;
  let localEnd = 0;
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(o, true) !== 0x02014b50) throw new Error(`central header ${i}: bad signature`);
    const flags = dv.getUint16(o + 8, true), method = dv.getUint16(o + 10, true);
    const crc = dv.getUint32(o + 16, true), csize = dv.getUint32(o + 20, true), usize = dv.getUint32(o + 24, true);
    const nlen = dv.getUint16(o + 28, true), xlen = dv.getUint16(o + 30, true), clen = dv.getUint16(o + 32, true);
    const at = dv.getUint32(o + 42, true);
    const name = dec.decode(b.subarray(o + 46, o + 46 + nlen));
    // its local header
    if (dv.getUint32(at, true) !== 0x04034b50) throw new Error(`${name}: bad local header signature`);
    if (dv.getUint16(at + 6, true) !== flags || dv.getUint16(at + 8, true) !== method) throw new Error(`${name}: local flags/method differ`);
    if (dv.getUint32(at + 14, true) !== crc || dv.getUint32(at + 18, true) !== csize || dv.getUint32(at + 22, true) !== usize) throw new Error(`${name}: local crc/sizes differ`);
    const lnlen = dv.getUint16(at + 26, true), lxlen = dv.getUint16(at + 28, true);
    if (dec.decode(b.subarray(at + 30, at + 30 + lnlen)) !== name) throw new Error(`${name}: local name differs`);
    const start = at + 30 + lnlen + lxlen;
    const data = b.subarray(start, start + csize);
    if (csize !== usize) throw new Error(`${name}: stored, but sizes differ`);
    localEnd = Math.max(localEnd, start + csize);
    files.push({ name, data, crc, method, flags });
    o += 46 + nlen + xlen + clen;
  }
  if (o !== eocd) throw new Error("central directory size is wrong");
  if (localEnd !== cdStart) throw new Error("local data doesn't end where the central directory starts");
  return files;
}

const hasUnzip = () => spawnSync("unzip", ["-v"], { stdio: "ignore", timeout: 60_000 }).status === 0;

test("zip: CRC-32 and a store-only archive that reads back", () => {
  eq(crc32(enc.encode("123456789")), 0xcbf43926, "CRC-32 of \"123456789\" is 0xCBF43926");
  eq(crc32(new Uint8Array(0)), 0, "CRC-32 of nothing is 0");
  const xml = '<?xml version="1.0" encoding="utf-8" standalone="yes"?>\n<annotations><ndpviewstate id="1"><title>Q1</title></ndpviewstate></annotations>\n';
  const bytes = new Uint8Array(300).map((_, i) => (i * 37) & 255);
  const z = zipStore(
    [
      { name: "VMS104.ndpi.ndpa", data: xml },
      { name: "Niere – Ü.svs.ndpa", data: bytes },
      { name: "empty.ndpa", data: "" },
    ],
    new Date(2026, 11, 3, 14, 30, 10),
  );
  const files = readZip(z);
  eq(files.map((f) => f.name), ["VMS104.ndpi.ndpa", "Niere – Ü.svs.ndpa", "empty.ndpa"], "three entries, UTF-8 names, in order");
  ok(files.every((f) => f.method === 0 && f.flags === 0x0800), "stored (method 0), names flagged UTF-8");
  eq(dec.decode(files[0].data), xml, "the .ndpa text comes back unchanged");
  ok(files[1].data.every((v, i) => v === bytes[i]) && files[1].data.length === 300, "binary data comes back unchanged");
  ok(files.every((f) => f.crc === crc32(f.data)), "each entry's CRC-32 matches its data");
  eq(files[0].crc, crc32(enc.encode(xml)), "CRC of the first entry");
  const dv = new DataView(z.buffer);
  eq([dv.getUint16(10, true), dv.getUint16(12, true)], [(14 << 11) | (30 << 5) | 5, (46 << 9) | (12 << 5) | 3], "MS-DOS time and date of 2026-12-03 14:30:10");
  eq(readZip(zipStore([])).length, 0, "an empty archive is valid too (22 bytes)");

  if (hasUnzip()) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sv-zip-"));
    try {
      const f = path.join(dir, "a.zip");
      fs.writeFileSync(f, z);
      const t = spawnSync("unzip", ["-t", f], { encoding: "utf8", timeout: 60_000 });
      ok(t.status === 0 && /No errors detected/.test(t.stdout), `unzip -t: no errors${t.status ? ` (${t.stdout}${t.stderr})` : ""}`);
      const p = spawnSync("unzip", ["-p", f, "VMS104.ndpi.ndpa"], { encoding: "utf8", timeout: 60_000 });
      eq(p.stdout, xml, "unzip -p gives the .ndpa back");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  } else console.log("     (unzip not installed: skipped unzip -t)");
});

test("retention: expired only after more than 7 days without a visit", () => {
  eq(RETENTION_DAYS, 7, "7 days");
  eq(RETENTION_MS, 7 * DAY_MS, "in ms");
  const t0 = Date.UTC(2026, 11, 1, 9, 0, 0);
  ok(!isExpired(t0, t0 + 6 * DAY_MS + 23 * 3600 * 1000), "6 days 23 hours: kept");
  ok(!isExpired(t0, t0 + 7 * DAY_MS), "exactly 7 days: kept");
  ok(isExpired(t0, t0 + 7 * DAY_MS + 1000), "7 days and 1 second: expired");
  ok(!isExpired(null, t0 + 365 * DAY_MS), "no visit recorded yet: never expired");
  ok(!isExpired(t0, t0 - DAY_MS), "a clock that went back: kept");
});

test("retention: archive names and entries", () => {
  eq(archiveName(new Date(2026, 11, 3, 23, 59).getTime()), "slide-viewer-annotations-2026-12-03.zip", "dated .zip name");
  eq(
    archiveFiles([
      { name: "A.ndpi.ndpa", path: "/Slide Library/A.ndpi.ndpa", text: "1" },
      { name: "a.ndpi.ndpa", path: null, text: "2" },
      { name: "x/y:z.ndpa", path: null, text: "3" },
    ]).map((f) => f.name),
    ["A.ndpi.ndpa", "a.ndpi (2).ndpa", "x_y_z.ndpa"],
    "names are unique (ignoring case) and safe as file names",
  );
  eq(
    archiveFiles(["a.ndpa", "a.ndpa", "a.ndpa", "b", "b", ""].map((name) => ({ name, path: null, text: "" }))).map((f) => f.name),
    ["a.ndpa", "a (2).ndpa", "a (3).ndpa", "b", "b (2)", "annotations.ndpa"],
    "three of one name, names without .ndpa, and no name at all",
  );
  eq(annotationKeys(["ndpa:a", "ndpa:a.bak", "file:/x/b.ndpa", "file:/x/b.ndpa.bak", "file:/x/c.txt", LAST_VISIT_KEY]), { current: ["file:/x/b.ndpa", "ndpa:a"], all: ["file:/x/b.ndpa", "file:/x/b.ndpa.bak", "ndpa:a", "ndpa:a.bak"] }, "annotation keys: current files, and those plus .bak (never the last visit)");
});

// ---------------------------------------------------------------- the web platform with a fake clock

const catalog = {
  tileSize: 512,
  bytes: 1,
  slides: [
    { slug: "vms104", name: "VMS104.ndpi", width: 100, height: 80, mppX: 1, mppY: 1, calibrated: true, vendor: "hamamatsu", tiles: 1, bytes: 1 },
    { slug: "vms292", name: "VMS292.svs", width: 100, height: 80, mppX: 1, mppY: 1, calibrated: true, vendor: "aperio", tiles: 1, bytes: 1 },
  ],
};

function webWorld() {
  const store = { ...memoryStore(), lasts: async () => true }; // it stands in for the browser's storage
  const web = createWebPlatform({
    root: "/t",
    store,
    fetch: async (url) => (url === "/t/catalog.json" ? new Response(JSON.stringify(catalog)) : new Response("", { status: 404 })),
    download: () => {},
  });
  const clock = { t: Date.UTC(2026, 10, 20, 12, 0, 0) };
  const downloads: { name: string; data: Uint8Array; type: string }[] = [];
  const deps: RetentionDeps = { platform: web, now: () => clock.t, download: (name, data, type) => void downloads.push({ name, data, type }) };
  return { web, store, clock, downloads, deps };
}

test("retention: the web platform's stored annotations, download all, last visit and removal", async () => {
  const { web, store, clock, downloads, deps } = webWorld();
  ok(web.can.downloadAllAnnotations && web.can.annotationExpiry, "web: both capabilities on");
  eq(await web.storedAnnotations(), [], "nothing stored yet");
  eq(await downloadArchive(deps), 0, "Download All with nothing stored: nothing downloaded");
  eq(downloads.length, 0, "…and no file");

  await web.writeText("/Slide Library/VMS292.svs.ndpa", "<annotations>292</annotations>", true);
  await web.writeText("/Slide Library/VMS104.ndpi.ndpa", "<annotations>old</annotations>", true);
  await web.writeText("/Slide Library/VMS104.ndpi.ndpa", "<annotations>104</annotations>", true); // leaves a .bak
  await store.set("ndpa:gone", "<annotations>gone</annotations>"); // a slide no longer in the library
  ok((await store.keys()).includes("ndpa:vms104.bak"), "autosave left a .bak");
  const stored = await web.storedAnnotations();
  eq(
    stored.map((f) => [f.name, f.path, f.text]),
    [
      ["VMS104.ndpi.ndpa", "/Slide Library/VMS104.ndpi.ndpa", "<annotations>104</annotations>"],
      ["VMS292.svs.ndpa", "/Slide Library/VMS292.svs.ndpa", "<annotations>292</annotations>"],
      ["gone.ndpa", null, "<annotations>gone</annotations>"],
    ],
    "the current files only (no .bak), named after their slides",
  );

  eq(await downloadArchive(deps), 3, "Download All: 3 files");
  eq([downloads[0].name, downloads[0].type], ["slide-viewer-annotations-2026-11-20.zip", "application/zip"], "one dated .zip");
  const z = readZip(downloads[0].data);
  eq(z.map((f) => [f.name, dec.decode(f.data)]), stored.map((f) => [f.name, f.text]), "the .zip holds each .ndpa as stored");

  // visits and expiry
  eq(await web.lastVisit(), null, "no visit recorded yet");
  eq(await startCheck(deps), null, "first start: nothing expires (no earlier visit)");
  eq(await web.lastVisit(), clock.t, "…and the visit is recorded");
  const first = clock.t;
  clock.t = first + 6 * DAY_MS + 23 * 3600 * 1000;
  eq(await startCheck(deps), null, "back after 6 days 23 hours: kept");
  eq(await web.lastVisit(), clock.t, "…visit recorded");
  const second = clock.t;
  clock.t = second + 7 * DAY_MS;
  eq(await startCheck(deps), null, "back after exactly 7 days: kept");
  const third = clock.t;
  clock.t = third + 7 * DAY_MS + 1000;
  eq(await startCheck(deps), { lastVisit: third, count: 3 }, "back after 7 days and 1 second: expired, 3 slides");
  eq(await web.lastVisit(), third, "…the visit isn't recorded until they are removed (closing the page asks again)");
  eq(await startCheck(deps), { lastVisit: third, count: 3 }, "…so the next start asks again");

  eq(await expireNow(true, deps), 3, "Download all first: 3 removed");
  eq(downloads.length, 2, "…after one more .zip");
  eq(readZip(downloads[1].data).length, 3, "…holding the 3 files");
  eq(await web.storedAnnotations(), [], "nothing stored afterwards");
  eq((await store.keys()).sort(), [LAST_VISIT_KEY], "the .bak copies are gone too; only the last visit is left");
  eq(await web.lastVisit(), clock.t, "the visit is recorded");
  ok(!(await web.annotationPaths("/Slide Library/VMS104.ndpi")).primaryExists, "the slide opens with no annotations");
  eq((await web.scanFolder("/Slide Library")).entries.map((e) => e.annotationPath), [null, null], "the library shows no badges");

  // Remove (without downloading); and expired but nothing stored
  await web.writeText("/Slide Library/VMS292.svs.ndpa", "<annotations/>", true);
  clock.t += 8 * DAY_MS;
  ok((await startCheck(deps)) !== null, "8 days later with a file: expired");
  eq(await expireNow(false, deps), 1, "Remove: 1 removed");
  eq(downloads.length, 2, "…with no download");
  eq(await web.storedAnnotations(), [], "…and nothing left");
  clock.t += 30 * DAY_MS;
  eq(await startCheck(deps), null, "30 days later with nothing stored: nothing to ask");
  eq(await web.lastVisit(), clock.t, "…the visit is recorded");

  await store.set(LAST_VISIT_KEY, "not a number");
  eq(await web.lastVisit(), null, "an unreadable last visit counts as none");
});

test("retention: off on the desktop (annotations are files the student keeps)", async () => {
  ok(!desktop.can.downloadAllAnnotations, "desktop: no Download All Annotations");
  ok(!desktop.can.annotationExpiry, "desktop: no expiry");
  eq(await desktop.storedAnnotations(), [], "desktop keeps no annotations of its own");
  eq(await desktop.removeStoredAnnotations(), 0, "…removes nothing");
  eq(await desktop.lastVisit(), null, "…and records no visits");
  let recorded = 0;
  const deps: RetentionDeps = {
    platform: { ...desktop, lastVisit: async () => 0, storedAnnotations: async () => [{ name: "a.ndpa", path: "/a.ndpa", text: "" }], recordVisit: async () => void recorded++ },
    now: () => 100 * DAY_MS,
    download: () => ok(false, "desktop downloads nothing"),
  };
  eq(await startCheck(deps), null, "the start check does nothing without the capability, whatever the dates");
  eq(recorded, 0, "…and records nothing");
});

// ---------------------------------------------------------------- the app's side: the open slide, autosave and the dialog's answer

const SLIDE = "/Slide Library/VMS104.ndpi";
const OTHER = "/Slide Library/VMS292.svs";
export const pin = (title: string) => makeAnnotation("pin", [{ x: 1000, y: 2000 }], { color: "#00ff00", items: [], title, lens: 10, z: 0 });
const ann = () => useStore.getState().annotations;
const titles = () => ann().items.map((a) => a.title);

/**
 * Run `fn` with the app on a web platform: `platform` (the desktop one in these tests) answers from
 * webWorld()'s memory store, the clock is webWorld's, and browser downloads are collected. The slide
 * VMS104 is open with one saved pin, "old pin", and a description; VMS292 has a file too. Everything
 * global is put back afterwards.
 */
export async function inWebApp(fn: (w: ReturnType<typeof webWorld> & { zips: { name: string; blob: Blob }[]; failDownload: (on: boolean) => void }) => Promise<void>) {
  const w = webWorld();
  const g = globalThis as { document?: unknown };
  const host = desktop as unknown as Record<string, unknown>;
  const before = {
    host: { ...host },
    store: useStore.getState(),
    annUi: useAnnUi.getState(),
    expiry: useExpiry.getState(),
    now: Date.now,
    createObjectURL: URL.createObjectURL,
    document: Object.getOwnPropertyDescriptor(g, "document"),
  };
  const zips: { name: string; blob: Blob }[] = [];
  let failing = false;
  let blob: Blob | null = null;
  try {
    Object.assign(host, w.web);
    Date.now = () => w.clock.t;
    URL.createObjectURL = (b) => {
      if (failing) throw new Error("the disk is full");
      blob = b as Blob;
      return "blob:retention-test";
    };
    const link = { href: "", download: "", style: {}, remove() {}, click: () => void zips.push({ name: link.download, blob: blob! }) };
    Object.defineProperty(g, "document", { value: { createElement: () => link, body: { appendChild() {} } }, configurable: true, writable: true });

    const st = useStore.getState();
    useStore.setState({ flushers: {} });
    st.registerFlush("annotations", saveNow); // as useAnnotationFile does
    st.setBrowser({ root: "/Slide Library", scan: null, scanning: false });
    st.setUi({ toast: null });
    st.setAnnotations({ items: [], selection: [], undo: [], redo: [], doc: null, description: "", filePath: null, save: "idle", saveError: null, editingId: null });
    st.setSlide({ path: SLIDE, info: { path: SLIDE } as SlideInfo });
    await loadAnnotationFile(SLIDE);
    st.commit([pin("old pin")]);
    st.setAnnotations({ description: "old description" });
    await saveNow();
    await w.web.writeText(`${OTHER}.ndpa`, "<annotations>292</annotations>", true);
    await rescan();
    await w.web.recordVisit(w.clock.t);
    w.clock.t += 8 * DAY_MS;
    useExpiry.setState({ pending: await startCheck({ ...w.deps, platform: desktop }), busy: false });
    await fn({ ...w, zips, failDownload: (on) => void (failing = on) });
  } finally {
    for (let i = 0; i < 50 && useStore.getState().browser.scanning; i++) await new Promise((r) => setTimeout(r, 2));
    await loadAnnotationFile("/no such slide"); // autosave forgets the slide
    for (const k of Object.keys(host)) if (!(k in before.host)) delete host[k];
    Object.assign(host, before.host);
    Date.now = before.now;
    URL.createObjectURL = before.createObjectURL;
    if (before.document) Object.defineProperty(g, "document", before.document);
    else delete g.document;
    useStore.setState(before.store, true);
    useAnnUi.setState(before.annUi, true);
    useExpiry.setState(before.expiry, true);
  }
}

const zipEntries = async (b: Blob) => readZip(new Uint8Array(await b.arrayBuffer())).map((f) => ({ name: f.name, text: dec.decode(f.data) }));

test("retention: removing expired annotations clears the open slide, so autosave can't write them back", async () => {
  await inWebApp(async ({ web, store, clock, zips }) => {
    eq(useExpiry.getState().pending?.count, 2, "two slides' annotations have expired");
    eq([titles(), ann().description, ann().save], [["old pin"], "old description", "saved"], "the open slide shows its old annotations");
    ok(useStore.getState().browser.scan?.entries.every((e) => e.annotationPath), "both slides have a badge in the library");
    useStore.getState().commit([...ann().items, pin("second")]);
    useStore.getState().undo(); // leaves something to undo and to redo
    useStore.getState().commit([...ann().items, pin("third")]);
    useStore.getState().undo();
    useStore.getState().setAnnotations({ undo: [ann().items], selection: [ann().items[0].id], editingId: ann().items[0].id });
    await saveNow();
    useStore.getState().setAnnotations({ saveError: "an old problem" });

    // what autosave would find from the moment the files are gone, before the slide's file is read again
    let cleared: unknown = null;
    const paths = desktop.annotationPaths;
    desktop.annotationPaths = async (p) => {
      const { items, selection, undo, redo, doc, description, save, saveError, editingId } = ann();
      cleared = { items, selection, undo, redo, doc, description, save, saveError, editingId };
      return paths(p);
    };
    await answerExpiry(false);
    eq(
      cleared,
      { items: [], selection: [], undo: [], redo: [], doc: null, description: "", save: "idle", saveError: null, editingId: null },
      "the open slide is emptied (items, undo history, document, description) before its file is read again",
    );
    eq([titles(), ann().undo.length, ann().redo.length, ann().description, ann().save], [[], 0, 0, "", "idle"], "…and is empty, with nothing to save, afterwards");
    eq(useExpiry.getState(), { pending: null, busy: false, problem: null }, "the dialog closes");
    eq(await web.lastVisit(), clock.t, "the visit is recorded");
    eq(zips.length, 0, "Remove downloads nothing");
    const answered = clock.t;
    clock.t += 30_000;
    noteVisit();
    eq(await web.lastVisit(), answered, "…and counts as this minute's visit");
    clock.t += 30_000;
    noteVisit();
    eq(await web.lastVisit(), clock.t, "a minute later, using the app is a visit again");

    await saveNow();
    useStore.getState().undo();
    useStore.getState().redo();
    await saveNow();
    eq((await store.keys()).sort(), [LAST_VISIT_KEY], "autosave, undo and redo bring nothing back");
    for (let i = 0; i < 50 && useStore.getState().browser.scanning; i++) await new Promise((r) => setTimeout(r, 2));
    eq(useStore.getState().browser.scan?.entries.map((e) => e.annotationPath), [null, null], "the library's badges are gone");

    // new work on the slide is saved, without the old
    useStore.getState().commit([pin("new pin")]);
    await saveNow();
    const now = await web.readText(`${SLIDE}.ndpa`);
    ok(now.includes("new pin") && !now.includes("old pin") && !now.includes("old description"), "the next save holds only the new work");
  });

  await inWebApp(async ({ store }) => {
    useStore.getState().setSlide({ path: null, info: null });
    let asked = 0;
    desktop.annotationPaths = async () => (asked++, Promise.reject(new Error("no slide")));
    await answerExpiry(false);
    eq([asked, (await store.keys()).sort()], [0, [LAST_VISIT_KEY]], "with no slide open: removed, and no slide's file is looked for");
    desktop.annotationPaths = () => Promise.reject(new Error("no slide"));
  });
});

test("retention: an edit not saved yet is in the download, and can't be written after the removal", async () => {
  await inWebApp(async ({ store, zips }) => {
    useStore.getState().commit([...ann().items, pin("last-second pin")]);
    eq(ann().save, "dirty", "an edit waits for autosave when the student answers");
    await answerExpiry(true);
    eq(zips.length, 1, "Download all first: one .zip");
    const mine = (await zipEntries(zips[0].blob)).find((f) => f.name === "VMS104.ndpi.ndpa");
    ok(mine?.text.includes("old pin") && mine.text.includes("last-second pin"), "…holding the edit that wasn't saved yet");
    eq((await store.keys()).sort(), [LAST_VISIT_KEY], "…then everything is removed");
  });

  await inWebApp(async ({ store }) => {
    // the save is under way when the student presses Remove
    const write = desktop.writeText;
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    desktop.writeText = async (...a) => {
      await gate;
      return write(...a);
    };
    useStore.getState().commit([...ann().items, pin("late pin")]);
    const save = saveNow();
    const answer = answerExpiry(false);
    await new Promise((r) => setTimeout(r, 5));
    release();
    await Promise.all([save, answer]);
    eq((await store.keys()).sort(), [LAST_VISIT_KEY], "a save under way finishes before the removal, so its file is removed too");
    eq(titles(), [], "…and the slide is empty");
  });
});

test("retention: download first, then remove; a failed download removes nothing", async () => {
  await inWebApp(async ({ store, zips, failDownload, web }) => {
    const keys = (await store.keys()).sort();
    const visit = await web.lastVisit();
    const pending = useExpiry.getState().pending;
    failDownload(true);
    await answerExpiry(true);
    eq((await store.keys()).sort(), keys, "the download failed: every file is still stored");
    eq(await web.lastVisit(), visit, "…the visit isn't recorded, so the next start asks again");
    eq(useExpiry.getState(), { pending, busy: false, problem: null }, "…the dialog stays, ready for another answer");
    eq([titles(), ann().description], [["old pin"], "old description"], "…the open slide keeps its annotations");
    const toast = useStore.getState().ui.toast;
    ok(toast?.kind === "error" && toast.text.includes("the disk is full"), "…and the student is told why");

    failDownload(false);
    const stored = desktop.storedAnnotations;
    desktop.storedAnnotations = () => Promise.reject(new Error("can't read"));
    await answerExpiry(true);
    eq((await store.keys()).sort(), keys, "the stored files can't be read for the .zip: nothing is removed");
    desktop.storedAnnotations = stored;

    // while an answer is carried out, a second press does nothing
    let removals = 0;
    const order: string[] = [];
    const remove = desktop.removeStoredAnnotations;
    desktop.removeStoredAnnotations = async () => {
      removals++;
      order.push(`remove after ${zips.length} download`);
      return remove();
    };
    const first = answerExpiry(true);
    ok(useExpiry.getState().busy, "busy while it works (the buttons are disabled)");
    await Promise.all([first, answerExpiry(true), answerExpiry(false)]);
    eq([zips.length, removals, order], [1, 1, ["remove after 1 download"]], "trying again: one download, then one removal, however often it is pressed");
    eq((await zipEntries(zips[0].blob)).map((f) => f.name), ["VMS104.ndpi.ndpa", "VMS292.svs.ndpa"], "the .zip holds both slides' files");
    eq((await store.keys()).sort(), [LAST_VISIT_KEY], "…and they are removed");
    eq(useStore.getState().ui.toast?.kind, "info", "…and the student is told");
    ok(/\b2 slides\b/.test(useStore.getState().ui.toast?.text ?? ""), "…how many slides it was");
  });
});

test("retention: download first removes nothing when the latest edit can't be saved", async () => {
  await inWebApp(async ({ store, zips, web }) => {
    const pending = useExpiry.getState().pending;
    const keys = (await store.keys()).sort(), visit = await web.lastVisit();
    const write = desktop.writeText;
    desktop.writeText = () => Promise.reject(new Error("storage is full"));
    useStore.getState().commit([...ann().items, pin("unsaved pin")]);
    await answerExpiry(true);
    eq((await store.keys()).sort(), keys, "every file is still stored");
    eq([titles(), ann().save], [["old pin", "unsaved pin"], "error"], "the open slide keeps the edit");
    const e = useExpiry.getState();
    eq([e.pending, e.busy, await web.lastVisit()], [pending, false, visit], "the dialog stays, and the next start asks again");
    ok(e.problem?.includes("storage is full") && e.problem.includes("Nothing has been removed"), "…and says why");
    eq((await zipEntries(zips[0].blob)).length, 2, "what is stored was still downloaded");

    desktop.writeText = write;
    await answerExpiry(true);
    ok((await zipEntries(zips[1].blob)).some((f) => f.text.includes("unsaved pin")), "trying again once it can be saved: the edit is in the .zip");
    eq([(await store.keys()).sort(), useExpiry.getState().pending, useExpiry.getState().problem], [[LAST_VISIT_KEY], null, null], "…and everything is removed");
  });
  await inWebApp(async ({ store, zips }) => {
    desktop.writeText = () => Promise.reject(new Error("storage is full"));
    useStore.getState().commit([...ann().items, pin("unsaved pin")]);
    await answerExpiry(false);
    eq([(await store.keys()).sort(), zips.length, titles()], [[LAST_VISIT_KEY], 0, []], "Remove goes on without it");
  });
});

test("retention: a failed removal is reported and can be tried again", async () => {
  await inWebApp(async ({ store, web }) => {
    const pending = useExpiry.getState().pending;
    const visit = await web.lastVisit();
    const remove = desktop.removeStoredAnnotations;
    desktop.removeStoredAnnotations = () => Promise.reject(new Error("storage is locked"));
    await answerExpiry(false);
    const toast = useStore.getState().ui.toast;
    ok(toast?.kind === "error" && toast.text.includes("storage is locked"), "the student is told that the removal failed, and why");
    eq(useExpiry.getState(), { pending, busy: false, problem: null }, "the dialog stays, ready for another answer");
    eq(await web.lastVisit(), visit, "the visit isn't recorded, so the next start asks again too");
    eq(titles(), ["old pin"], "the open slide keeps its annotations");
    desktop.removeStoredAnnotations = remove;
    await answerExpiry(false);
    eq((await store.keys()).sort(), [LAST_VISIT_KEY], "trying again removes them");
    eq([useExpiry.getState().pending, titles()], [null, []], "…closes the dialog and empties the slide");
  });
});

test("retention: Download All Annotations takes the latest edits and removes nothing", async () => {
  await inWebApp(async ({ store, zips, failDownload }) => {
    useStore.getState().commit([...ann().items, pin("just drawn")]);
    await downloadAllAnnotations();
    const files = await zipEntries(zips[0].blob);
    eq(files.map((f) => f.name), ["VMS104.ndpi.ndpa", "VMS292.svs.ndpa"], "one .zip with both slides' files");
    ok(files[0].text.includes("just drawn"), "…with the edit that autosave hadn't written yet");
    ok((await store.keys()).includes("ndpa:vms104") && titles().length === 2, "nothing is removed");
    eq(useStore.getState().ui.toast?.kind, "info", "the student is told");
    failDownload(true);
    await downloadAllAnnotations();
    eq(useStore.getState().ui.toast?.kind, "error", "a failed download is reported");
    failDownload(false);
    await desktop.removeStoredAnnotations();
    await downloadAllAnnotations();
    eq([zips.length, useStore.getState().ui.toast?.kind], [1, "info"], "with nothing stored: no file, and a message");
  });
});

test("retention: Download All Annotations warns when the latest edit can't be saved", async () => {
  await inWebApp(async ({ store, zips }) => {
    const write = desktop.writeText;
    desktop.writeText = () => Promise.reject(new Error("storage is full"));
    useStore.getState().commit([...ann().items, pin("unsaved pin")]);
    await downloadAllAnnotations();
    const files = await zipEntries(zips[0].blob);
    eq(files.map((f) => f.name), ["VMS104.ndpi.ndpa", "VMS292.svs.ndpa"], "what was stored is still downloaded");
    ok(files.every((f) => !f.text.includes("unsaved pin")), "the unsaved edit is not in the .zip");
    const toast = useStore.getState().ui.toast;
    ok(toast?.kind === "error", "the student is warned");
    ok(toast.text.includes("couldn't be saved") && toast.text.includes("storage is full"), "…why it is missing");
    ok(toast.text.includes("isn't in the download") && toast.text.includes("Download .ndpa"), "…and how to get the slide's edit out");
    ok((await store.keys()).includes("ndpa:vms104") && titles().length === 2, "nothing is removed, and the edit stays open");
    desktop.writeText = write;
  });
});

test("retention: visits are recorded at most once a minute, and never while the expiry question is open", async () => {
  const before = useExpiry.getState();
  const recorded: number[] = [];
  let t = Date.UTC(2027, 5, 1, 12, 0, 0); // later than any visit in the tests above
  const base = t;
  const deps: RetentionDeps = {
    platform: { ...desktop, can: { ...desktop.can, annotationExpiry: true }, recordVisit: async (at) => void recorded.push(at - base) },
    now: () => t,
    download: () => {},
  };
  const at = (ms: number, d = deps) => {
    t = base + ms;
    noteVisit(d);
  };
  try {
    useExpiry.setState({ pending: { lastVisit: 0, count: 1 } });
    at(0);
    eq(recorded, [], "the expiry question is open: not recorded (closing the page asks again)");
    useExpiry.setState({ pending: null });
    at(0, { ...deps, platform: { ...deps.platform, can: { ...desktop.can, annotationExpiry: false } } });
    eq(recorded, [], "a host that never expires annotations: not recorded");
    at(0);
    eq(recorded, [0], "answered: recorded at once");
    at(1000);
    at(59_999);
    eq(recorded, [0], "again within the minute: not recorded");
    at(60_000);
    eq(recorded, [0, 60_000], "a minute later: recorded");
    at(119_999);
    at(120_000);
    eq(recorded, [0, 60_000, 120_000], "the minute counts from the last recorded visit");
    at(200_000, { ...deps, platform: { ...deps.platform, recordVisit: () => Promise.reject(new Error("storage is locked")) } });
    await new Promise((r) => setTimeout(r, 0));
    at(260_000);
    eq(recorded.length, 4, "a visit that couldn't be recorded is harmless, and the next one is");
  } finally {
    useExpiry.setState(before, true);
  }
});
