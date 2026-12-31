/**
 * Annotations the host keeps for the student (the web build: in the browser, platform.can.*):
 *
 *  - "Download All Annotations" (`can.downloadAllAnnotations`): one .zip with every slide's .ndpa;
 *  - expiry (`can.annotationExpiry`): the browser holds anonymous progress only while it is used. Each start,
 *    autosave and return to the tab records the time of the visit; at start, when the last visit was more
 *    than RETENTION_DAYS ago and annotations are stored, the expiry dialog (components/ExpiryDialog.tsx)
 *    offers "Download all first" or "Remove", and the annotations are removed either way;
 *  - no storage at all (`annotationsLast` is false: a private window, or a browser set to refuse it): the
 *    annotations are gone when the page closes, so the student is told at once, in the Annotations tab for as
 *    long as it stays so, and by the browser's own question when they leave with work they would lose.
 *
 * The decisions (`isExpired`, `startCheck`, `expireNow`, `archiveFiles`) take the platform and the clock as
 * arguments, so tests run them with a fake store and a fake clock. On the desktop both capabilities are off
 * and none of this runs: annotations are files next to the slides.
 */
import { useEffect } from "react";
import { create } from "zustand";
import { platform as hostPlatform } from "./backend";
import type { Platform } from "./platform";
import type { StoredAnnotation } from "./platform/types";
import { downloadBytes } from "./download";
import { zipStore, type ZipFile } from "./zip";
import { useStore } from "./store";
import { loadAnnotationFile } from "./autosave";
import { rescan } from "./browser";

/** annotations kept in the browser are removed after this many days without a visit */
export const RETENTION_DAYS = 7;
export const DAY_MS = 24 * 60 * 60 * 1000;
export const RETENTION_MS = RETENTION_DAYS * DAY_MS;
/** autosaves record a visit at most this often */
const VISIT_EVERY_MS = 60 * 1000;

/** what the retention code needs from its surroundings (the real ones by default; fakes in tests) */
export interface RetentionDeps {
  platform: Pick<Platform, "can" | "storedAnnotations" | "removeStoredAnnotations" | "lastVisit" | "recordVisit">;
  now: () => number;
  download: (name: string, data: Uint8Array, type: string) => void;
}
const realDeps = (): RetentionDeps => ({ platform: hostPlatform, now: () => Date.now(), download: downloadBytes });

/** more than RETENTION_DAYS since the last visit (pure). Never expired when no visit was recorded. */
export const isExpired = (lastVisit: number | null, now: number): boolean => lastVisit !== null && now - lastVisit > RETENTION_MS;

/** the .zip's entries: one per file, names made unique ("a.ndpa", "a (2).ndpa") (pure) */
export function archiveFiles(files: StoredAnnotation[]): ZipFile[] {
  const used = new Set<string>();
  return files.map((f) => {
    const safe = f.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_") || "annotations.ndpa";
    let name = safe;
    for (let i = 2; used.has(name.toLowerCase()); i++) name = safe.replace(/(\.ndpa)?$/i, (ext) => ` (${i})${ext}`);
    used.add(name.toLowerCase());
    return { name, data: f.text };
  });
}

/** "slide-viewer-annotations-2026-12-03.zip" (local date) */
export function archiveName(now: number): string {
  const d = new Date(now);
  const p = (n: number) => String(n).padStart(2, "0");
  return `slide-viewer-annotations-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.zip`;
}

/** zip every stored annotation file and hand it to the user; resolves to how many files (0: nothing downloaded) */
export async function downloadArchive(d: RetentionDeps = realDeps()): Promise<number> {
  const files = await d.platform.storedAnnotations();
  if (!files.length) return 0;
  d.download(archiveName(d.now()), zipStore(archiveFiles(files), new Date(d.now())), "application/zip");
  return files.length;
}

/** what the expiry dialog says: the stored files' count and the last visit */
export interface Expiry {
  lastVisit: number;
  count: number;
}

/**
 * At start: the expiry to ask about, or null after recording this visit. The visit is recorded only once
 * the expired annotations are gone (`expireNow`), so closing the page keeps asking.
 */
export async function startCheck(d: RetentionDeps = realDeps()): Promise<Expiry | null> {
  if (!d.platform.can.annotationExpiry) return null;
  const last = await d.platform.lastVisit();
  if (last !== null && isExpired(last, d.now())) {
    const count = (await d.platform.storedAnnotations()).length;
    if (count) return { lastVisit: last, count };
  }
  await d.platform.recordVisit(d.now());
  return null;
}

/** the expiry dialog's answer: download the .zip first (or not), then remove everything and record the visit */
export async function expireNow(downloadFirst: boolean, d: RetentionDeps = realDeps()): Promise<number> {
  if (downloadFirst) await downloadArchive(d);
  const n = await d.platform.removeStoredAnnotations();
  await d.platform.recordVisit(d.now());
  return n;
}

// ---------------------------------------------------------------- the app's side

/** the expiry waiting for the student's answer (ExpiryDialog shows it) */
export const useExpiry = create<{ pending: Expiry | null; busy: boolean; /** why nothing was removed */ problem: string | null }>(() => ({
  pending: null,
  busy: false,
  problem: null,
}));

let lastRecorded = 0;
/** record a visit now (throttled; not while an expiry waits for an answer) */
export function noteVisit(d: RetentionDeps = realDeps()) {
  if (!d.platform.can.annotationExpiry || useExpiry.getState().pending) return;
  const now = d.now();
  if (now - lastRecorded < VISIT_EVERY_MS) return;
  lastRecorded = now;
  void d.platform.recordVisit(now).catch(() => {});
}

const plural = (n: number) => `${n} slide${n === 1 ? "" : "s"}`;

/** why the open slide's latest edit is not on disk (null when it is saved) */
function unsavedEditReason(save: string, saveError: string | null): string | null {
  if (save !== "error" && save !== "dirty") return null;
  return `latest change to the open slide couldn't be saved${saveError ? ` (${saveError})` : ""}`;
}

/** "Download All Annotations" (Browser menu and footer) */
export async function downloadAllAnnotations(): Promise<void> {
  const st = useStore.getState();
  try {
    await st.flushAll(); // the open slide's latest edits
    const { save, saveError } = useStore.getState().annotations;
    const n = await downloadArchive();
    const unsaved = unsavedEditReason(save, saveError);
    if (unsaved) {
      // the .zip is made of what the browser holds: still download the stored
      // files, but tell the student the open slide's latest edit is missing
      // and can still be saved with "Download .ndpa" in the Annotations tab
      const lead = n ? `Downloaded the annotations of ${plural(n)} (.zip), but your ${unsaved}, so it isn't in the download.` : `No annotations are saved in this browser yet, and your ${unsaved}, so it isn't in the download.`;
      st.setUi({ toast: { text: `${lead} Use Download .ndpa in the Annotations tab to download this slide's latest edit.`, kind: "error" } });
      return;
    }
    st.setUi({ toast: { text: n ? `Downloaded the annotations of ${plural(n)} (.zip)` : "No annotations are saved in this browser yet.", kind: "info" } });
  } catch (e) {
    st.setUi({ toast: { text: `Couldn't download the annotations: ${e instanceof Error ? e.message : e}`, kind: "error" } });
  }
}

/** the expiry dialog's buttons */
export async function answerExpiry(downloadFirst: boolean): Promise<void> {
  if (useExpiry.getState().busy) return;
  useExpiry.setState({ busy: true, problem: null });
  const st = useStore.getState();
  let removed = 0;
  try {
    // the open slide's latest edits belong in the .zip, and a save still under way must not land after the removal
    await st.flushAll();
    const { save, saveError } = useStore.getState().annotations;
    const unsaved = unsavedEditReason(save, saveError);
    if (downloadFirst && unsaved) {
      // the .zip is made of what the browser holds, so it lacks the latest edit: don't remove anything yet
      await downloadArchive();
      useExpiry.setState({
        busy: false,
        problem: `Your ${unsaved}, so it isn't in the download. Nothing has been removed. Try again, or choose Remove to go on without it.`,
      });
      return;
    }
    removed = await expireNow(downloadFirst);
  } catch (e) {
    st.setUi({ toast: { text: `Couldn't remove the old annotations: ${e instanceof Error ? e.message : e}`, kind: "error" } });
    useExpiry.setState({ busy: false });
    return;
  }
  useExpiry.setState({ pending: null, busy: false });
  lastRecorded = Date.now();
  // the open slide showed the removed annotations: start it afresh, and drop the library's badges
  const path = useStore.getState().slide.path;
  if (path) {
    useStore.getState().setAnnotations({ items: [], selection: [], undo: [], redo: [], doc: null, description: "", save: "idle", saveError: null, editingId: null });
    await loadAnnotationFile(path);
  }
  void rescan();
  st.setUi({ toast: { text: `Removed the annotations of ${plural(removed)}${downloadFirst ? " after downloading them" : ""}.`, kind: "info" } });
}

/** the browser refuses to store anything: annotations last only until the page closes */
export const useTemporary = create<{ temporary: boolean }>(() => ({ temporary: false }));
export const TEMPORARY_TOAST = "This browser doesn't let Slide Viewer save. Download your annotations before you close or reload this page.";

/** tell the student, and have the browser ask before the page closes with annotations on any slide */
function warnTemporary(): () => void {
  useTemporary.setState({ temporary: true });
  useStore.getState().setUi({ toast: { text: TEMPORARY_TOAST, kind: "error" } });
  const work = new Set<string>();
  const note = () => {
    const { slide, annotations: a } = useStore.getState();
    if (!slide.path) return;
    if (a.items.length || a.description) work.add(slide.path);
    else if (a.save === "saved") work.delete(slide.path); // the last one was deleted (not: a slide that is still loading)
  };
  note();
  const unsub = useStore.subscribe((s, prev) => {
    if (s.annotations !== prev.annotations) note();
  });
  const leaving = (e: BeforeUnloadEvent) => {
    if (work.size) e.preventDefault();
  };
  window.addEventListener("beforeunload", leaving);
  return () => {
    unsub();
    window.removeEventListener("beforeunload", leaving);
    useTemporary.setState({ temporary: false });
  };
}

/** mounted once by App.tsx: the start check, and visits recorded while the app is in use */
export function useAnnotationRetention(): void {
  useEffect(() => {
    if (!hostPlatform.can.annotationExpiry) return;
    let alive = true;
    let stopWarning = () => {};
    hostPlatform
      .annotationsLast()
      .then((lasts) => {
        if (alive && !lasts) stopWarning = warnTemporary();
      })
      .catch((e) => console.warn(`Couldn't check whether the browser stores annotations: ${e}`));
    startCheck()
      .then((pending) => {
        if (!alive) return;
        if (pending) useExpiry.setState({ pending });
        else lastRecorded = Date.now();
      })
      .catch((e) => console.warn(`Couldn't check how old the saved annotations are: ${e}`));
    // each autosave is a visit
    const unsub = useStore.subscribe((s, prev) => {
      if (s.annotations.save === "saved" && prev.annotations.save !== "saved") noteVisit();
    });
    // coming back to the tab, and every half hour while it is open, is one too
    const visible = () => document.visibilityState === "visible" && noteVisit();
    document.addEventListener("visibilitychange", visible);
    const timer = setInterval(visible, 30 * 60 * 1000);
    return () => {
      alive = false;
      stopWarning();
      unsub();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, []);
}
