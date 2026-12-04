// The platform seam (src/lib/platform, issue #4): one codebase for the desktop app and the web build.
import fs from "node:fs";
import path from "node:path";
import { eq, ok, test } from "./harness";
import { platform as desktop } from "../src/lib/platform/desktop";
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
