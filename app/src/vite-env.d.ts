/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "desktop" (default) or "web": which src/lib/platform implementation the build uses (vite.config.ts) */
  readonly VITE_TARGET: "desktop" | "web";
  /** web build: where the static tiles are (catalog.json, slides/…); default "/tiles" (src/lib/platform/web.ts) */
  readonly VITE_TILE_ROOT?: string;
}
