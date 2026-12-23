/**
 * The frontend's API to its host (desktop app or web build). SHARED, effectively frozen: builders call
 * these rather than the host directly. Each call goes to `platform` (src/lib/platform: `desktop.ts` wraps
 * the Tauri commands in src-tauri/src/lib.rs, `web.ts` the static web build). Ask `platform.can.*`
 * whether a feature is there.
 */
import { platform } from "./platform";
import type { ImgFormat } from "./platform";
import { isWindows } from "./platform";

export { platform };
export type { AppUpdate, Capabilities, ImgFormat, Platform } from "./platform";
export { hasTauri, inRealApp, isIPad, isIPhone, isMac, isTouchIOS } from "./platform";

// ---- slides (formats)
/** `series`: which image of a multi-image file (SlideInfo.series); 0 = the default one */
export const openSlide = (path: string, series = 0) => platform.openSlide(path, series);
export const closeSlide = (id: number) => platform.closeSlide(id);
export const slideInfo = (id: number) => platform.slideInfo(id);
export const slideZPlanes = (id: number) => platform.slideZPlanes(id);
/** lower-case with the dot: [".bif", ".czi", ".dcm", ".jpeg", …] */
export const supportedExtensions = () => platform.supportedExtensions();
export const slideAssociated = (id: number, name: string, maxPx?: number, format: ImgFormat = "jpeg") =>
  platform.slideAssociated(id, name, maxPx, format);
/** level-0 rect scaled to outWidth × outHeight. "rgba" gives raw bytes for `new ImageData`. */
export const slideRegion = (
  id: number,
  r: { x: number; y: number; width: number; height: number; outWidth: number; outHeight: number; z?: number },
  format: ImgFormat = "jpeg",
) => platform.slideRegion(id, r, format);
/** the whole slide fitted into maxPx (size = fitSize(info.width, info.height, maxPx)) */
export const slideOverview = (id: number, maxPx: number, z = 0, format: ImgFormat = "rgba") => platform.slideOverview(id, maxPx, z, format);
/** the size slide_overview / the Rust `fit` produce */
export const fitSize = (w: number, h: number, maxPx: number) => {
  const s = Math.min(1, maxPx / Math.max(w, h, 1));
  return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
};

// ---- folder browser (browser)
/** listen to "scan-progress" (ScanProgress) for progress */
export const scanFolder = (dir: string) => platform.scanFolder(dir);
/** JPEG bytes */
export const slideThumbnail = (path: string, maxPx = 256) => platform.slideThumbnail(path, maxPx);

// ---- annotation files (annotations)
export const annotationPaths = (slidePath: string) => platform.annotationPaths(slidePath);
/** keep an .ndpa under a new name in the app's data folder (see Platform) */
export const setAsideAnnotations = (slidePath: string, which: "slide" | "app") => platform.setAsideAnnotations(slidePath, which);

// ---- generic files
export const listFiles = (dir: string, suffixes: string[] = []) => platform.listFiles(dir, suffixes);
/** maxBytes: reject files larger than this */
export const readText = (path: string, maxBytes?: number) => platform.readText(path, maxBytes);
export const readBytes = (path: string) => platform.readBytes(path);
/** atomic (temp + rename); keepBackup leaves the previous version as <file>.bak */
export const writeText = (path: string, contents: string, keepBackup = false) => platform.writeText(path, contents, keepBackup);
export const writeBytes = (path: string, data: Uint8Array) => platform.writeBytes(path, data);
/** data must be a PNG (e.g. from canvas.toBlob) */
export const savePng = (path: string, data: Uint8Array) => platform.savePng(path, data);
export const pathExists = (path: string) => platform.pathExists(path);

// ---- windows
/** opens/focuses the separate Preferences window; rejects where there is none */
export const openPreferencesWindow = () => platform.openPreferencesWindow();
/** Open a help article ("article" or "article/section") in the Help window; otherwise the in-page panel. */
export const showHelp = async (ref: string) => {
  try {
    await platform.openHelpWindow(ref);
  } catch {
    const { useStore } = await import("./store");
    useStore.getState().setUi({ help: ref });
  }
};
/** Open a web link in the user's browser. */
export const openExternal = (url: string) => platform.openExternal(url);
/** Show a file or folder in Finder / Explorer. */
export const revealFile = (p: string) => platform.revealFile(p);
/** Folder picker; null when cancelled or unavailable. */
export const pickFolder = (title = "Choose a folder of slides"): Promise<string | null> => platform.pickFolder(title);
/** Save dialog; null when cancelled. */
export const pickSavePath = (defaultPath: string, filters: { name: string; extensions: string[] }[]) => platform.pickSavePath(defaultPath, filters);

/** Tile URL (CONTRACTS.md "Tile scheme"). */
export const tileUrl = (id: number, level: number, x: number, y: number, z = 0) => platform.tileUrl(id, level, x, y, z);

export const sep = isWindows ? "\\" : "/";
export const basename = (p: string) => p.split(/[\\/]/).pop() ?? p;
export const dirname = (p: string) => {
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return i <= 0 ? p : p.slice(0, i);
};
/** add the extension if a save dialog's path doesn't already end with it: withExt("a", "ndpa") → "a.ndpa" */
export const withExt = (p: string, ext: string) => (p.toLowerCase().endsWith(`.${ext}`) ? p : `${p}.${ext}`);
export const joinPath = (...parts: string[]) =>
  parts.map((p, i) => (i === 0 ? p.replace(/[\\/]+$/, "") : p.replace(/^[\\/]+|[\\/]+$/g, ""))).join(sep);
