// The platform seam (src/lib/platform, issue #4): one codebase for the desktop app and the web build.
import fs from "node:fs";
import path from "node:path";
import { eq, ok, test } from "./harness";
import { platform as desktop } from "../src/lib/platform/desktop";
import { platform as ios, pickedPath } from "../src/lib/platform/ios";
import { platform as web } from "../src/lib/platform/web";

const SRC = path.resolve("src");
const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : /\.(ts|tsx|js|jsx|mjs)$/.test(e.name) ? [p] : [];
  });

test("platform: only src/lib/platform/desktop* imports the Tauri packages", () => {
  const all = files(SRC);
  ok(all.length > 20, `found the app's source files (${all.length})`);
  const allowed = (f: string) => /^lib[\\/]platform[\\/]desktop[^\\/]*$/.test(path.relative(SRC, f));
  const bad = all.filter((f) => !allowed(f) && /@tauri-apps\//.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(SRC, f));
  eq(bad, [], "no file outside src/lib/platform/desktop* mentions @tauri-apps/");
  ok(all.some((f) => allowed(f) && fs.readFileSync(f, "utf8").includes("@tauri-apps/api/core")), "desktop.ts holds the Tauri calls");
});

test("platform: the web platform implements everything the desktop one does", () => {
  eq(Object.keys(web).sort(), Object.keys(desktop).sort(), "same methods");
  eq(Object.keys(web.can).sort(), Object.keys(desktop.can).sort(), "same capabilities");
  eq(
    Object.entries(web.can).filter(([, v]) => v).map(([k]) => k),
    ["importNdpa", "downloadAllAnnotations", "annotationExpiry"],
    "on the web only the browser's own annotation storage is on (.ndpa import, download all, expiry; no folders, file pickers, disk, windows, menus or updates)",
  );
  eq([desktop.target, web.target], ["desktop", "web"], "targets");
});

test("platform: outside the app the desktop capabilities are off (as hasTauri was)", () => {
  ok(!("__TAURI_INTERNALS__" in window), "test window has no Tauri");
  ok(Object.values(desktop.can).every((v) => v === false), "no capability claims the app");
  eq(desktop.library, null, "the desktop has no fixed library (folders are picked)");
});

test("platform: the web build swaps the platform and refuses Tauri packages", () => {
  const vite = fs.readFileSync(path.resolve("vite.config.ts"), "utf8");
  ok(vite.includes("web.ts") && vite.includes('source.startsWith("@tauri-apps/")'), "vite.config.ts redirects ./desktop and rejects @tauri-apps in the web build");
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  ok(/--mode web|VITE_TARGET=web/.test(pkg.scripts["build:web"] ?? ""), "npm run build:web builds the web target");
});

test("platform: the iPad platform is the desktop one minus what iOS can't do", () => {
  // plus the iOS-only extras (optional in Platform): the app's own folder (Recently Opened) and putting the
  // web view back after the keyboard moved it, and the bundled sample slide
  const extras = ["appFolder", "resetPageScroll", "sampleSlide"];
  eq(Object.keys(ios).filter((k) => !extras.includes(k)).sort(), Object.keys(desktop).sort(), "same methods");
  ok(typeof ios.resetPageScroll === "function" && !("resetPageScroll" in desktop), "only the iPad and iPhone reset the page scroll");
  ok(typeof ios.appFolder === "function" && !("appFolder" in desktop), "only the iPad has an app folder");
  ok(typeof ios.sampleSlide === "function" && !("sampleSlide" in desktop), "only the iPad and iPhone ship a sample slide");
  eq(Object.keys(ios.can).sort(), Object.keys(desktop.can).sort(), "same capabilities");
  eq(ios.target, "ios", "target");
  for (const k of ["openFolder", "revealFile", "nativeMenu", "preferencesWindow", "helpWindow", "updater", "importNdpa", "downloadAllAnnotations", "annotationExpiry"] as const)
    eq(ios.can[k], false, `iOS: no ${k}`);
  // the rest follow the app being there, as on the desktop (false in this test window)
  eq([ios.can.openFile, ios.can.saveToDisk], [false, false], "outside the app: no picker, no files");
  eq(ios.library, null, "no fixed library: slides come from the Files picker");
  eq(ios.annotationPaths, desktop.annotationPaths, "annotation files through the same Rust command");
});

test("platform: iOS picker URLs become paths", () => {
  eq(pickedPath("file:///private/var/mobile/Containers/Data/Application/X/tmp/edu.rice.slideviewer-Inbox/VMS%20104.ndpi"),
    "/private/var/mobile/Containers/Data/Application/X/tmp/edu.rice.slideviewer-Inbox/VMS 104.ndpi");
  eq(pickedPath("file://localhost/a/b.svs"), "/a/b.svs");
  eq(pickedPath("/already/a/path.ndpi"), "/already/a/path.ndpi");
});

test("platform: the iPad build swaps in ios.ts on its own port", () => {
  const vite = fs.readFileSync(path.resolve("vite.config.ts"), "utf8");
  ok(vite.includes("ios.ts") && vite.includes('target === "ios" ? 1438'), "vite.config.ts redirects ./desktop to ios.ts and serves on 1438");
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  ok(/VITE_TARGET=ios/.test(pkg.scripts["dev:ios"] ?? "") && /VITE_TARGET=ios/.test(pkg.scripts["build:ios"] ?? ""), "npm run dev:ios / build:ios");
  const conf = JSON.parse(fs.readFileSync(path.resolve("src-tauri/tauri.ios.conf.json"), "utf8"));
  eq([conf.build.beforeDevCommand, conf.build.devUrl], ["npm run dev:ios", "http://localhost:1438"], "tauri ios dev runs the iPad build");
});

test("platform: on the iPad, saving goes through the app's folder and the iOS save sheet", async () => {
  // pickSavePath doesn't open the plugin's save dialog (on iOS it can't return a writable place): it
  // returns a marked name, and the write that follows saves into Documents and then opens the sheet
  const p = await ios.pickSavePath("/private/var/mobile/tmp/Inbox/VMS104.ndpi.ndpa", []);
  eq(p, "ios-export:/VMS104.ndpi.ndpa", "a marked name, not a path");
  eq(await ios.pickSavePath("snap.png", []), "ios-export:/snap.png", "a bare name works too");
  eq(p!.split(/[\\/]/).pop(), "VMS104.ndpi.ndpa", "basename() of the marked name is the plain name (shown in Exported …)");
  const src = fs.readFileSync(path.resolve("src/lib/platform/ios.ts"), "utf8");
  ok(/writeText[\s\S]*exportToFiles[\s\S]*writeBytes[\s\S]*exportToFiles[\s\S]*savePng[\s\S]*exportToFiles/.test(src), "text, bytes and PNG writes to a marked name all export");
  ok(!fs.readFileSync(path.resolve("src/lib/platform/desktop.ts"), "utf8").includes("desktop-ios"), "the desktop platform never loads the iPad-only calls");
});
