import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
// @ts-expect-error type error without @types/node package
import fs from "node:fs";
// @ts-expect-error type error without @types/node package
import path from "node:path";
const host = process.env.TAURI_DEV_HOST;

const platformDir = new URL("./src/lib/platform/", import.meta.url).pathname;

const TYPES: Record<string, string> = { ".json": "application/json", ".jpg": "image/jpeg", ".png": "image/png" };
/**
 * Web target, dev and preview only: serve a tile tree from disk at the tile root (default: the repo's
 * gitignored web-tiles/ at /tiles; WEB_TILES_DIR picks another folder). Production serves tiles from R2.
 */
function serveTiles(root: string, dir: string) {
  const base = path.resolve(dir);
  type Res = { statusCode: number; setHeader(k: string, v: string): void; end(b?: unknown): void };
  return (req: { url?: string }, res: Res, next: () => void) => {
    const url = decodeURIComponent((req.url ?? "").split("?")[0]);
    if (!url.startsWith(`${root}/`)) return next();
    const file = path.resolve(base, `.${url.slice(root.length)}`);
    if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      res.statusCode = 404;
      return res.end("not found");
    }
    res.setHeader("Content-Type", TYPES[path.extname(file)] ?? "application/octet-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.end(fs.readFileSync(file));
  };
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // which platform (src/lib/platform) this build runs on: desktop (Tauri) unless VITE_TARGET=web or --mode web,
  // or VITE_TARGET=ios (the iPad app: Tauri for iOS, src/lib/platform/ios.ts)
  const want = process.env.VITE_TARGET || (mode === "web" ? "web" : "desktop");
  const target: "desktop" | "web" | "ios" = want === "web" ? "web" : want === "ios" ? "ios" : "desktop";
  // web target: the tile tree's URL (src/lib/platform/web.ts reads the same variable) and, in dev, its folder
  const tileRoot = (process.env.VITE_TILE_ROOT || "/tiles").replace(/\/+$/, "");
  const tilesDir = process.env.WEB_TILES_DIR || new URL("../web-tiles", import.meta.url).pathname;
  return {
  define: { "import.meta.env.VITE_TARGET": JSON.stringify(target) },
  build: target === "web" ? { outDir: "dist-web" } : {},
  plugins: [
    react(),
    {
      // the web build swaps the desktop platform for the web one and refuses any Tauri package
      name: "platform-target",
      enforce: "pre" as const,
      resolveId(source: string, importer: string | undefined) {
        // the iPad build: index.ts's "./desktop" becomes ./ios.ts (which builds on desktop.ts itself)
        if (target === "ios")
          return source === "./desktop" && importer?.startsWith(platformDir) && importer.endsWith("/index.ts") ? `${platformDir}ios.ts` : null;
        if (target !== "web") return null;
        if (source.startsWith("@tauri-apps/")) this.error(`the web build must not import ${source} (from ${importer}); go through src/lib/platform`);
        if (source === "./desktop" && importer?.startsWith(platformDir) && importer.endsWith("/index.ts")) return `${platformDir}web.ts`;
        return null;
      },
    },
    {
      // web target: npm run dev:web (and vite preview --mode web) serve local tiles at the tile root
      name: "web-tiles",
      configureServer(server) {
        if (target === "web" && tileRoot.startsWith("/")) server.middlewares.use(serveTiles(tileRoot, tilesDir));
      },
      configurePreviewServer(server) {
        if (target === "web" && tileRoot.startsWith("/")) server.middlewares.use(serveTiles(tileRoot, tilesDir));
      },
    },
    {
      // the help wiki lives outside the app folder: watch it so new articles and images appear in dev
      name: "watch-help-docs",
      configureServer(server) {
        server.watcher.add(new URL("../docs/help", import.meta.url).pathname);
      },
    },
  ],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    // the web target (npm run dev:web) and the iPad app (npm run dev:ios, tauri.ios.conf.json) use their own
    // ports, so they never collide with `tauri dev` (1420, also Micro Speed Grader's) or the smoke run (1437)
    port: target === "web" ? 1425 : target === "ios" ? 1438 : 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    // the help articles and their images live in ../docs/help (also read on GitHub)
    fs: { allow: [".."] },
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
  };
});
