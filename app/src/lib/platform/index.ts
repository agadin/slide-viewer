/**
 * The platform this build runs on. Imports the desktop one; the web build (VITE_TARGET=web or
 * `vite build --mode web`) swaps "./desktop" for "./web" here (vite.config.ts), so the web bundle
 * holds no desktop host code. Both implementations are type-checked against `Platform` by tsc.
 */
export { platform } from "./desktop";
export * from "./env";
export type * from "./types";
