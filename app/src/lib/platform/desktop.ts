/**
 * The desktop (Tauri) platform: typed wrappers for every Tauri command (src-tauri/src/lib.rs) and the
 * Tauri plugins. The ONLY module allowed to import the Tauri packages (tests/platform.test.ts checks).
 */
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import type { AnnotationPaths, ScanResult, SlideInfo, ZPlane } from "../types";
import { hasTauri, inRealApp, isWindows } from "./env";
import type { ImgFormat, Platform, RegionRect } from "./types";

const bytes = async (p: Promise<ArrayBuffer>) => new Uint8Array(await p);
const rawWrite = (cmd: string, path: string, data: Uint8Array) =>
  invoke<void>(cmd, data, { headers: { path: encodeURIComponent(path) } });

/** Base URL of the custom `slide://` tile protocol (differs on Windows/WebView2). */
export const tileBase: string =
  (typeof window !== "undefined" && (window as unknown as { __SV_TILE_BASE__?: string }).__SV_TILE_BASE__) ||
  (isWindows ? "http://slide.localhost" : "slide://localhost");

export const platform: Platform = {
  target: "desktop",
  can: {
    openFolder: hasTauri,
    openFile: hasTauri,
    saveToDisk: hasTauri,
    revealFile: hasTauri,
    nativeMenu: hasTauri,
    preferencesWindow: hasTauri,
    helpWindow: hasTauri,
    get updater() {
      return inRealApp();
    },
    importNdpa: false,
    // annotations are files next to the slides, which the user has and keeps
    downloadAllAnnotations: false,
    annotationExpiry: false,
  },
  library: null,

  // ---- slides
  openSlide: (path: string, series = 0) => invoke<SlideInfo>("open_slide", { path, series }),
  closeSlide: (id: number) => invoke<boolean>("close_slide", { id }),
  slideInfo: (id: number) => invoke<SlideInfo | null>("slide_info", { id }),
  slideZPlanes: (id: number) => invoke<ZPlane[]>("slide_z_planes", { id }),
  supportedExtensions: () => invoke<string[]>("supported_extensions"),
  slideAssociated: (id: number, name: string, maxPx?: number, format: ImgFormat = "jpeg") =>
    bytes(invoke<ArrayBuffer>("slide_associated", { id, name, maxPx, format })),
  slideRegion: (id: number, r: RegionRect, format: ImgFormat = "jpeg") =>
    bytes(
      invoke<ArrayBuffer>("slide_region", {
        id,
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
        outWidth: Math.round(r.outWidth),
        outHeight: Math.round(r.outHeight),
        z: r.z ?? 0,
        format,
      }),
    ),
  slideOverview: (id: number, maxPx: number, z = 0, format: ImgFormat = "rgba") =>
    bytes(invoke<ArrayBuffer>("slide_overview", { id, maxPx, z, format })),
  tileUrl: (id: number, level: number, x: number, y: number, z = 0) =>
    z ? `${tileBase}/${id}/${z}/${level}/${x}_${y}.jpg` : `${tileBase}/${id}/${level}/${x}_${y}.jpg`,

  // ---- folder browser
  scanFolder: (dir: string) => invoke<ScanResult>("scan_folder", { dir }),
  slideThumbnail: (path: string, maxPx = 256) => bytes(invoke<ArrayBuffer>("slide_thumbnail", { path, maxPx })),

  // ---- files
  annotationPaths: (slidePath: string) => invoke<AnnotationPaths>("annotation_paths", { slidePath }),
  setAsideAnnotations: (slidePath: string, which: "slide" | "app") => invoke<void>("set_aside_annotations", { slidePath, which }),
  listFiles: (dir: string, suffixes: string[] = []) => invoke<string[]>("list_files", { dir, suffixes }),
  readText: (path: string, maxBytes?: number) => invoke<string>("read_text", { path, maxBytes }),
  readBytes: (path: string) => bytes(invoke<ArrayBuffer>("read_bytes", { path })),
  writeText: (path: string, contents: string, keepBackup = false) => invoke<void>("write_text", { path, contents, keepBackup }),
  writeBytes: (path: string, data: Uint8Array) => rawWrite("write_bytes", path, data),
  savePng: (path: string, data: Uint8Array) => rawWrite("save_png", path, data),
  pathExists: (path: string) => invoke<boolean>("path_exists", { path }),
  storedAnnotations: async () => [],
  removeStoredAnnotations: async () => 0,
  lastVisit: async () => null,
  recordVisit: async () => {},
  annotationsLast: async () => true,

  // ---- dialogs and the shell
  pickFolder: async (title: string) => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const r = await open({ directory: true, multiple: false, title });
      return typeof r === "string" ? r : null;
    } catch {
      return null;
    }
  },
  pickFile: async ({ title, filters }) => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const p = await open({ multiple: false, title, filters });
    return typeof p === "string" ? p : null;
  },
  pickSavePath: async (defaultPath, filters) => {
    try {
      const { save } = await import("@tauri-apps/plugin-dialog");
      return (await save({ defaultPath, filters })) ?? null;
    } catch {
      return null;
    }
  },
  openExternal: async (url: string) => {
    try {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
    } catch {
      window.open(url, "_blank", "noopener");
    }
  },
  revealFile: async (p: string) => {
    try {
      const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
      await revealItemInDir(p);
    } catch {
      /* not in the app */
    }
  },

  // ---- windows
  openPreferencesWindow: () => invoke<void>("open_preferences"),
  openHelpWindow: (ref: string) => invoke<void>("open_help", { topic: ref }),
  // async: outside the app getCurrentWindow() throws, which becomes a rejection the caller ignores
  setFullscreen: async (on: boolean) => getCurrentWindow().setFullscreen(on),
  // not async: getCurrentWindow() throws right away outside the app, as before the seam
  closeWindow: () => getCurrentWindow().close().catch(() => window.close()),

  // ---- events
  listen: <T>(event: string, cb: (payload: T) => void) =>
    hasTauri ? listen<T>(event, ({ payload }) => cb(payload)) : Promise.resolve(() => {}),
  emit: (event: string, payload?: unknown) => emit(event, payload),

  // ---- the app itself
  appVersion: () => import("@tauri-apps/api/app").then((m) => m.getVersion()),
  checkForUpdate: () => check(),
  relaunch: () => relaunch(),
};
