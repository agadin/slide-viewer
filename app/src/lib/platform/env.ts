/**
 * What the page can see about where it runs, without importing any host package (safe in every build).
 */
const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
export const isMac = ua.includes("Mac");
export const isWindows = ua.includes("Windows");
/** running inside the desktop app's window (read once at load) */
export const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
/** running in the real desktop app, not a test stand-in */
export const inRealApp = () => hasTauri && !(window as { __SV_TEST__?: boolean }).__SV_TEST__;
