/**
 * The platform seam: everything the frontend needs from its host. The desktop app (Tauri, `desktop.ts`)
 * and the web build (static tiles, `web.ts`) each implement `Platform`; `index.ts` picks one at build time
 * (VITE_TARGET, see vite.config.ts). Only `desktop*.ts` may import the Tauri packages (tests/platform.test.ts).
 *
 * Components ask `platform.can.*` what the host supports; they never test which target they run in.
 */
import type { AnnotationPaths, ScanResult, SlideInfo, ZPlane } from "../types";

/** image encodings the region/associated/overview calls return */
export type ImgFormat = "jpeg" | "png" | "rgba";

/** level-0 rect scaled to outWidth × outHeight */
export type RegionRect = { x: number; y: number; width: number; height: number; outWidth: number; outHeight: number; z?: number };

/** a file-type filter for the open/save dialogs */
export type FileFilter = { name: string; extensions: string[] };

/** progress of an update download (the shape the Tauri updater reports) */
export type UpdateProgress =
  | { event: "Started"; data: { contentLength?: number } }
  | { event: "Progress"; data: { chunkLength: number } }
  | { event: "Finished" };

/** a newer version that can be installed */
export interface AppUpdate {
  version: string;
  body?: string;
  downloadAndInstall(onEvent?: (ev: UpdateProgress) => void): Promise<void>;
}

/** What the host can do. Read these, not the target, to show or hide a feature. */
export interface Capabilities {
  /** browse a folder of slides on disk (folder picker, scan, reopen the last folder) */
  readonly openFolder: boolean;
  /** open one slide file from disk with a file picker */
  readonly openFile: boolean;
  /** write files (annotations, snapshots) to a path the user picks; otherwise snapshots download */
  readonly saveToDisk: boolean;
  /** show a file in Finder / Explorer */
  readonly revealFile: boolean;
  /** the app menu bar sends "menu" events */
  readonly nativeMenu: boolean;
  /** Preferences open in their own window (otherwise a modal) */
  readonly preferencesWindow: boolean;
  /** Help opens in its own window (otherwise the in-page panel) */
  readonly helpWindow: boolean;
  /** check for and install app updates */
  readonly updater: boolean;
  /** annotations live in the host (the browser), not in files the user can reach: offer "Import .ndpa…" (upload) */
  readonly importNdpa: boolean;
  /** "Download All Annotations": one .zip of every slide's .ndpa the host keeps (`storedAnnotations`) */
  readonly downloadAllAnnotations: boolean;
  /**
   * The host keeps annotations only while the app is used: after RETENTION_DAYS (lib/retention.ts) without a
   * visit they are removed (`lastVisit`, `recordVisit`, `removeStoredAnnotations`)
   */
  readonly annotationExpiry: boolean;
}

/** an annotation file the host keeps (web: in the browser) */
export interface StoredAnnotation {
  /** the file name to give it: the slide's name + ".ndpa" ("VMS104.ndpi.ndpa") */
  name: string;
  /** its path in the app (`/Slide Library/VMS104.ndpi.ndpa`); null when its slide is no longer in the library */
  path: string | null;
  text: string;
}

export interface Platform {
  /** which build this is; for diagnostics only, use `can` for behaviour */
  readonly target: "desktop" | "web" | "ios";
  readonly can: Capabilities;
  /**
   * A fixed slide library the host provides (the web build's catalog), as a folder path for `scanFolder`.
   * The browser opens it at start instead of asking for a folder. null when the user picks folders (desktop).
   */
  readonly library: string | null;

  // ---- slides
  /** `series`: which image of a multi-image file (SlideInfo.series); 0 = the default one */
  openSlide(path: string, series?: number): Promise<SlideInfo>;
  closeSlide(id: number): Promise<boolean>;
  slideInfo(id: number): Promise<SlideInfo | null>;
  slideZPlanes(id: number): Promise<ZPlane[]>;
  /** lower-case with the dot: [".bif", ".czi", …] */
  supportedExtensions(): Promise<string[]>;
  slideAssociated(id: number, name: string, maxPx?: number, format?: ImgFormat): Promise<Uint8Array>;
  slideRegion(id: number, r: RegionRect, format?: ImgFormat): Promise<Uint8Array>;
  slideOverview(id: number, maxPx: number, z?: number, format?: ImgFormat): Promise<Uint8Array>;
  /** Tile URL (CONTRACTS.md "Tile scheme") */
  tileUrl(id: number, level: number, x: number, y: number, z?: number): string;

  // ---- folder browser
  /** progress arrives as "scan-progress" events (`listen`) */
  scanFolder(dir: string): Promise<ScanResult>;
  /** JPEG bytes */
  slideThumbnail(path: string, maxPx?: number): Promise<Uint8Array>;

  // ---- files
  annotationPaths(slidePath: string): Promise<AnnotationPaths>;
  /** keep an .ndpa under a new name in the app's data folder: "app" moves the app's copy there, "slide" copies the file next to the slide */
  setAsideAnnotations(slidePath: string, which: "slide" | "app"): Promise<void>;
  listFiles(dir: string, suffixes?: string[]): Promise<string[]>;
  readText(path: string, maxBytes?: number): Promise<string>;
  readBytes(path: string): Promise<Uint8Array>;
  /** atomic (temp + rename); keepBackup leaves the previous version as <file>.bak */
  writeText(path: string, contents: string, keepBackup?: boolean): Promise<void>;
  writeBytes(path: string, data: Uint8Array): Promise<void>;
  /** data must be a PNG */
  savePng(path: string, data: Uint8Array): Promise<void>;
  pathExists(path: string): Promise<boolean>;

  // ---- annotations the host keeps (web: browser storage; the desktop's are files the user has: [], 0, null)
  /** every slide's current annotation file (not the .bak copies), sorted by name */
  storedAnnotations(): Promise<StoredAnnotation[]>;
  /** delete every annotation file the host keeps, .bak copies included; resolves to how many slides had one */
  removeStoredAnnotations(): Promise<number>;
  /** when the app was last used (ms since 1970), null when never recorded */
  lastVisit(): Promise<number | null>;
  recordVisit(at: number): Promise<void>;
  /** false: the host can't keep them (a browser that refuses storage), so they are gone when the app closes */
  annotationsLast(): Promise<boolean>;

  // ---- dialogs and the shell
  /** folder picker; null when cancelled or unavailable */
  pickFolder(title: string): Promise<string | null>;
  /** single-file picker; null when cancelled. Rejects when there is no picker. */
  pickFile(opts: { title: string; filters?: FileFilter[] }): Promise<string | null>;
  /** iPad: the app's own folder, where picked slides are kept (Recently Opened); absent elsewhere */
  appFolder?: () => Promise<string>;
  /** iPad / iPhone: put the web view back at the top left after the keyboard moved it; absent elsewhere */
  resetPageScroll?: () => Promise<void>;
  /** iPad / iPhone: the path of the bundled sample slide (copied into the app's folder); absent elsewhere */
  sampleSlide?: () => Promise<string>;
  /** save dialog; null when cancelled or unavailable */
  pickSavePath(defaultPath: string, filters: FileFilter[]): Promise<string | null>;
  /** open a web link in the user's browser */
  openExternal(url: string): Promise<void>;
  /** show a file or folder in Finder / Explorer; quietly does nothing when it can't */
  revealFile(path: string): Promise<void>;

  // ---- windows
  /** opens/focuses the Preferences window; rejects when there is none */
  openPreferencesWindow(): Promise<void>;
  /** opens a help article ("article" or "article/section") in the Help window; rejects when there is none */
  openHelpWindow(ref: string): Promise<void>;
  /** full screen for the current window; rejects when unavailable */
  setFullscreen(on: boolean): Promise<void>;
  /** close the current window (Preferences window's Done) */
  closeWindow(): Promise<void>;

  // ---- events (from the host: "menu", "scan-progress")
  /** resolves to an unlisten function; a no-op one when the host has no events */
  listen<T>(event: string, cb: (payload: T) => void): Promise<() => void>;
  /** send an event to every window; rejects when unavailable */
  emit(event: string, payload?: unknown): Promise<void>;

  // ---- the app itself
  /** the running app's version; rejects when unknown (callers fall back to package.json) */
  appVersion(): Promise<string>;
  /** a newer version, or null when up to date */
  checkForUpdate(): Promise<AppUpdate | null>;
  relaunch(): Promise<void>;
}
