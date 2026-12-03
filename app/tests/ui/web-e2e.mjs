#!/usr/bin/env node
/**
 * Web build, end to end (issue #4): `npm run test:web-e2e`.
 *
 *  1. writes a patterned 3000 × 2000 PNG and converts it with the real converter
 *     (`cargo run --release --example webexport`; plain images need no OpenSlide);
 *  2. builds the web target (`vite build --mode web`) with VITE_TILE_ROOT pointing at those tiles;
 *  3. serves both (its own small static server, port WEB_E2E_PORT, default 5193) and, in headless Chromium:
 *     the library shows the slide, it opens, tiles load (every tile request 200, full resolution reached),
 *     a pin placed with the pin tool autosaves and survives a reload, "Download .ndpa" gives a well-formed
 *     NDPA file with the pin that the app's `parseNdpa` reads (and Micro Speed Grader's, when that repo is
 *     on this machine; xmllint too when installed), "Import .ndpa…" loads an edited copy, a snapshot
 *     downloads as PNG, and nothing logs an error.
 *
 * Everything goes in a temporary folder that is removed afterwards (WEB_E2E_KEEP=1 keeps it).
 * Exits 1 on any failed check. Stops only the server it started.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { JSDOM } from "jsdom";
import { chromium } from "playwright";

const here = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(here, "../..");
const PORT = Number(process.env.WEB_E2E_PORT || 5193);
if (PORT === 1420 || PORT === 1425 || PORT === 1437) throw new Error("ports 1420, 1425 and 1437 belong to the dev servers");
const BASE = `http://localhost:${PORT}/`;
const TILE_ROOT = "/e2e-tiles";
const W = 3000, H = 2000, NAME = "web-e2e.png";
const MSG_NDPA = "/Users/alexandergadin/vscode/micro-speed-grader/app/src/lib/ndpa.ts";

const failures = [];
function check(ok, what, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"} ${what}${!ok && detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(what);
}
const step = (s) => console.log(`# ${s}`);
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${r.status ?? r.signal})`);
};

// ---------------------------------------------------------------- the fixture image

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b) => {
  let c = 0xffffffff;
  for (const v of b) c = CRC[(c ^ v) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** an RGB PNG: a colour gradient, a 100 px grid and a dark disc, so tiles differ everywhere */
function patternPng(w, h) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      const o = row + 1 + x * 3;
      const grid = x % 100 < 3 || y % 100 < 3;
      const disc = (x - w * 0.4) ** 2 + (y - h * 0.5) ** 2 < (h * 0.2) ** 2;
      raw[o] = grid ? 40 : disc ? 90 : 160 + ((x * 90) / w) | 0;
      raw[o + 1] = grid ? 40 : disc ? 30 : 120 + ((y * 100) / h) | 0;
      raw[o + 2] = grid ? 120 : disc ? 140 : 200;
    }
  }
  const chunk = (type, body) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(body.length);
    const tb = Buffer.concat([Buffer.from(type, "ascii"), body]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(tb));
    return Buffer.concat([len, tb, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

// ---------------------------------------------------------------- static server (the build + the tiles)

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".jpg": "image/jpeg", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".woff": "font/woff", ".md": "text/markdown" };
function serve(dist, tiles) {
  const send = (res, file) => {
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  };
  const inside = (base, rel) => {
    const f = path.resolve(base, `.${rel}`);
    return f.startsWith(base + path.sep) && fs.existsSync(f) && fs.statSync(f).isFile() ? f : null;
  };
  return http.createServer((req, res) => {
    const url = decodeURIComponent((req.url ?? "/").split("?")[0]);
    if (url.startsWith(`${TILE_ROOT}/`)) {
      const f = inside(tiles, url.slice(TILE_ROOT.length));
      if (f) return send(res, f);
      res.writeHead(404).end("not found");
      return;
    }
    const f = inside(dist, url === "/" ? "/index.html" : url);
    if (f) return send(res, f);
    res.writeHead(404).end("not found");
  });
}

// ---------------------------------------------------------------- NDPA checks (outside the browser)

function hasXmllint() {
  try {
    execFileSync("xmllint", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** the app's (and MSG's) parseNdpa, bundled for node the way npm run test:logic does */
async function parsers(tmp) {
  const g = globalThis;
  const w = new JSDOM("").window;
  g.DOMParser ??= w.DOMParser;
  g.XMLSerializer ??= w.XMLSerializer;
  const out = [];
  for (const [label, src] of [["the app's parseNdpa", path.join(appDir, "src/lib/ndpa.ts")], ["Micro Speed Grader's parseNdpa", MSG_NDPA]]) {
    if (!fs.existsSync(src)) continue;
    const file = path.join(tmp, `${label.replace(/\W+/g, "-")}.mjs`);
    run("npx", ["rolldown", src, "--platform", "node", "--format", "esm", "--no-codeSplitting", "-o", file], { cwd: appDir, stdio: "ignore" });
    out.push([label, (await import(pathToFileURL(file).href)).parseNdpa]);
  }
  return out;
}

// ---------------------------------------------------------------- the run

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sv-web-e2e-"));
  let server = null, browser = null;
  try {
    step("fixture: a patterned PNG converted with webexport");
    const img = path.join(tmp, NAME);
    fs.writeFileSync(img, patternPng(W, H));
    const tiles = path.join(tmp, "tiles");
    run("cargo", ["run", "--release", "--quiet", "--example", "webexport", "--", tiles, img], { cwd: path.join(appDir, "src-tauri") });
    const catalog = JSON.parse(fs.readFileSync(path.join(tiles, "catalog.json"), "utf8"));
    const slug = catalog.slides[0]?.slug;
    check(catalog.slides.length === 1 && slug, "the converter wrote a catalog with the slide", JSON.stringify(catalog).slice(0, 200));
    const info = JSON.parse(fs.readFileSync(path.join(tiles, "slides", slug, "info.json"), "utf8"));
    check(info.tileSize === 512 && info.width === W && info.height === H, "info.json: 512 px tiles, the image's size");

    step("web build with VITE_TILE_ROOT");
    const dist = path.join(tmp, "dist");
    run("npx", ["vite", "build", "--mode", "web", "--outDir", dist, "--emptyOutDir", "--logLevel", "warn"], { cwd: appDir, env: { ...process.env, VITE_TILE_ROOT: TILE_ROOT } });
    const js = fs.readdirSync(path.join(dist, "assets")).filter((f) => f.endsWith(".js")).map((f) => fs.readFileSync(path.join(dist, "assets", f), "utf8")).join("\n");
    check(js.includes(TILE_ROOT), "the bundle uses the tile root it was built with");
    check(!/open_slide|plugin:(dialog|updater|opener)/.test(js), "the bundle holds no desktop (Tauri) calls");

    server = serve(path.resolve(dist), path.resolve(tiles));
    await new Promise((ok, fail) => server.once("error", fail).listen(PORT, ok));

    step("in the browser");
    browser = await chromium.launch();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true });
    const page = await ctx.newPage();
    const errors = [];
    const tileOk = new Set(), tileBad = [];
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("dialog", (d) => void d.accept());
    page.on("response", (r) => {
      const u = new URL(r.url());
      if (!u.pathname.startsWith(`${TILE_ROOT}/`)) return;
      if (r.status() !== 200) tileBad.push(`${r.status()} ${u.pathname}`);
      else if (/\/\d+\/\d+_\d+\.jpg$/.test(u.pathname)) tileOk.add(u.pathname);
    });

    await page.goto(BASE);
    const item = page.locator('[role="treeitem"]', { hasText: "web-e2e" });
    await item.waitFor({ timeout: 15000 });
    check((await page.locator('[role="treeitem"]').count()) === 1, "the library lists the one slide without choosing a folder");
    check((await page.getByText("Choose Folder…").count()) === 0, "no folder picker on the web");
    await item.click();
    await page.waitForFunction((n) => document.title.includes(n), NAME, { timeout: 15000 });
    await page.waitForSelector(".openseadragon-canvas");
    await sleep(2500);
    check(tileOk.size > 0, `tiles load (${tileOk.size} so far)`);

    // zoom in all the way: full-resolution tiles
    const canvas = page.locator(".openseadragon-canvas");
    const box = await canvas.boundingBox();
    for (let i = 0; i < 12; i++) {
      await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.5);
      await page.mouse.wheel(0, -400);
      await sleep(150);
    }
    await sleep(2500);
    const maxLevel = info.maxLevel;
    check([...tileOk].some((p) => p.includes(`/${slug}/${maxLevel}/`)), `full-resolution tiles (level ${maxLevel}) load`);
    await page.reload(); // back to the whole slide
    await page.waitForFunction((n) => document.title.includes(n), NAME, { timeout: 15000 });
    await page.waitForSelector(".openseadragon-canvas");
    await sleep(2000);
    check(true, "reload reopens the last slide");

    // a pin with the pin tool
    const c2 = await page.locator(".openseadragon-canvas").boundingBox();
    await page.locator(".openseadragon-canvas").focus();
    await page.keyboard.press("p");
    await page.mouse.click(c2.x + c2.width * 0.5, c2.y + c2.height * 0.5);
    const editor = page.locator(".ann-title-editor");
    await editor.waitFor({ timeout: 5000 });
    await editor.fill("E2E pin");
    await page.keyboard.press("Enter");
    await page.keyboard.press("v");
    await page.locator(".ann-status", { hasText: /^Saved$/ }).waitFor({ timeout: 10000 });
    check(true, "the pin autosaves (in the browser)");
    check((await page.locator(".ann-list li", { hasText: "E2E pin" }).count()) === 1, "the pin is listed");

    // it survives a reload
    await page.reload();
    await page.waitForFunction((n) => document.title.includes(n), NAME, { timeout: 15000 });
    const listed = await page.locator(".ann-list li", { hasText: "E2E pin" }).waitFor({ timeout: 10000 }).then(() => true, () => false);
    check(listed, "the pin is still there after a reload");
    const badge = await page.locator('[role="treeitem"]', { hasText: "web-e2e" }).locator(".br-badge").textContent().catch(() => "");
    check(/1/.test(badge ?? ""), "the library shows the annotation badge", badge ?? "");

    // download
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: /Download \.ndpa/ }).click()]);
    check(dl.suggestedFilename() === `${NAME}.ndpa`, `the download is named ${NAME}.ndpa`, dl.suggestedFilename());
    const file = path.join(tmp, "downloaded.ndpa");
    await dl.saveAs(file);
    const xml = fs.readFileSync(file, "utf8");
    check(xml.startsWith('<?xml version="1.0" encoding="utf-8" standalone="yes"?>'), "NDPA declaration");
    check(/<annotations>[\s\S]*<ndpviewstate id="\d+">[\s\S]*<title>E2E pin<\/title>[\s\S]*<annotation type="pin" displayname="AnnotatePin"/.test(xml), "an ndpviewstate with the pin");
    const doc = new (new JSDOM("").window.DOMParser)().parseFromString(xml, "application/xml");
    check(!doc.getElementsByTagName("parsererror").length, "well-formed XML (jsdom's strict parser)");
    if (hasXmllint()) {
      let lint = null;
      try {
        execFileSync("xmllint", ["--noout", file], { stdio: ["ignore", "ignore", "pipe"] });
      } catch (e) {
        lint = String(e.stderr ?? e);
      }
      check(!lint, "well-formed XML (xmllint)", lint ?? "");
    } else console.log("     (xmllint not installed: skipped)");
    for (const [label, parse] of await parsers(tmp)) {
      const pins = parse(xml);
      const p = pins.find((a) => a.title === "E2E pin");
      check(pins.length === 1 && p?.type === "pin", `${label} reads the pin`, JSON.stringify(pins));
      // uncalibrated plain image: 1 µm per px from the image centre
      check(p && Math.abs(p.xNm) <= (W / 2) * 1000 && Math.abs(p.yNm) <= (H / 2) * 1000, `${label}: the pin lies on the slide`, JSON.stringify(p));
    }

    // import an edited copy
    const edited = path.join(tmp, "edited.ndpa");
    fs.writeFileSync(edited, xml.replace("<title>E2E pin</title>", "<title>Imported pin</title>"));
    await page.locator('input[type="file"]').setInputFiles(edited);
    const imported = await page.locator(".ann-list li", { hasText: "Imported pin" }).waitFor({ timeout: 5000 }).then(() => true, () => false);
    check(imported, "Import .ndpa… replaces the annotations with the file's");
    await page.locator(".ann-status", { hasText: /^Saved$/ }).waitFor({ timeout: 10000 }).catch(() => {});
    const [dl2] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: /Download \.ndpa/ }).click()]);
    const back = fs.readFileSync(await dl2.path(), "utf8");
    check(back === fs.readFileSync(edited, "utf8"), "…and downloading again gives that file back byte for byte");

    // a snapshot downloads (regions composited from tiles in the browser)
    await page.locator(".openseadragon-canvas").focus();
    await page.keyboard.press("Shift+S");
    const dlBtn = page.locator(".modal button", { hasText: /^Download$/ });
    await dlBtn.waitFor({ timeout: 5000 });
    const [snap] = await Promise.all([page.waitForEvent("download"), dlBtn.click()]);
    const png = fs.readFileSync(await snap.path());
    check(png.subarray(0, 4).equals(Buffer.from([137, 80, 78, 71])), "Snapshot ▸ Download gives a PNG");

    // the overview and stain analysis read pixels composited from tiles
    await page.getByRole("tab", { name: /adjust/i }).click();
    await page.getByRole("button", { name: "Detect stain" }).click();
    const analysed = await page
      .waitForFunction(() => !/Not analysed yet/.test(document.querySelector("#adj-readout")?.textContent ?? "Not analysed yet") && !/…/.test(document.querySelector("#adj-readout")?.textContent ?? ""), null, { timeout: 15000 })
      .then(() => true, () => false);
    check(analysed, "Detect stain analyses the overview (pixels composited from tiles)", await page.locator("#adj-readout").textContent());
    check(tileBad.length === 0, "every tile request answered 200", tileBad.slice(0, 5).join(", "));
    check(errors.length === 0, "no console errors", errors.slice(0, 5).join(" | "));
  } finally {
    await browser?.close();
    server?.close();
    if (process.env.WEB_E2E_KEEP) console.log(`kept ${tmp}`);
    else fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main()
  .catch((e) => {
    console.error(e);
    failures.push(String(e));
  })
  .finally(() => {
    console.log(`\n${failures.length ? `${failures.length} web end-to-end checks failed` : "web end-to-end: all checks passed"}`);
    process.exit(failures.length ? 1 : 0);
  });
