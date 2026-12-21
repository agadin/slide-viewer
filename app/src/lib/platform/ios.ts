/**
 * The iPad app (Tauri 2 for iOS): the same Rust commands as the desktop, so it reuses `desktop.ts` and only
 * changes what iOS can't do. `index.ts` picks it when VITE_TARGET=ios (vite.config.ts, `npm run dev:ios`,
 * which `tauri ios dev` runs through tauri.ios.conf.json). No Tauri imports here: they stay in desktop*.ts (desktop-ios.ts for the iPad-only ones).
 *
 * For now (see docs/help and the PR that added this):
 * - one slide at a time from the Files picker. The picker hands over a copy in the app's temporary folder,
 *   so the slide's annotations are saved in the app's own folder (annotation_paths on iOS), not next to it;
 * - no folder browsing (that needs security-scoped bookmarks to list a folder and write .ndpa files there);
 * - no menu bar, separate windows, Finder or updater (updates come through the App Store / TestFlight);
 * - saving (Export .ndpa, snapshots) writes into the app's own folder and then offers the system's
 *   "save to" sheet: pickSavePath hands out a marked path and the writes below finish the job.
 */
import { platform as desktop } from "./desktop";
import { appFolder, exportToFiles, keepPicked, resetPageScroll, sampleSlide } from "./desktop-ios";
import { hasTauri } from "./env";
import type { Platform } from "./types";

/** pickSavePath's answer on iOS: not a real path yet, just the name to save under (see exportToFiles).
 *  It ends in "/" so basename() of the answer is the plain file name (it is shown in "Exported …"). */
const EXPORT = "ios-export:/";
const exportName = (path: string) => path.slice(EXPORT.length).split(/[\\/]/).pop() || "file";

/** The picker gives a file URL on iOS ("file:///private/var/…/VMS104.ndpi"); the commands take a path. */
export function pickedPath(p: string): string {
  if (!p.startsWith("file://")) return p;
  return decodeURIComponent(p.slice("file://".length).replace(/^localhost(?=\/)/, ""));
}

export const platform: Platform = {
  ...desktop,
  target: "ios",
  can: {
    ...desktop.can,
    openFolder: false,
    openFile: hasTauri,
    saveToDisk: hasTauri,
    revealFile: false,
    nativeMenu: false,
    preferencesWindow: false,
    helpWindow: false,
    updater: false,
  },
  // no type filters: the dialog plugin shows the Photos picker when the filters hold image types (.jpg, .tif)
  // and no type with a MIME type of another kind, which .ndpi and .svs don't have; without filters it shows
  // Files with every file, and opening a file the app can't read says so
  pickFile: async ({ title }) => {
    const p = await desktop.pickFile({ title });
    if (!p) return null;
    // the picker's copy sits in a temporary Inbox: keep it in the app's folder so Recently Opened can open it again
    return keepPicked(pickedPath(p)).catch(() => pickedPath(p));
  },
  appFolder,
  resetPageScroll,
  sampleSlide,
  pickFolder: async () => null,
  pickSavePath: async (defaultPath) => EXPORT + (defaultPath.split(/[\\/]/).pop() || "file"),
  writeText: async (path, contents, keepBackup) => {
    if (!path.startsWith(EXPORT)) return desktop.writeText(path, contents, keepBackup);
    await exportToFiles(exportName(path), new TextEncoder().encode(contents));
  },
  writeBytes: async (path, data) => {
    if (!path.startsWith(EXPORT)) return desktop.writeBytes(path, data);
    await exportToFiles(exportName(path), data);
  },
  savePng: async (path, data) => {
    if (!path.startsWith(EXPORT)) return desktop.savePng(path, data);
    await exportToFiles(exportName(path), data);
  },
};
