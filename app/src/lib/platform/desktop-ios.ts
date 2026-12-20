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
 * Returns where the app's copy is.
 */
export async function exportToFiles(name: string, data: Uint8Array): Promise<string> {
  const { documentDir, join } = await import("@tauri-apps/api/path");
  const path = await join(await documentDir(), name);
  await desktop.writeBytes(path, data);
  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    await save({ defaultPath: name });
  } catch {
    /* the sheet was dismissed or failed: the copy in the app's folder is still there */
  }
  return path;
}
