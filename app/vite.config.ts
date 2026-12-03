import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

const platformDir = new URL("./src/lib/platform/", import.meta.url).pathname;

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // which platform (src/lib/platform) this build runs on: desktop (Tauri) unless VITE_TARGET=web or --mode web
  const target: "desktop" | "web" = (process.env.VITE_TARGET || (mode === "web" ? "web" : "desktop")) === "web" ? "web" : "desktop";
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
        if (target !== "web") return null;
        if (source.startsWith("@tauri-apps/")) this.error(`the web build must not import ${source} (from ${importer}); go through src/lib/platform`);
        if (source === "./desktop" && importer?.startsWith(platformDir) && importer.endsWith("/index.ts")) return `${platformDir}web.ts`;
        return null;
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
    port: 1420,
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
