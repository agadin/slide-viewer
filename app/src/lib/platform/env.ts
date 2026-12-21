/**
 * What the page can see about where it runs, without importing any host package (safe in every build).
 */
const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
/** an iPad: iPadOS reports a Mac user agent, but a Mac has no multi-touch screen */
export const isIPad = /iPad/.test(ua) || (ua.includes("Mac") && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1);
/** an iPhone (its user agent says "like Mac OS X", so it must be ruled out of isMac too) */
export const isIPhone = /iPhone|iPod/.test(ua);
/** a touch-first Apple device (iPad or iPhone): long press for menus, finger-sized controls */
export const isTouchIOS = isIPad || isIPhone;
/** macOS (not an iPad or iPhone): Mac-style shortcuts, and the window's traffic lights over the top bar */
export const isMac = ua.includes("Mac") && !isTouchIOS;
export const isWindows = ua.includes("Windows");
/** running inside the desktop app's window (read once at load) */
export const hasTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
/** running in the real desktop app, not a test stand-in */
export const inRealApp = () => hasTauri && !(window as { __SV_TEST__?: boolean }).__SV_TEST__;
