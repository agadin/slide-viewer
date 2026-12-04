// Annotations kept in the browser (lib/retention.ts, lib/zip.ts): the store-only ZIP writer (parsed back
// here, and checked with `unzip -t` when it is installed), the 7-day expiry with a fake clock, the web
// platform's storedAnnotations / removeStoredAnnotations / lastVisit / recordVisit against an in-memory
// store, and both capabilities off on the desktop.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { eq, ok, test } from "./harness";
import { crc32, zipStore } from "../src/lib/zip";
import { DAY_MS, RETENTION_DAYS, RETENTION_MS, archiveFiles, archiveName, downloadArchive, expireNow, isExpired, startCheck, type RetentionDeps } from "../src/lib/retention";
import { LAST_VISIT_KEY, annotationKeys, createWebPlatform } from "../src/lib/platform/web";
import { memoryStore } from "../src/lib/platform/webstore";
import { platform as desktop } from "../src/lib/platform/desktop";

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

const hasUnzip = () => spawnSync("unzip", ["-v"], { stdio: "ignore" }).status === 0;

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
      const t = spawnSync("unzip", ["-t", f], { encoding: "utf8" });
      ok(t.status === 0 && /No errors detected/.test(t.stdout), `unzip -t: no errors${t.status ? ` (${t.stdout}${t.stderr})` : ""}`);
      const p = spawnSync("unzip", ["-p", f, "VMS104.ndpi.ndpa"], { encoding: "utf8" });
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
  const store = memoryStore();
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
