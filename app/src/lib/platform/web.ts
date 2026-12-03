/**
 * The web platform (Cloudflare Pages, static tiles; issue #4). A STUB for now: it implements the whole
 * interface so the web build type-checks and runs, but every slide and file call rejects and every
 * capability is off. The real implementation replaces the bodies here; nothing outside this file changes.
 * Must not import any desktop host package (vite.config.ts fails the web build if it does).
 */
import type { Platform } from "./types";

const missing = (what: string) => Promise.reject(new Error(`${what} is not available in the web version yet`));

export const platform: Platform = {
  target: "web",
  can: {
    openFolder: false,
    openFile: false,
    saveToDisk: false,
    revealFile: false,
    nativeMenu: false,
    preferencesWindow: false,
    helpWindow: false,
    updater: false,
  },

  // ---- slides (TODO web: slide list + DZI-style tiles from static files)
  openSlide: () => missing("Opening a slide"),
  closeSlide: async () => true,
  slideInfo: async () => null,
  slideZPlanes: async () => [],
  supportedExtensions: async () => [],
  slideAssociated: () => missing("Slide labels"),
  slideRegion: () => missing("Reading a slide region"),
  slideOverview: () => missing("The slide overview"),
  tileUrl: (id, level, x, y, z = 0) => (z ? `tiles/${id}/${z}/${level}/${x}_${y}.jpg` : `tiles/${id}/${level}/${x}_${y}.jpg`),

  // ---- folder browser
  scanFolder: () => missing("Scanning a folder"),
  slideThumbnail: () => missing("Slide thumbnails"),

  // ---- files
  annotationPaths: () => missing("Annotation files"),
  listFiles: async () => [],
  readText: () => missing("Reading files"),
  readBytes: () => missing("Reading files"),
  writeText: () => missing("Saving files"),
  writeBytes: () => missing("Saving files"),
  savePng: () => missing("Saving files"),
  pathExists: async () => false,

  // ---- dialogs and the shell
  pickFolder: async () => null,
  pickFile: () => missing("Opening a file"),
  pickSavePath: async () => null,
  openExternal: async (url) => void window.open(url, "_blank", "noopener"),
  revealFile: async () => {},

  // ---- windows
  openPreferencesWindow: () => missing("A separate Preferences window"),
  openHelpWindow: () => missing("A separate Help window"),
  setFullscreen: () => missing("Full screen"),
  closeWindow: async () => window.close(),

  // ---- events
  listen: async () => () => {},
  emit: () => missing("Events"),

  // ---- the app itself
  appVersion: () => missing("The app version"),
  checkForUpdate: async () => null,
  relaunch: () => missing("Restarting"),
};
