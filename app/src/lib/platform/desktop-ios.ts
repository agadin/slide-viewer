/**
 * The Tauri calls only the iPad build needs (imported by ios.ts alone, so the desktop bundle never has them;
 * the name keeps them with the other Tauri calls, which live in desktop*.ts).
 */
import { platform as desktop } from "./desktop";

/**
 * Save `data` as `name` the iOS way. The dialog plugin's save() on iOS can't hand back a place to write: it
 * exports an existing file at <Documents>/<name> (creating an empty one if there's none) through the system's
 * "save to" sheet. So write the real file there first, then open the sheet with it: a copy stays in the app's
 * folder (Files ▸ On My iPad ▸ Slide Viewer) and the user can put another wherever they like.
 * Resolves to where the app's copy is; rejects with an AbortError when the sheet was dismissed.
 */
export async function exportToFiles(name: string, data: Uint8Array): Promise<string> {
  const { documentDir, join } = await import("@tauri-apps/api/path");
  const path = await join(await documentDir(), name);
  await desktop.writeBytes(path, data);
  const { save } = await import("@tauri-apps/plugin-dialog");
  const done = await save({ defaultPath: name }).catch(() => null);
  if (!done) throw new DOMException("The save sheet was dismissed", "AbortError");
  return path;
}

/** Move a slide the Files picker copied into the app's temporary Inbox into the app's own folder (Rust: keep_picked_slide). */
export async function keepPicked(path: string): Promise<string> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("keep_picked_slide", { path });
}

/** The bundled sample slide, copied into the app's folder the first time (Rust: sample_slide). */
export async function sampleSlide(): Promise<string> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string>("sample_slide");
}

/** The app's own folder (Documents): Files ▸ On My iPad ▸ Slide Viewer. */
export async function appFolder(): Promise<string> {
  const { documentDir } = await import("@tauri-apps/api/path");
  return documentDir();
}

/** Put the web view back at the top left after the keyboard moved it (Rust: reset_page_scroll). */
export async function resetPageScroll(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("reset_page_scroll");
}
