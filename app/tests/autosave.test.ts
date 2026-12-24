// Autosave, export and import (docs/test-gaps.md, section A): what ends up in the files, what is still
// unsaved, and that the student is told when something goes wrong. The host is an in-memory one behind
// window.__TAURI_INTERNALS__ whose reads and writes can be held, so that things can happen "meanwhile".
import { JSDOM } from "jsdom";
import { eq, ok, test } from "./harness";
import { answerCopies, newerCopy, useCopies, type CopyChoice } from "../src/lib/copies";
import { useStore } from "../src/lib/store";
import { platform } from "../src/lib/backend";
import { exportNdpa, importNdpaFile, importNdpaText, loadAnnotationFile, saveNow } from "../src/lib/autosave";
import { addAnnotation, makeAnnotation, setDescription, useAnnUi } from "../src/lib/annotations";
import { emptyNdpa, loadNdpa, serializeNdpa } from "../src/lib/ndpa";
import type { SlideInfo } from "../src/lib/types";

(globalThis as { XMLSerializer?: unknown }).XMLSerializer ??= new JSDOM("").window.XMLSerializer;

// ---------------------------------------------------------------- the fake host

export interface Host {
  files: Map<string, string>;
  /** folders that can't be written to */
  readOnly: Set<string>;
  /** files that can't be replaced although their folder is writable (e.g. open in another program) */
  locked: Set<string>;
  /** every path written, in order */
  writes: string[];
  /** awaited before the work is done; may throw */
  beforePaths: (slide: string) => unknown;
  beforeRead: (path: string) => unknown;
  beforeWrite: (path: string) => unknown;
  beforeSetAside: (which: string) => unknown;
  /** annotation files kept under a new name: which one, and its contents */
  setAside: [string, string][];
  /** what the save dialog answers, and how it was asked */
  picked: string | null;
  asked: { defaultPath?: string; filters?: { extensions: string[] }[] }[];
  /** what confirm() answers, and what it asked */
  agree: boolean;
  questions: string[];
  /** files downloaded through the browser */
  downloads: { name: string; text: () => Promise<string> }[];
}

const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/"));
export const primaryOf = (slide: string) => `${slide}.ndpa`;
export const appDataOf = (slide: string) => `/appdata/${slide.replace(/\//g, "_")}.ndpa`;

/** run `fn` with the fake host, then put back every global, platform value and store slice it changed */
export async function withHost(fn: (h: Host) => Promise<void>, opts: { web?: boolean } = {}) {
  const h: Host = {
    files: new Map(), readOnly: new Set(), locked: new Set(), writes: [],
    beforePaths: () => {}, beforeRead: () => {}, beforeWrite: () => {}, beforeSetAside: () => {}, setAside: [],
    picked: null, asked: [], agree: true, questions: [], downloads: [],
  };
  let nextId = 9000;
  const invoke = async (cmd: string, a: Record<string, unknown>) => {
    const path = a?.path as string;
    switch (cmd) {
      case "open_slide":
        return { id: ++nextId, path, width: 1000, height: 1000, mppX: 0.25, mppY: 0.25, xOffsetNm: 0, yOffsetNm: 0, zPlanes: [], timePoints: [], levels: [], associated: [], calibrated: true, tileSize: 256, maxLevel: 10, seriesIndex: (a.series as number) ?? 0, format: "fake", vendor: null } as Partial<SlideInfo>;
      case "annotation_paths": {
        const s = a.slidePath as string;
        await h.beforePaths(s);
        const primary = primaryOf(s), fallback = appDataOf(s);
        return { primary, primaryExists: h.files.has(primary), primaryWritable: !h.readOnly.has(dirOf(s)), fallback, fallbackExists: h.files.has(fallback) };
      }
      case "read_text": {
        await h.beforeRead(path);
        const t = h.files.get(path);
        if (t === undefined) throw new Error("not found");
        if (typeof a.maxBytes === "number" && t.length > a.maxBytes) throw new Error("larger than allowed");
        return t;
      }
      case "write_text": {
        await h.beforeWrite(path);
        if (h.readOnly.has(dirOf(path)) || h.locked.has(path)) throw new Error("permission denied");
        const old = h.files.get(path);
        if (a.keepBackup && old !== undefined) h.files.set(`${path}.bak`, old);
        h.files.set(path, a.contents as string);
        h.writes.push(path);
        return null;
      }
      case "set_aside_annotations": {
        await h.beforeSetAside(a.which as string);
        const s = a.slidePath as string, from = a.which === "app" ? appDataOf(s) : primaryOf(s);
        const text = h.files.get(from);
        if (text === undefined) throw new Error("not found");
        h.setAside.push([a.which as string, text]);
        if (a.which === "app") h.files.delete(from);
        return null;
      }
      case "plugin:dialog|save":
        h.asked.push(a.options as Host["asked"][number]);
        return h.picked;
      default:
        return null;
    }
  };

  const g = globalThis as Record<string, unknown>;
  const w = window as unknown as Record<string, unknown>;
  const url = URL as unknown as Record<string, unknown>;
  const undo: (() => void)[] = [];
  const swap = (o: Record<string, unknown>, k: string, v: unknown) => {
    const d = Object.getOwnPropertyDescriptor(o, k);
    Object.defineProperty(o, k, { value: v, configurable: true, writable: true, enumerable: true });
    undo.push(() => (d ? Object.defineProperty(o, k, d) : delete o[k]));
  };
  const store = useStore.getState();
  const annUi = useAnnUi.getState();

  swap(w, "__TAURI_INTERNALS__", { transformCallback: () => 0, invoke });
  swap(g, "confirm", (q: string) => (h.questions.push(q), h.agree));
  swap(platform.can as unknown as Record<string, unknown>, "saveToDisk", !opts.web);
  // a browser download: remember the blob behind the link that is clicked
  const blobs = new Map<string, Blob>();
  swap(url, "createObjectURL", (b: Blob) => (blobs.set(`blob:${blobs.size}`, b), `blob:${blobs.size - 1}`));
  swap(url, "revokeObjectURL", () => {});
  const doc = new JSDOM("").window.document;
  doc.addEventListener("click", (e) => {
    const a = e.target as HTMLAnchorElement;
    const b = blobs.get(a.href);
    e.preventDefault();
    if (b) h.downloads.push({ name: a.download, text: () => b.text() });
  });
  swap(g, "document", doc);
  store.registerFlush("annotations", saveNow);
  store.setUi({ toast: null, panelTab: "annotations", panelOpen: true });
  try {
    await fn(h);
  } finally {
    useStore.getState().registerFlush("annotations", null); // nothing is written while cleaning up
    await useStore.getState().closeSlide();
    useStore.setState({ slide: store.slide, annotations: store.annotations, view: store.view, filters: store.filters, ui: store.ui, flushers: store.flushers });
    useAnnUi.setState(annUi, true);
    for (const f of undo.reverse()) f();
  }
}

// ---------------------------------------------------------------- helpers

export const ann = () => useStore.getState().annotations;
const toast = () => useStore.getState().ui.toast;
export const shown = () => ann().items.map((a) => a.title);
const pinOf = (title: string) => makeAnnotation("pin", [{ x: 100, y: 200 }], { color: "#00ff00", items: ann().items, title, lens: 10, z: 0 });
export const pin = (title: string) => addAnnotation(makeAnnotation("pin", [{ x: 100, y: 200 }], { color: "#00ff00", items: ann().items, doc: ann().doc as never, title }));
/** an .ndpa with these pins and this description */
export const ndpa = (titles: string[], description = "") =>
  serializeNdpa(emptyNdpa(), titles.map((t, i) => ({ ...pinOf(t), id: `n${i}`, ndpaId: i + 1 })), description);
/** what a file holds: [titles, description] */
const inXml = (xml: string | undefined) => {
  if (xml === undefined) return null;
  const r = loadNdpa(xml);
  return [r.items.map((a) => a.title), r.doc.description];
};
export const inFile = (h: Host, path: string) => inXml(h.files.get(path));

/** choose a slide and read its annotations, as App + useAnnotationFile do */
async function open(path: string) {
  await useStore.getState().openSlide(path);
  await loadAnnotationFile(path);
}
/** something to wait for: `hit` resolves when `wait` is first called, which then blocks until `release` */
export function gate() {
  let release!: () => void, reached!: () => void;
  const until = new Promise<void>((r) => (release = r));
  const hit = new Promise<void>((r) => (reached = r));
  return { wait: () => (reached(), until), release, hit };
}

export const A = "/s/A.ndpi", B = "/s/B.ndpi";
const BROKEN = "<annotations><ndpviewstate></annotations>";

// ---------------------------------------------------------------- A1, A2, A10: import and web export

test("import: the imported file's description replaces the slide's, on screen and in the saved file", async () => {
  for (const [before, imported] of [["", "from the file"], ["old", "from the file"], ["old", ""]])
    await withHost(async (h) => {
      await open(A);
      setDescription(before);
      await saveNow();
      ok(await importNdpaText(ndpa(["1"], imported), "x.ndpa"), `imported ("${before}" → "${imported}")`);
      eq([shown(), ann().description], [["1"], imported], "the slide has the file's annotations and description");
      await saveNow();
      eq(inFile(h, primaryOf(A)), [["1"], imported], "and so has the saved file");
    });
});

test("web export: the download holds the annotations and the description as they are now", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), ndpa(["teacher"], "before"));
    await open(A);
    pin("mine");
    setDescription("typed ✓");
    await exportNdpa();
    eq(h.downloads.map((d) => d.name), ["A.ndpi.ndpa"], "one download, named after the slide");
    eq(inXml(await h.downloads[0].text()), [["teacher", "mine"], "typed ✓"], "with both pins and the new description");
    eq([h.asked.length, h.writes], [0, []], "no save dialog, nothing written by the export");
    eq(toast()?.kind, "info", "the student is told");
    await useStore.getState().closeSlide();
    await exportNdpa();
    eq(h.downloads.length, 1, "no slide open: nothing to export");
  }, { web: true });
});

test("import: the student is asked before annotations or a typed description are replaced", async () => {
  await withHost(async (h) => {
    await open(A);
    ok(await importNdpaText(ndpa(["1"], "one"), "x.ndpa"), "an empty slide");
    eq(h.questions.length, 0, "nothing to lose: no question");

    h.agree = false;
    const before = ann();
    ok(!(await importNdpaText(ndpa(["2"], "two"), "y.ndpa")), "declined");
    ok(ann() === before, "declined: nothing changed");
    eq(h.questions.length, 1, "it asked");

    // only a description
    useStore.getState().commit([]);
    setDescription("an hour of typing");
    ok(!(await importNdpaText(ndpa(["2"]), "y.ndpa")), "declined with only a description on the slide");
    eq([h.questions.length, ann().description], [2, "an hour of typing"], "it asked, and the text is still there");
    ok(await importNdpaText(ndpa(["2"], "an hour of typing"), "y.ndpa"), "the file has the same description");
    eq(h.questions.length, 2, "nothing would be lost: no question");
    useStore.getState().commit([]);
    setDescription("  \n");
    ok(await importNdpaText(ndpa(["2"]), "y.ndpa"), "a blank description");
    eq(h.questions.length, 2, "is nothing to lose either");

    h.agree = true;
    ok(await importNdpaText(ndpa(["3"], "three"), "z.ndpa"), "agreed");
    eq([h.questions.length, shown(), ann().description], [3, ["3"], "three"], "asked, then replaced");
  });
});

test("import: replaces cleanly (undo, selection, hidden) and says what happened", async () => {
  await withHost(async (h) => {
    await open(A);
    pin("old");
    pin("older");
    useStore.getState().undo();
    useStore.getState().select([ann().items[0].id]);
    useAnnUi.setState({ hidden: [ann().items[0].id], jump: { id: ann().items[0].id, nonce: 1 } });
    ok(await importNdpaFile(new File([ndpa(["1", "2"])], "x.ndpa")), "an uploaded file");
    eq([ann().undo, ann().redo, ann().selection], [[], [], []], "undo, redo and selection belonged to the old annotations");
    eq([useAnnUi.getState().hidden, useAnnUi.getState().jump], [[], null], "so did the hidden ones and the jump");
    ok(toast()?.kind === "info" && toast()!.text.includes("x.ndpa"), "the student is told");
    await saveNow();
    eq(inFile(h, primaryOf(A)), [["1", "2"], ""], "saved");
  });
});

test("import: a file that is too large, or no open slide, changes nothing", async () => {
  await withHost(async (h) => {
    await open(A);
    pin("keep");
    const before = ann();
    // valid XML; under the limit in characters, over it in bytes
    const big = `<annotations><!--${"é".repeat(16 * 1024 * 1024)}--></annotations>`;
    ok(!(await importNdpaText(big, "big.ndpa")), "too large: refused");
    ok(ann() === before && h.questions.length === 0, "nothing changed, nothing asked");
    ok(toast()?.kind === "error" && toast()!.text.includes("big.ndpa"), "the student is told");
    await useStore.getState().closeSlide();
    ok(!(await importNdpaText(ndpa(["1"]), "x.ndpa")), "no slide open: refused");
    eq(ann().items.length, 0, "and nothing imported");
  });
});

test("import: works on a slide whose own file can't be read, and saves again from then on", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), BROKEN);
    await open(A);
    ok(!(await importNdpaText(BROKEN, "bad.ndpa")), "a broken import is refused");
    pin("x");
    await saveNow();
    eq(h.files.get(primaryOf(A)), BROKEN, "and the slide's file is still protected");
    ok(await importNdpaText(ndpa(["1"]), "x.ndpa"), "a good one is taken");
    eq(useAnnUi.getState().loadError, null, "the warning goes away");
    await saveNow();
    eq([inFile(h, primaryOf(A)), ann().save], [[["1"], ""], "saved"], "the import is saved");
    eq(h.files.get(`${primaryOf(A)}.bak`), BROKEN, "the unreadable file is kept as the backup");
  });
});

// ---------------------------------------------------------------- A3: unreadable files

test("load: an .ndpa that can't be read is never overwritten, and the student is told", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), BROKEN);
    await open(A);
    ok(useAnnUi.getState().loadError?.includes("A.ndpi.ndpa"), "the panel names the file");
    eq(shown(), [], "no annotations");
    pin("mine");
    setDescription("mine too");
    await saveNow();
    await open(B);
    eq([h.files.get(primaryOf(A)), h.writes], [BROKEN, []], "nothing is written, now or when the slide is switched");
    eq(useAnnUi.getState().loadError, null, "the next slide starts without the warning");
    pin("on B");
    await saveNow();
    eq(inFile(h, primaryOf(B)), [["on B"], ""], "and saves as usual");

    // the same when the host can't read it (a disk error, or far too large)
    h.files.set(primaryOf(A), ndpa(["1"]));
    h.beforeRead = () => Promise.reject(new Error("I/O error"));
    await open(A);
    ok(!!useAnnUi.getState().loadError, "a read error is reported");
    pin("mine");
    await saveNow();
    eq(inFile(h, primaryOf(A)), [["1"], ""], "and the file is left alone");
    h.beforeRead = () => {};
    h.files.set(primaryOf(A), `<annotations>${" ".repeat(33 * 1024 * 1024)}</annotations>`);
    await open(A);
    ok(!!useAnnUi.getState().loadError, "a huge file isn't read");
  });
});

test("load: the student is told when there's no place to save", async () => {
  await withHost(async (h) => {
    h.beforePaths = () => Promise.reject(new Error("no home folder"));
    await open(A);
    ok(!!ann().saveError, "the error is kept for the status line");
    ok(!!useAnnUi.getState().loadError, "and the panel shows it");
    pin("mine");
    await saveNow();
    eq([h.writes, ann().save, shown()], [[], "dirty", ["mine"]], "the work stays, unsaved");
    await importNdpaText(ndpa(["1"]), "x.ndpa");
    ok(!!useAnnUi.getState().loadError, "an import can't be saved either, so the warning stays");
  });
});

// ---------------------------------------------------------------- A4, A6: backups and the app-data copy

test("autosave: every save keeps the version before it as .bak", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), ndpa(["1"]));
    await open(A);
    pin("2");
    await saveNow();
    eq([inFile(h, primaryOf(A)), inFile(h, `${primaryOf(A)}.bak`)], [[["1", "2"], ""], [["1"], ""]], "next to the slide");
    pin("3");
    await saveNow();
    eq(inFile(h, `${primaryOf(A)}.bak`), [["1", "2"], ""], "again on the next save");
    const n = h.writes.length;
    await saveNow();
    eq(h.writes.length, n, "nothing changed: nothing written (the backup isn't pushed out)");

    h.locked.add(primaryOf(A));
    h.files.set(appDataOf(A), ndpa(["earlier"]));
    pin("4");
    await saveNow();
    eq([inFile(h, appDataOf(A)), inFile(h, `${appDataOf(A)}.bak`)], [[["1", "2", "3", "4"], ""], [["earlier"], ""]], "the save that moves to app data");
    pin("5");
    await saveNow();
    eq(inFile(h, `${appDataOf(A)}.bak`), [["1", "2", "3", "4"], ""], "and later ones there");
  });
});

test("autosave: when saving next to the slide fails, the work goes to app data, the student is told, and it stays there", async () => {
  await withHost(async (h) => {
    h.locked.add(primaryOf(A));
    await open(A);
    eq(useAnnUi.getState().notice, null, "nothing to say yet");
    pin("1");
    await saveNow();
    eq([inFile(h, appDataOf(A)), h.files.has(primaryOf(A))], [[["1"], ""], false], "saved in app data");
    eq([ann().save, ann().saveError, ann().filePath], ["saved", null, appDataOf(A)], "shown as saved, at its real place");
    ok(!!useAnnUi.getState().notice, "the panel says so");
    h.locked.clear(); // writable again: one slide's work must not be split over two files
    pin("2");
    await saveNow();
    eq([inFile(h, appDataOf(A)), h.files.has(primaryOf(A))], [[["1", "2"], ""], false], "later saves go to the same file");
    // app data fails too: nowhere else to go
    h.locked.add(appDataOf(A));
    pin("3");
    let tries = 0;
    h.beforeWrite = () => void tries++;
    await saveNow();
    eq([ann().save, !!ann().saveError, tries], ["error", true, 1], "a failure there is reported, not retried on the spot");
    h.locked.clear();
    await saveNow();
    eq([ann().save, ann().saveError, inFile(h, appDataOf(A))], ["saved", null, [["1", "2", "3"], ""]], "and the next try saves it");
  });
});

test("load: a read-only folder is announced; a writable one isn't", async () => {
  await withHost(async (h) => {
    h.readOnly.add("/s");
    await open(A);
    ok(!!useAnnUi.getState().notice && toast()?.kind === "info", "panel and toast say where the annotations go");
    eq(ann().filePath, appDataOf(A), "app data");
    useStore.getState().setUi({ toast: null });
    await open("/w/A.ndpi");
    eq([useAnnUi.getState().notice, toast()], [null, null], "nothing to say for a writable folder");
    // the iPad always saves inside the app: the panel mentions it, no toast
    const target = platform.target;
    try {
      (platform as { target: string }).target = "ios";
      await open("/w/B.ndpi");
      eq([useAnnUi.getState().notice, toast()], [null, null], "iPad, writable: nothing");
      await open(A);
      eq([!!useAnnUi.getState().notice, toast()], [true, null], "iPad: a note in the panel, no toast");
    } finally {
      (platform as { target: string }).target = target;
    }
  });
});

// ---------------------------------------------------------------- A5: changes during a save

test("autosave: a change made while a save is running stays unsaved and is written next", async () => {
  const changes: [string, () => void, unknown][] = [
    ["a pin", () => pin("2"), [["1", "2"], ""]],
    ["the description", () => setDescription("typed"), [["1"], "typed"]],
    // patched without marking it dirty: the save must still notice
    ["items (patched)", () => useStore.getState().setAnnotations({ items: [...ann().items, pinOf("2")] }), [["1", "2"], ""]],
    ["description (patched)", () => useStore.getState().setAnnotations({ description: "typed" }), [["1"], "typed"]],
  ];
  for (const [what, change, want] of changes)
    await withHost(async (h) => {
      await open(A);
      pin("1");
      const g = gate();
      h.beforeWrite = g.wait;
      const first = saveNow();
      await g.hit;
      eq(ann().save, "saving", `${what}: a save is running`);
      change();
      g.release();
      await first;
      eq([inFile(h, primaryOf(A)), ann().save], [[["1"], ""], "dirty"], "the first save has the old state; the change is still unsaved");
      await saveNow();
      eq([inFile(h, primaryOf(A)), ann().save], [want, "saved"], "the next one writes it");
    });
});

test("autosave: annotations cleared while a save is running don't become unsaved work", async () => {
  await withHost(async (h) => {
    await open(A);
    pin("1");
    const g = gate();
    h.beforeWrite = g.wait;
    const running = saveNow();
    await g.hit;
    useStore.getState().setAnnotations({ items: [], doc: null, save: "idle" }); // as when expired ones are removed
    g.release();
    await running;
    eq(ann().save, "idle", "still nothing to save");
  });
});

test("autosave: everyone who asks for a save waits until the latest change is on disk", async () => {
  await withHost(async (h) => {
    await open(A);
    pin("1");
    const g = gate();
    let running = 0, most = 0;
    h.beforeWrite = async () => {
      most = Math.max(most, ++running);
      await g.wait();
      await new Promise((r) => setTimeout(r, 5));
      running--;
    };
    const autosave = saveNow();
    await g.hit;
    pin("2");
    // e.g. the slide is switched and the app quits: both flush, and both go on when their flush is done
    const seen: unknown[] = [];
    const flush = () => saveNow().then(() => seen.push(inFile(h, primaryOf(A))));
    const both = [flush(), flush()];
    g.release();
    await Promise.all([autosave, ...both]);
    eq(seen, [[["1", "2"], ""], [["1", "2"], ""]], "both flushes finished after the second pin was written");
    eq(most, 1, "never two writes at once");
  });
});

// ---------------------------------------------------------------- A7: other slides

test("switching slides: a file that arrives late doesn't touch the slide now open", async () => {
  await withHost(async (h) => {
    for (const [what, text] of [["a good file", ndpa(["A1"], "about A")], ["a broken file", BROKEN]]) {
      h.files.set(primaryOf(A), text);
      h.files.set(primaryOf(B), ndpa(["B1"]));
      const g = gate();
      h.beforeRead = (p) => (p === primaryOf(A) ? g.wait() : undefined);
      await useStore.getState().openSlide(A);
      const late = loadAnnotationFile(A);
      await g.hit;
      await open(B);
      const before = ann(), ui = useStore.getState().ui;
      g.release();
      await late;
      ok(ann() === before && useStore.getState().ui === ui, `${what}: B's annotations and panel are untouched`);
      eq(useAnnUi.getState().loadError, null, "no warning about A's file on B");
      pin("B2");
      await saveNow();
      eq(inFile(h, primaryOf(B)), [["B1", "B2"], ""], "B still saves to its own file");
      eq(h.files.get(primaryOf(A)), text, "A's file is untouched");
    }
    // the same when the place to save can't be found
    const g = gate();
    h.beforePaths = async (s) => {
      if (s !== A) return;
      await g.wait();
      throw new Error("gone");
    };
    await useStore.getState().openSlide(A);
    const late = loadAnnotationFile(A);
    await g.hit;
    await open(B);
    g.release();
    await late;
    eq([ann().saveError, useAnnUi.getState().loadError], [null, null], "a late failure isn't reported on B");
  });
});

test("switching slides: away and back while the file loads shows its annotations once", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), ndpa(["1", "2"]));
    const g = gate();
    h.beforeRead = g.wait;
    await useStore.getState().openSlide(A);
    const first = loadAnnotationFile(A);
    await g.hit;
    await useStore.getState().openSlide(B);
    const other = loadAnnotationFile(B);
    await useStore.getState().openSlide(A);
    const second = loadAnnotationFile(A);
    g.release();
    await Promise.all([first, other, second]);
    eq([shown(), ann().save], [["1", "2"], "idle"], "not doubled, and nothing to save");
  });
});

test("switching slides: a save that ends late doesn't touch the slide now open", async () => {
  for (const outcome of ["saved", "moved to app data", "failed"])
    await withHost(async (h) => {
      await open(A);
      pin("A1");
      if (outcome !== "saved") h.locked.add(primaryOf(A));
      if (outcome === "failed") h.locked.add(appDataOf(A));
      const g = gate();
      h.beforeWrite = (p) => (p === primaryOf(A) ? g.wait() : undefined);
      const late = saveNow();
      await g.hit;
      // the switch normally waits for the save; without the flush it can't
      useStore.getState().registerFlush("annotations", null);
      await open(B);
      pin("B1");
      useStore.getState().setAnnotations({ save: "saving" }); // B's own save is on its way
      const before = ann();
      g.release();
      await late;
      ok(ann() === before, `${outcome}: B's state is untouched`);
      eq(useAnnUi.getState().notice, null, "and B's panel says nothing about A");
      const at = outcome === "saved" ? primaryOf(A) : appDataOf(A);
      eq(inFile(h, at), outcome === "failed" ? null : [["A1"], ""], "A's work went to A's file");
    });
});

test("switching slides: nothing is written for a slide whose file hasn't been read yet", async () => {
  await withHost(async (h) => {
    await open(A);
    await useStore.getState().openSlide(B); // B's file isn't loaded: the last known file is A's
    useStore.getState().setAnnotations({ filePath: primaryOf(A) });
    pin("on B");
    await saveNow();
    eq([h.writes, ann().save], [[], "dirty"], "the pin waits");
    await loadAnnotationFile(B);
    await saveNow();
    eq([inFile(h, primaryOf(B)), h.files.has(primaryOf(A))], [[["on B"], ""], false], "and goes to B's file once that is read");
  });
});

// ---------------------------------------------------------------- A8: desktop export

test("desktop export: writes a copy where the student chose, without a backup", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), ndpa(["teacher"], "before"));
    await open(A);
    pin("mine");
    setDescription("typed");
    h.files.set("/out/copy.ndpa", "an older export");
    h.picked = "/out/copy"; // the extension is added
    await exportNdpa();
    eq([h.asked[0].defaultPath, h.asked[0].filters?.[0].extensions], ["A.ndpi.ndpa", ["ndpa"]], "the dialog suggests the slide's name");
    eq(inFile(h, "/out/copy.ndpa"), [["teacher", "mine"], "typed"], "annotations and description as they are now");
    ok(!h.files.has("/out/copy.ndpa.bak"), "no .bak next to the export");
    eq([h.writes, h.downloads.length], [["/out/copy.ndpa"], 0], "that file only");
    eq([toast()?.kind, toast()?.text.includes("copy.ndpa")], ["info", true], "the student is told");
    eq(ann().save, "dirty", "exporting isn't saving: the slide's own file is still to be written");

    useStore.getState().setUi({ toast: null });
    h.picked = null;
    await exportNdpa();
    eq([h.writes.length, toast()], [1, null], "cancelled: nothing written, nothing said");

    h.picked = "/out/other.ndpa";
    h.locked.add("/out/other.ndpa");
    await exportNdpa();
    eq([toast()?.kind, h.files.has("/out/other.ndpa")], ["error", false], "a failed export is reported");

    useStore.getState().setUi({ toast: null });
    const write = platform.writeText;
    try {
      platform.writeText = () => Promise.reject(Object.assign(new Error("dismissed"), { name: "AbortError" }));
      await exportNdpa();
      eq(toast(), null, "iPad: closing the save sheet isn't a failure");
      platform.writeText = () => Promise.reject(null);
      await exportNdpa();
      eq((toast() as { kind: string } | null)?.kind, "error", "a rejection without a reason is still reported");
    } finally {
      platform.writeText = write;
    }

    const asked = h.asked.length;
    await useStore.getState().closeSlide();
    await exportNdpa();
    eq(h.asked.length, asked, "no slide open: no dialog");
  });
});

test("desktop export: still works when the slide's own file can't be read", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), BROKEN);
    await open(A);
    pin("mine");
    h.picked = "/out/mine.ndpa";
    await exportNdpa();
    eq([inFile(h, "/out/mine.ndpa"), h.files.get(primaryOf(A))], [[["mine"], ""], BROKEN], "the new work is in the copy");
  });
});

// ---------------------------------------------------------------- A9: work done while loading

test("load: work done while the file was loading is kept and marked unsaved", async () => {
  const cases: [string, () => void, string, unknown, string][] = [
    ["a pin", () => pin("mine"), "about", [["1", "mine"], "about"], "dirty"],
    ["a description", () => setDescription("mine"), "about", [["1"], "mine"], "dirty"],
    ["a description, none in the file", () => setDescription("mine"), "", [["1"], "mine"], "dirty"],
    ["nothing", () => {}, "about", [["1"], "about"], "idle"],
  ];
  for (const [what, work, fileDescription, want, save] of cases)
    await withHost(async (h) => {
      h.files.set(primaryOf(A), ndpa(["1"], fileDescription));
      const g = gate();
      h.beforeRead = g.wait;
      await useStore.getState().openSlide(A);
      const loading = loadAnnotationFile(A);
      await g.hit;
      work();
      g.release();
      await loading;
      eq([[shown(), ann().description], ann().save], [want, save], `${what}: together with what the file has`);
      eq([ann().undo, ann().redo], [[], []], "undo can't go back to before the file was read");
      await saveNow();
      eq([inFile(h, primaryOf(A)), h.writes.length], [want, save === "dirty" ? 1 : 0], "saved if there was something to save");
    });
});

test("load: a slide with a description opens on it; one without shows its annotations", async () => {
  await withHost(async (h) => {
    const ui = () => [useStore.getState().ui.panelOpen, useStore.getState().ui.panelTab];
    h.files.set(primaryOf(A), ndpa(["1"], "about A"));
    h.files.set(primaryOf(B), ndpa(["1"], "blank").replace("blank", " \n"));
    useStore.getState().setUi({ panelOpen: false, panelTab: "adjust" });
    await open(A);
    eq(ui(), [true, "description"], "opens on the description");
    useAnnUi.setState({ hidden: ["x"], revealed: ["x"], showLinkOnly: true, jump: { id: "x", nonce: 1 } });
    await open(B);
    eq(ui(), [true, "annotations"], "a blank one doesn't count: back to the annotations");
    const u = useAnnUi.getState();
    eq([u.hidden, u.revealed, u.showLinkOnly, u.jump], [[], [], false, null], "nothing hidden or revealed carries over");
    useStore.getState().setUi({ panelTab: "adjust" });
    await open("/s/C.ndpi");
    eq(ui(), [true, "adjust"], "another tab stays open");
  });
});

test("autosave and both exports keep XML the app doesn't know", async () => {
  const unknown = '\t<othertool version="2">\n\t\t<keep>me</keep>\n\t</othertool>\n';
  const original = ndpa(["teacher"]).replace("</annotations>", `${unknown}</annotations>`);
  ok(original.includes(unknown), "the file has XML from another program");
  for (const web of [false, true])
    await withHost(async (h) => {
      const where = web ? "web" : "desktop";
      h.files.set(primaryOf(A), original);
      await open(A);
      pin("mine");
      h.picked = "/out/copy.ndpa";
      await exportNdpa();
      const copy = web ? await h.downloads[0].text() : h.files.get("/out/copy.ndpa");
      ok(!!copy?.includes(unknown), `${where}: the exported copy has it`);
      await saveNow();
      const saved = h.files.get(primaryOf(A));
      ok(!!saved?.includes(unknown), `${where}: the saved file has it`);
      eq(inXml(saved)[0], ["teacher", "mine"], `${where}: with both pins`);
    }, { web });
});

// ---------------------------------------------------------------- two different files for one slide

/** open a slide that has two files, check that the student is asked, and answer */
async function openAsking(slide: string, choice: CopyChoice) {
  await useStore.getState().openSlide(slide);
  const loading = loadAnnotationFile(slide);
  for (let i = 0; i < 50 && !useCopies.getState().pending; i++) await new Promise((r) => setTimeout(r, 1));
  const q = useCopies.getState().pending;
  answerCopies(choice);
  await loading;
  return q;
}

test("two files: work saved in app data while the slide's file was locked is offered, not hidden", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), ndpa(["1"]));
    h.locked.add(primaryOf(A));
    await open(A);
    pin("mine");
    await saveNow();
    eq(inFile(h, appDataOf(A))[0], ["1", "mine"], "the locked file sends the work to app data");
    await open(B);
    h.locked.clear();
    const old = h.files.get(primaryOf(A))!, work = h.files.get(appDataOf(A))!;
    const q = await openAsking(A, "app");
    eq([q?.slidePath, q?.slide.count, q?.app.count], [A, 1, 2], "coming back, the student is asked, with what each file holds");
    eq([shown(), ann().save, ann().filePath], [["1", "mine"], "dirty", primaryOf(A)], "the app's copy is shown, still to be saved next to the slide");
    eq(h.setAside, [["slide", old]], "the slide's file is kept before it is replaced");
    await saveNow();
    eq(inFile(h, primaryOf(A))[0], ["1", "mine"], "saved next to the slide");
    eq([h.setAside[1], h.files.has(appDataOf(A))], [["app", work], false], "the app's copy has done its job: set aside, not deleted");
    await open(B);
    await open(A);
    eq([shown(), useCopies.getState().pending], [["1", "mine"], null], "next time there's nothing to ask");
  });
});

test("two files: choosing the one next to the slide keeps the other, and later saves can't write over it", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), ndpa(["slide"]));
    const work = ndpa(["app"]);
    h.files.set(appDataOf(A), work);
    await openAsking(A, "slide");
    eq([shown(), ann().save], [["slide"], "idle"], "the slide's file is shown, nothing to save");
    eq([h.setAside, h.files.has(appDataOf(A)), h.writes], [[["app", work]], false, []], "the app's copy is set aside at once");
  });
  await withHost(async (h) => {
    h.files.set(primaryOf(A), ndpa(["slide"]));
    const work = ndpa(["app"]);
    h.files.set(appDataOf(A), work);
    h.beforeSetAside = () => Promise.reject(new Error("no"));
    await openAsking(A, "slide");
    h.locked.add(primaryOf(A));
    pin("new");
    await saveNow();
    eq([ann().save, h.files.get(appDataOf(A))], ["error", work], "it couldn't be set aside: the save fails rather than write over it");
    h.beforeSetAside = () => {};
    await saveNow();
    eq([ann().save, h.setAside, inFile(h, appDataOf(A))[0]], ["saved", [["app", work]], ["slide", "new"]], "once it can be, the work is saved");
  });
});

test("two files: the slide's file is only replaced once a copy of it is safe", async () => {
  await withHost(async (h) => {
    const old = ndpa(["slide"]);
    h.files.set(primaryOf(A), old);
    h.files.set(appDataOf(A), ndpa(["app"]));
    h.beforeSetAside = () => Promise.reject(new Error("no"));
    await openAsking(A, "app");
    pin("new");
    await saveNow();
    eq([h.files.get(primaryOf(A)), inFile(h, appDataOf(A))[0]], [old, ["app", "new"]], "no copy: it's left alone and the work stays in app data");
    ok(!!useAnnUi.getState().notice, "the panel says so");
  });
});

test("two files: no question when they're the same, or when one can't be read", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), ndpa(["1"]));
    h.files.set(appDataOf(A), ndpa(["1"]));
    await open(A);
    eq([shown(), h.setAside.length, h.files.has(appDataOf(A))], [["1"], 1, false], "the same: the spare copy is put away");

    h.files.set(primaryOf(B), BROKEN);
    h.files.set(appDataOf(B), ndpa(["app"]));
    await open(B);
    pin("new");
    await saveNow();
    eq([h.files.get(primaryOf(B)), inFile(h, appDataOf(B))[0]], [BROKEN, ["app", "new"]], "the slide's file can't be read: the app's copy is used and the broken one left alone");
    ok(!!useAnnUi.getState().notice, "the panel says so");

    const C = "/s/C.ndpi";
    h.files.set(primaryOf(C), ndpa(["slide"]));
    h.files.set(appDataOf(C), BROKEN);
    await open(C);
    eq([shown(), useAnnUi.getState().loadError], [["slide"], null], "the app's copy can't be read: the slide's file is used");
    h.locked.add(primaryOf(C));
    h.setAside.length = 0;
    pin("new");
    await saveNow();
    eq(h.setAside, [["app", BROKEN]], "and the unreadable copy is kept when a save has to go to app data");
  });
});

test("two files: with no file next to the slide, the app's copy moves there on the first save", async () => {
  await withHost(async (h) => {
    h.files.set(appDataOf(A), ndpa(["app"]));
    await open(A);
    eq([shown(), ann().save], [["app"], "idle"], "shown without a question");
    pin("new");
    await saveNow();
    eq([inFile(h, primaryOf(A))[0], h.files.has(appDataOf(A)), h.setAside.length], [["app", "new"], false, 1], "saved next to the slide; the old copy won't come up later");
  });
});

test("two files: opening another slide drops the question and changes neither file", async () => {
  await withHost(async (h) => {
    h.files.set(primaryOf(A), ndpa(["slide"]));
    h.files.set(appDataOf(A), ndpa(["app"]));
    h.files.set(primaryOf(B), ndpa(["b"]));
    await useStore.getState().openSlide(A);
    const loading = loadAnnotationFile(A);
    for (let i = 0; i < 50 && !useCopies.getState().pending; i++) await new Promise((r) => setTimeout(r, 1));
    ok(!!useCopies.getState().pending, "asked");
    await open(B);
    await loading;
    eq([shown(), useCopies.getState().pending, h.setAside, h.writes], [["b"], null, [], []], "B is shown, nothing was touched");
  });
});

test("two files: the dialog suggests the copy saved last", () => {
  const c = (modifiedMs: number | null) => ({ count: 1, hasDescription: false, modifiedMs });
  eq(newerCopy({ slidePath: A, slide: c(2), app: c(1) }), "slide", "the slide's file is newer");
  eq(newerCopy({ slidePath: A, slide: c(1), app: c(2) }), "app", "the app's copy is newer");
  eq(newerCopy({ slidePath: A, slide: c(null), app: c(null) }), "app", "unknown: the app's, which only exists because a save went there");
});
