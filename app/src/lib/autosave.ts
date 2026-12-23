/**
 * Annotation file lifecycle. Owner: annotations (CONTRACTS.md).
 *  - when a slide opens (slide.openNonce): find its .ndpa (`annotationPaths`): `<slide>.ndpa` next to the
 *    slide, or the app-data fallback copy when the slide's folder is read-only; parse it (lib/ndpa.ts) into
 *    annotations.items / doc / filePath;
 *  - autosave settings.annotations.autosaveMs after the last change (annotations.save === "dirty"), atomic
 *    with a .bak (writeText(path, xml, true)); a failed write next to the slide falls back to app data;
 *  - registers a flusher so slide switches, quit and updates never lose edits;
 *  - "Export .ndpa" (menu export_ndpa) writes a copy wherever the user picks (downloads it in the web build);
 *  - "Import .ndpa…" (web build, platform.can.importNdpa) replaces the slide's annotations and
 *    description with an uploaded file's.
 *  - when there are two different files (next to the slide and in app data), the student chooses (lib/copies.ts);
 *    the other one is set aside in app data, and an app-data copy that wasn't loaded is never written over.
 * A file that can't be parsed is never overwritten: the panel says so, and Export still works.
 */
import { useEffect } from "react";
import * as backend from "./backend";
import { useStore } from "./store";
import { useSettings } from "./settings";
import { useMenuEvent } from "./menu";
import { emptyNdpa, loadNdpa, serializeNdpa, type NdpaDocument } from "./ndpa";
import { useAnnUi } from "./annotations";
import { downloadBytes } from "./download";
import { answerCopies, askWhichCopy } from "./copies";
import type { Annotation, AnnotationPaths } from "./types";

/** largest .ndpa we read (real ones are a few KB; freehand outlines can be bigger) */
const MAX_NDPA_BYTES = 32 * 1024 * 1024;

const READ_ONLY_NOTICE = "The slide's folder is read-only, so annotations are saved in the app's data folder. Use Export .ndpa to put a copy elsewhere.";
/** iPad: every slide is a copy the picker made, so this is the normal case there: say it briefly, no toast */
const IPAD_NOTICE = "Saved inside the app. Export .ndpa to share.";

const UNREADABLE_NOTICE = "The annotation file next to the slide can't be read, so it's left alone. Annotations are saved in the app's data folder.";

/** which file to read and which to write, given what exists (pure; tested); two different files: see loadAnnotationFile */
export function choosePaths(p: AnnotationPaths): { read: string | null; write: string; fallback: boolean } {
  if (!p.primaryWritable) return { read: p.fallbackExists ? p.fallback : p.primaryExists ? p.primary : null, write: p.fallback, fallback: true };
  return { read: p.primaryExists ? p.primary : p.fallbackExists ? p.fallback : null, write: p.primary, fallback: false };
}

/** state of the open slide's file (module-level: one slide is open at a time) */
let ctx: {
  slidePath: string;
  fallback: string | null;
  usingFallback: boolean;
  blocked: boolean;
  /** app data holds a copy that isn't what's on screen: set it aside before writing there */
  strayCopy: boolean;
  /** what's on screen came from the app-data copy: once it's saved next to the slide, that copy has done its job */
  retireCopy: boolean;
} | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let saving: Promise<void> | null = null;
/** counts loads: only the newest one may fill the store (A → B → A starts two loads of A) */
let loads = 0;

const docOf = () => (useStore.getState().annotations.doc as NdpaDocument | null) ?? emptyNdpa();

type Loaded = ReturnType<typeof loadNdpa>;
/** read and parse a file; the error instead when that fails */
async function readNdpa(path: string): Promise<{ text: string; file: Loaded } | { error: unknown }> {
  try {
    const text = await backend.readText(path, MAX_NDPA_BYTES);
    return { text, file: loadNdpa(text) };
  } catch (error) {
    return { error };
  }
}

/** read the open slide's .ndpa into the store (exported for tests; the hook calls it on every open) */
export async function loadAnnotationFile(slidePath: string) {
  ctx = null;
  answerCopies(null); // a question about the slide shown before
  const load = ++loads;
  // another slide was opened meanwhile (or this one again): this load's result is no longer wanted
  const stale = () => load !== loads || useStore.getState().slide.path !== slidePath;
  useAnnUi.setState({ hidden: [], notice: null, loadError: null, jump: null, revealed: [], showLinkOnly: false });
  let paths: AnnotationPaths;
  try {
    paths = await backend.annotationPaths(slidePath);
  } catch (e) {
    if (stale()) return;
    const saveError = `Can't find where to save annotations: ${e}`;
    useStore.getState().setAnnotations({ saveError });
    useAnnUi.setState({ loadError: `${saveError}. New annotations can be saved with Export .ndpa.` }); // the panel shows this one
    return;
  }
  let { read, write, fallback } = choosePaths(paths);
  let doc: NdpaDocument = emptyNdpa();
  let items: Annotation[] = [];
  let blocked = false;
  let result = read ? await readNdpa(read) : null;
  if (stale()) return;
  let strayCopy = paths.fallbackExists && read !== paths.fallback;
  let notice = READ_ONLY_NOTICE;
  let unsaved = false; // the app's copy was chosen: write it next to the slide
  if (result && strayCopy && paths.primaryWritable) {
    const app = await readNdpa(paths.fallback);
    if (stale()) return;
    const useApp = () => {
      result = app;
      read = paths.fallback;
      strayCopy = false;
    };
    const stayInAppData = (why: string) => {
      write = paths.fallback;
      fallback = true;
      notice = why;
    };
    if ("error" in app) {
      // only the file next to the slide can be used; strayCopy keeps the other one from being written over
    } else if ("error" in result) {
      useApp();
      stayInAppData(UNREADABLE_NOTICE);
    } else {
      const info = (f: Loaded, modifiedMs?: number | null) => ({ count: f.items.length, hasDescription: !!f.doc.description.trim(), modifiedMs: modifiedMs ?? null });
      const choice =
        app.text === result.text
          ? "slide"
          : await askWhichCopy({ slidePath, slide: info(result.file, paths.primaryModifiedMs), app: info(app.file, paths.fallbackModifiedMs) });
      if (stale() || !choice) return;
      const kept = await backend.setAsideAnnotations(slidePath, choice === "app" ? "slide" : "app").then(() => true, () => false);
      if (stale()) return;
      if (choice === "app") {
        useApp();
        // the file next to the slide is only replaced once a copy of it is safe
        if (kept) unsaved = true;
        else stayInAppData("Couldn't keep a copy of the annotation file next to the slide, so it's left alone. Annotations are saved in the app's data folder.");
      } else if (kept) strayCopy = false;
    }
  }
  if (result && "error" in result) {
    const e = result.error;
    blocked = true;
    useAnnUi.setState({ loadError: `Couldn't read ${backend.basename(read!)} (${e instanceof Error ? e.message : e}). It won't be overwritten; new annotations can be saved with Export .ndpa.` });
  } else if (result) {
    doc = result.file.doc;
    items = result.file.items;
  }
  ctx = { slidePath, fallback: paths.fallback, usingFallback: fallback, blocked, strayCopy, retireCopy: read === paths.fallback && write !== paths.fallback };
  if (fallback && backend.platform.target === "ios") useAnnUi.setState({ notice: IPAD_NOTICE });
  else if (fallback) {
    useAnnUi.setState({ notice });
    useStore.getState().setUi({ toast: { text: notice === READ_ONLY_NOTICE ? "Read-only folder: annotations are saved in the app's data folder." : notice, kind: "info" } });
  }
  const a = useStore.getState().annotations;
  // anything drawn while the file was loading is kept (appended)
  // a description typed while the file was loading wins over the file's
  const description = a.description || doc.description;
  const dirty = unsaved || a.items.length > 0 || description !== doc.description;
  useStore.getState().setAnnotations({ items: [...items, ...a.items], doc, description, filePath: write, undo: [], redo: [], save: dirty ? "dirty" : "idle", saveError: null });
  // a slide that comes with a description opens on it; the Description tab only exists when there is one
  const ui = useStore.getState().ui;
  if (description.trim()) useStore.getState().setUi({ panelOpen: true, panelTab: "description" });
  else if (ui.panelTab === "description") useStore.getState().setUi({ panelTab: "annotations" });
}

/** write the current annotations now (no-op when nothing changed) */
export async function saveNow(): Promise<void> {
  // "while": when two callers wait for the same save, the first to go on starts the next one
  while (saving) await saving.catch(() => {});
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  const st = useStore.getState();
  const a = st.annotations;
  // "error": the last write failed, so the edits are still unsaved: try again (e.g. when the slide is switched)
  if (!ctx || ctx.blocked || ctx.slidePath !== st.slide.path || !a.filePath || (a.save !== "dirty" && a.save !== "error")) return;
  const items = a.items;
  const description = a.description;
  const xml = serializeNdpa(docOf(), items, description);
  const c = ctx;
  st.setAnnotations({ save: "saving" });
  saving = (async () => {
    let path = a.filePath!;
    try {
      await backend.writeText(path, xml, true);
      if (c.retireCopy) {
        // if this fails, the copy stays and the student is asked next time
        c.retireCopy = false;
        await backend.setAsideAnnotations(c.slidePath, "app").catch(() => {});
      }
    } catch (e) {
      // e.g. the file itself is read-only: keep the work in app data and say so
      if (!c.usingFallback && c.fallback) {
        path = c.fallback;
        if (c.strayCopy) {
          await backend.setAsideAnnotations(c.slidePath, "app");
          c.strayCopy = false;
        }
        await backend.writeText(path, xml, true);
        c.usingFallback = true;
        if (useStore.getState().slide.path === c.slidePath) {
          useAnnUi.setState({ notice: `Couldn't save next to the slide (${e}). Annotations are saved in the app's data folder instead.` });
          useStore.getState().setAnnotations({ filePath: path });
        }
      } else throw e;
    }
  })();
  try {
    await saving;
    const now = useStore.getState().annotations;
    if (useStore.getState().slide.path === c.slidePath && now.save === "saving")
      useStore.getState().setAnnotations({ save: now.items === items && now.description === description ? "saved" : "dirty", saveError: null });
  } catch (e) {
    if (useStore.getState().slide.path === c.slidePath) useStore.getState().setAnnotations({ save: "error", saveError: String(e) });
  } finally {
    saving = null;
  }
}

/** "Export .ndpa": write the current annotations to a file the user picks (a download where the host has no files) */
export async function exportNdpa(): Promise<void> {
  const st = useStore.getState();
  if (!st.slide.path) return;
  const name = `${backend.basename(st.slide.path)}.ndpa`;
  if (!backend.platform.can.saveToDisk) {
    downloadBytes(name, new TextEncoder().encode(serializeNdpa(docOf(), st.annotations.items, st.annotations.description)), "application/xml");
    st.setUi({ toast: { text: `Downloaded ${name}`, kind: "info" } });
    return;
  }
  const picked = await backend.pickSavePath(name, [{ name: "NDP.view annotations", extensions: ["ndpa"] }]);
  if (!picked) return;
  const path = backend.withExt(picked, "ndpa");
  try {
    await backend.writeText(path, serializeNdpa(docOf(), st.annotations.items, st.annotations.description), false);
    st.setUi({ toast: { text: `Exported ${backend.basename(path)}`, kind: "info" } });
  } catch (e) {
    if ((e as { name?: string } | null)?.name === "AbortError") return; // iPad: the save sheet was dismissed
    st.setUi({ toast: { text: `Export failed: ${e}`, kind: "error" } });
  }
}

/**
 * "Import .ndpa…" (platform.can.importNdpa: annotations live in the browser): replace the open slide's
 * annotations and description with the file's. The file's XML becomes the document, so everything in it is kept when
 * saving; the undo history is cleared (its items belong to the old document). Asks first when annotations or
 * a different description would be lost. Returns false when cancelled or the file can't be read.
 */
export async function importNdpaText(text: string, name: string): Promise<boolean> {
  const st = useStore.getState();
  if (!st.slide.info) return false;
  let r: ReturnType<typeof loadNdpa>;
  try {
    if (new TextEncoder().encode(text).length > MAX_NDPA_BYTES) throw new Error("the file is too large");
    r = loadNdpa(text);
  } catch (e) {
    st.setUi({ toast: { text: `Couldn't import ${name}: ${e instanceof Error ? e.message : e}`, kind: "error" } });
    return false;
  }
  const n = st.annotations.items.length;
  const old = st.annotations.description;
  /** "2 annotations", "2 annotations and the description", "description" */
  const what = (k: number, description: string) => {
    const count = `${k} annotation${k === 1 ? "" : "s"}`;
    if (!description.trim()) return count;
    return k ? `${count} and the description` : "description";
  };
  const losesText = !!old.trim() && old !== r.doc.description;
  const incoming = what(r.items.length, r.doc.description);
  if ((n || losesText) && typeof confirm === "function" && !confirm(`Replace the ${what(n, losesText ? old : "")} on this slide with the ${incoming} in ${name}?`)) return false;
  useAnnUi.setState({ hidden: [], jump: null });
  // the slide's own unreadable file may now be replaced (without a ctx there's nowhere to save: keep saying so)
  if (ctx && ctx.slidePath === st.slide.path) {
    ctx.blocked = false;
    useAnnUi.setState({ loadError: null });
  }
  st.setAnnotations({ items: r.items, doc: r.doc, description: r.doc.description, selection: [], undo: [], redo: [], save: "dirty", saveError: null });
  st.setUi({ toast: { text: `Imported ${incoming === "description" ? "the description" : incoming} from ${name}`, kind: "info" } });
  return true;
}

/** read an uploaded file and import it (see importNdpaText) */
export const importNdpaFile = async (file: File) => importNdpaText(await file.text(), file.name);

/** mounted once by App.tsx */
export function useAnnotationFile(): void {
  const openNonce = useStore((s) => s.slide.openNonce);
  const path = useStore((s) => s.slide.path);
  const infoPath = useStore((s) => s.slide.info?.path ?? null);
  const save = useStore((s) => s.annotations.save);
  const items = useStore((s) => s.annotations.items);
  const description = useStore((s) => s.annotations.description);
  const delay = useSettings((s) => s.s.annotations.autosaveMs);

  useMenuEvent("export_ndpa", () => void exportNdpa());

  useEffect(() => {
    useStore.getState().registerFlush("annotations", saveNow);
    return () => useStore.getState().registerFlush("annotations", null);
  }, []);

  // a slide opened: read its annotations
  useEffect(() => {
    if (!infoPath) {
      ctx = null;
      return;
    }
    void loadAnnotationFile(infoPath);
  }, [openNonce, infoPath]);

  // the slide was closed / switched: forget the file
  useEffect(() => {
    if (!path) ctx = null;
  }, [path]);

  // debounced autosave
  useEffect(() => {
    if (save !== "dirty") return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void saveNow(), Math.max(200, delay || 1000));
    return () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
  }, [save, items, description, delay]);
}
