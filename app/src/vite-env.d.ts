/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** "desktop" (default) or "web": which src/lib/platform implementation the build uses (vite.config.ts) */
  readonly VITE_TARGET: "desktop" | "web";
}
