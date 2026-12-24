// Keyboard shortcuts (lib/keys.ts): every key in docs/help/shortcuts.md does what the page says, a key only
// counts when the app should have it, and what each action does to the slide on screen.
// The key → action table is also tested in viewer.test.ts, a11y-keyboard.test.ts and a11y-audit.test.ts.
import { eq, ok, test } from "./harness";
import { render, type Page } from "./render";
import { focusOnSlide, keyAction, runKeyAction, slideHasFocus, stepPlane, stepTime, useGlobalKeys, type KeyAction, type KeyLike } from "../src/lib/keys";
import { setActiveViewer } from "../src/components/viewer/viewerHandle";
import { announceLog } from "../src/lib/announce";
import { useAnnUi } from "../src/lib/annotations";
import { fireMenu, type MenuId } from "../src/lib/menu";
import { platform } from "../src/lib/backend";
import { useSettings } from "../src/lib/settings";
import { useStore } from "../src/lib/store";
import type { Annotation, ScanEntry, SlideInfo } from "../src/lib/types";

const st = () => useStore.getState();
const view = () => st().view;

const info = (p: Partial<SlideInfo> = {}) =>
  ({
    id: 1, path: "/r/b.ndpi", width: 1000, height: 1000, mppX: 0.25, mppY: 0.25, calibrated: true, xOffsetNm: 0, yOffsetNm: 0,
    zPlanes: [], timePoints: [], series: [], seriesIndex: 0, seriesKind: "Image", levels: [], associated: [], ...p,
  }) as unknown as SlideInfo;
const ann = (id: string, p: Partial<Annotation> = {}): Annotation => ({ id, ndpaId: null, kind: "pin", title: id, details: "", color: "#00ff00", points: [{ x: 0, y: 0 }], ...p });
const entry = (name: string): ScanEntry => ({ path: `/r/${name}`, name, dir: "", ext: ".ndpi", size: 1, modifiedMs: 1, annotationPath: null });

interface Desk {
  /** what the viewer was asked to do */
  did: unknown[];
  opened: string[];
  menus: string[];
}

/** a slide open between two others in a folder of three, with a stand-in for the OpenSeadragon viewer (800 × 600) */
async function atSlide(fn: (d: Desk) => unknown, p: Partial<SlideInfo> = {}, el?: { element: Element; canvas: HTMLElement }) {
  const store = st(), settings = useSettings.getState(), ui = useAnnUi.getState();
  const d: Desk = { did: [], opened: [], menus: [] };
  const viewport = {
    zoomBy: (f: number) => d.did.push(["zoom", f]),
    applyConstraints: () => d.did.push("keep inside"),
    getContainerSize: () => ({ x: 800, y: 600 }),
    getCenter: () => ({ x: 0, y: 0 }),
    pixelFromPoint: () => ({ clone: () => ({ x: 400, y: 300 }) }),
    pointFromPixel: (q: { x: number; y: number }) => ({ ...q }),
    panTo: (q: { x: number; y: number }) => d.did.push(["centre", q.x, q.y]),
  };
  const g = globalThis as { CustomEvent: unknown }, nodeEvent = g.CustomEvent;
  g.CustomEvent = (window as unknown as { CustomEvent: unknown }).CustomEvent; // the shared window only takes its own events
  const onMenu = (e: Event) => void d.menus.push((e as CustomEvent<string>).detail);
  window.addEventListener("sv-menu", onMenu);
  try {
    setActiveViewer({ viewport, ...el } as never, info());
    const entries = ["a.ndpi", "b.ndpi", "c.ndpi"].map(entry);
    useStore.setState({ openSlide: async (path) => (d.opened.push(path), st().setSlide({ path })) });
    st().setBrowser({ root: "/r", scan: { root: "/r", entries, errors: [] }, query: "", collapsedDirs: [] });
    st().setSlide({ path: "/r/b.ndpi", info: info(p), loading: false, error: null });
    st().setAnnotations({ items: [], selection: [], undo: [], redo: [], tool: "pan" });
    st().setView({ rotation: 0, z: 0, t: 0, homeNonce: 0, playing: false });
    st().setUi({ menu: null, toast: null });
    useAnnUi.setState({ hidden: [], revealed: [], showLinkOnly: false, kbCursor: false, jump: null });
    await fn(d);
  } finally {
    window.removeEventListener("sv-menu", onMenu);
    g.CustomEvent = nodeEvent;
    setActiveViewer(null, null);
    useStore.setState(store, true);
    useSettings.setState(settings, true);
    useAnnUi.setState(ui, true);
  }
}

// ---------------------------------------------------------------- key → action

test("keys: every plain and Shift key in the help page", () => {
  // written from docs/help/shortcuts.md
  const plain: Record<string, KeyAction> = {
    r: { kind: "tool", tool: "ruler" }, f: { kind: "tool", tool: "freehand" }, c: { kind: "tool", tool: "circle" },
    Escape: { kind: "escape" }, Delete: { kind: "delete" }, Backspace: { kind: "delete" },
    h: { kind: "fit" }, "0": { kind: "fit" }, m: { kind: "map" },
    "]": { kind: "slide", dir: 1 }, "[": { kind: "slide", dir: -1 },
    "+": { kind: "zoom", factor: 2 }, "-": { kind: "zoom", factor: 0.5 },
    ",": { kind: "rotate90", dir: -1 }, ".": { kind: "rotate90", dir: 1 },
    PageUp: { kind: "plane", dir: 1 }, PageDown: { kind: "plane", dir: -1 },
  };
  for (const [key, a] of Object.entries(plain)) eq(keyAction({ key }), a, `${key}: ${a.kind}`);
  const quarter = 0.25;
  const shift: [KeyLike, KeyAction][] = [
    [{ key: "ArrowLeft" }, { kind: "pan", fx: -quarter, fy: 0 }],
    [{ key: "ArrowRight" }, { kind: "pan", fx: quarter, fy: 0 }],
    [{ key: "ArrowUp" }, { kind: "pan", fx: 0, fy: -quarter }],
    [{ key: "ArrowDown" }, { kind: "pan", fx: 0, fy: quarter }],
    [{ key: "<", code: "Comma" }, { kind: "rotateFree", dir: -1 }],
    [{ key: ">", code: "Period" }, { kind: "rotateFree", dir: 1 }],
    [{ key: ";", code: "Comma" }, { kind: "rotateFree", dir: -1 }], // a German keyboard
    [{ key: ":", code: "Period" }, { kind: "rotateFree", dir: 1 }],
    [{ key: "<" }, { kind: "rotateFree", dir: -1 }], // no `code` (an on-screen keyboard)
    [{ key: ">" }, { kind: "rotateFree", dir: 1 }],
    [{ key: "_" }, { kind: "zoom", factor: 0.5 }],
  ];
  for (const [k, a] of shift) eq(keyAction({ ...k, shiftKey: true }), a, `⇧ ${k.key} (${k.code ?? "no code"})`);
  for (const key of ["V", "H", "M", "X", "Delete", "Escape", "PageUp", "]"]) eq(keyAction({ key, shiftKey: true }), null, `⇧ ${key} isn't a shortcut`);
});

test("keys: the keyboard cursor's arrows pan a tenth, each its own way; the other keys stay", () => {
  const cursor = { cursor: true };
  eq(keyAction({ key: "ArrowLeft" }, cursor), { kind: "pan", fx: -0.1, fy: 0 }, "←");
  eq(keyAction({ key: "ArrowRight" }, cursor), { kind: "pan", fx: 0.1, fy: 0 }, "→");
  eq(keyAction({ key: "ArrowUp" }, cursor), { kind: "pan", fx: 0, fy: -0.1 }, "↑");
  eq(keyAction({ key: "ArrowDown" }, cursor), { kind: "pan", fx: 0, fy: 0.1 }, "↓");
  eq([keyAction({ key: "ArrowUp" }), keyAction({ key: "ArrowDown" })], [null, null], "↑ ↓ do nothing without it");
  eq(keyAction({ key: "h" }, cursor), { kind: "fit" }, "H still fits the slide");
});

test("keys: ⌘ / Ctrl and ⌥ combinations belong to the menus, except undo and redo", () => {
  eq(keyAction({ key: "z", ctrlKey: true }), { kind: "undo" }, "Ctrl+Z");
  eq(keyAction({ key: "Z", ctrlKey: true, shiftKey: true }), { kind: "redo" }, "Ctrl+Shift+Z");
  eq(keyAction({ key: "y", metaKey: true }), { kind: "redo" }, "⌘Y");
  for (const key of ["0", "r", "s", "a", "?", "ArrowLeft", "Backspace"]) eq(keyAction({ key, metaKey: true }), null, `⌘${key}`);
  eq(keyAction({ key: "S", ctrlKey: true, shiftKey: true }), null, "Ctrl+Shift+S");
  eq([keyAction({ key: "z", metaKey: true, altKey: true }), keyAction({ key: "z", altKey: true }), keyAction({ key: "?", altKey: true })], [null, null, null], "with ⌥, nothing");
  // AltGr types [ ] on many European keyboards, and Windows reports it as Ctrl+Alt: no undo by accident
  eq(keyAction({ key: "y", ctrlKey: true, altKey: true }), null, "AltGr+Y");
});

// ---------------------------------------------------------------- what the actions do

test("keys: zoom and pan reach the viewer, also turned to the screen's directions", () =>
  atSlide((d) => {
    ok(runKeyAction({ kind: "zoom", factor: 2 }), "zoom");
    eq(d.did, [["zoom", 2], "keep inside"], "zoomed 2×");
    d.did.length = 0;
    ok(runKeyAction({ kind: "pan", fx: 0.25, fy: -0.1 }), "pan");
    eq(d.did, [["centre", 600, 240], "keep inside"], "the centre moves a quarter of 800 px right and a tenth of 600 px up");
  }));

test("keys: fit, rotate by 90° and by the step from Preferences", () =>
  atSlide(() => {
    ok(runKeyAction({ kind: "fit" }) && runKeyAction({ kind: "fit" }), "H");
    eq(view().homeNonce, 2, "each press fits the slide again");
    ok(runKeyAction({ kind: "rotate90", dir: 1 }), ".");
    eq(view().rotation, 90, ". turns it to 90°");
    runKeyAction({ kind: "rotate90", dir: -1 });
    runKeyAction({ kind: "rotate90", dir: -1 });
    eq(view().rotation, 270, ", twice: 270°");
    const step = (rotateStep: number) => useSettings.getState().setSection("viewer", { rotateStep });
    step(10);
    ok(runKeyAction({ kind: "rotateFree", dir: 1 }), "⇧.");
    eq(view().rotation, 280, "⇧. by the step chosen in Preferences");
    step(0);
    runKeyAction({ kind: "rotateFree", dir: -1 });
    eq(view().rotation, 265, "15° when the setting is empty");
  }));

test("keys: undo, redo, Esc in steps, Delete", () =>
  atSlide(() => {
    st().commit([ann("a")]);
    st().commit([ann("a"), ann("b")]);
    const ids = () => st().annotations.items.map((x) => x.id).join("");
    ok(runKeyAction({ kind: "undo" }), "undo");
    eq(ids(), "a", "⌘Z");
    ok(runKeyAction({ kind: "redo" }), "redo");
    eq(ids(), "ab", "⇧⌘Z");

    st().select(["a"]);
    st().setTool("ruler");
    const now = () => [st().annotations.tool, st().annotations.selection.length];
    ok(runKeyAction({ kind: "escape" }), "Esc");
    eq(now(), ["pan", 1], "Esc first stops the tool");
    ok(runKeyAction({ kind: "escape" }), "Esc");
    eq(now(), ["pan", 0], "then clears the selection");
    ok(!runKeyAction({ kind: "escape" }), "then it's left to whatever else wants Esc");

    ok(!runKeyAction({ kind: "delete" }), "Delete with nothing selected");
    const undo = st().annotations.undo.length;
    st().select(["gone"]);
    ok(!runKeyAction({ kind: "delete" }), "Delete with only a stale selection");
    eq(st().annotations.undo.length, undo, "adds no empty undo step");
    st().select(["a"]);
    ok(runKeyAction({ kind: "delete" }), "Delete");
    eq(ids(), "b", "deletes what is selected");
  }));

test("keys: [ and ] go through the folder", () =>
  atSlide((d) => {
    ok(runKeyAction({ kind: "slide", dir: 1 }), "]");
    runKeyAction({ kind: "slide", dir: -1 });
    runKeyAction({ kind: "slide", dir: -1 });
    eq(d.opened, ["/r/c.ndpi", "/r/b.ndpi", "/r/a.ndpi"], "next, back, previous");
  }));

test("keys: M, X, N and the snapshots need an open slide, ? doesn't", () =>
  atSlide((d) => {
    const map = () => useSettings.getState().s.viewer.showNavigator;
    useSettings.getState().setSection("viewer", { showNavigator: true });
    ok(runKeyAction({ kind: "map" }) && !map(), "M hides the overview map");
    ok(runKeyAction({ kind: "map" }) && map(), "and shows it again");
    ok(runKeyAction({ kind: "snapshot" }) && runKeyAction({ kind: "snapshotArea" }) && runKeyAction({ kind: "shortcuts" }), "⇧S ⇧A ?");
    eq(d.menus, ["snapshot", "snapshot_area", "shortcuts"], "each opens its own");
    d.menus.length = 0;
    st().setSlide({ info: null });
    st().setAnnotations({ items: [ann("a")] });
    for (const a of [{ kind: "map" }, { kind: "snapshot" }, { kind: "snapshotArea" }, { kind: "cursor" }, { kind: "cycle", dir: 1 }] as KeyAction[])
      ok(!runKeyAction(a), `no slide: ${a.kind} does nothing`);
    ok(runKeyAction({ kind: "shortcuts" }), "? works");
    eq([d.menus, map(), st().annotations.selection, useAnnUi.getState().kbCursor], [["shortcuts"], true, [], false], "nothing else changed");
  }));

test("keys: N selects the next annotation, moves the view to it and says which it is", () =>
  atSlide(() => {
    st().setAnnotations({ items: [ann("a"), ann("b"), ann("c")] });
    useAnnUi.setState({ hidden: ["b"] });
    ok(runKeyAction({ kind: "cycle", dir: 1 }), "N");
    eq([st().annotations.selection, useAnnUi.getState().jump?.id], [["a"], "a"], "the first");
    eq(announceLog.at(-1)?.text, "“a”, pin, green, 1 of 2. Selected.", "the hidden one isn't counted");
    ok(runKeyAction({ kind: "cycle", dir: 1 }), "N");
    eq([st().annotations.selection, useAnnUi.getState().jump?.id], [["c"], "c"], "skips the hidden one");
    eq(announceLog.at(-1)?.text, "“c”, pin, green, 2 of 2. Selected.", "said");
    runKeyAction({ kind: "cycle", dir: -1 });
    eq(st().annotations.selection, ["a"], "⇧N goes back");
    useAnnUi.setState({ hidden: ["a", "b", "c"] });
    ok(!runKeyAction({ kind: "cycle", dir: 1 }), "all hidden: nothing to go to");
    eq(st().annotations.selection, ["a"], "the selection stays");
  }));

test("keys: N on a slide without a pixel size gives lengths in pixels", () =>
  atSlide(() => {
    // 12 px at the 1 µm per px an uncalibrated slide counts with
    st().setAnnotations({ items: [ann("r", { kind: "ruler", points: [{ x: 0, y: 0 }, { x: 12000, y: 0 }] })] });
    runKeyAction({ kind: "cycle", dir: 1 });
    ok(/12(\.0)? pixels/.test(announceLog.at(-1)!.text), announceLog.at(-1)!.text);
  }, { calibrated: false }));

const planes = [5, 6, 7].map((index) => ({ index, offsetNm: index * 1000, label: "" }));
const times = [3, 4, 5].map((index) => ({ index, seconds: index, label: `${index} s` }));

test("keys: focal planes and time points stop at both ends; playing goes round", () =>
  atSlide(() => {
    st().setView({ z: 7, t: 5 });
    ok(runKeyAction({ kind: "plane", dir: 1 }), "Page Up");
    eq(view().z, 7, "at the top it stays");
    ok(runKeyAction({ kind: "plane", dir: -1 }) && view().z === 6, "Page Down");
    st().setView({ z: 7 });
    for (const want of [6, 5, 5]) {
      stepPlane(-1);
      eq(view().z, want, `down to ${want}`);
    }
    st().setView({ z: 99 });
    stepPlane(1);
    eq(view().z, 6, "from a plane the slide hasn't got, it starts at the first");

    ok(!runKeyAction({ kind: "time", dir: 1 }), "T at the last time point does nothing");
    ok(runKeyAction({ kind: "time", dir: -1 }) && view().t === 4, "⇧T goes back one");
    ok(stepTime(-1) && view().t === 3 && !stepTime(-1) && view().t === 3, "and stops at the first");
    ok(stepTime(-1, true) && view().t === 5, "wrapping: from the first to the last");
    ok(stepTime(1, true) && view().t === 3, "and from the last to the first");
    ok(stepTime(1, true) && view().t === 4, "one at a time in between");
    st().setView({ t: 99 });
    ok(stepTime(1) && view().t === 4, "an unknown time point counts as the first");
  }, { zPlanes: planes, timePoints: times }));

test("keys: planes and time points: nothing to step through", () =>
  atSlide(() => {
    st().setView({ z: 0, t: 0 });
    stepPlane(1);
    eq([stepTime(1), stepTime(1, true), view().z, view().t], [false, false, 0, 0], "one plane, one time point");
    st().setSlide({ info: null });
    stepPlane(1);
    eq([stepTime(1), view().z], [false, 0], "no slide");
  }, { zPlanes: planes.slice(0, 1), timePoints: times.slice(0, 1) }));

// ---------------------------------------------------------------- the key handler

function Keys() {
  useGlobalKeys();
  return null;
}

/**
 * Press a key with the focus on `target`. The handler listens on `window` while the page has a document of its
 * own (render.ts), so the event is sent to the window and says where it came from. Returns "taken" when the
 * app used the key.
 */
const press = async (page: Page, k: KeyLike & { repeat?: boolean; handled?: boolean }, target: EventTarget = page.document.body) => {
  const W = window as unknown as { KeyboardEvent: typeof KeyboardEvent };
  const e = new W.KeyboardEvent("keydown", { ...k, cancelable: true });
  Object.defineProperty(e, "target", { value: target });
  if (k.handled) e.preventDefault();
  await page.do(() => window.dispatchEvent(e));
  return e.defaultPrevented ? "taken" : "left";
};

/** the running handler, with a page holding the slide (and its canvas), a button and text fields */
const pressing = (fn: (page: Page, d: Desk, on: Record<"canvas" | "button" | "input" | "textarea" | "select", HTMLElement>) => Promise<void>, p: Partial<SlideInfo> = {}) =>
  render(Keys, async (page) => {
    const host = page.document.createElement("div");
    host.innerHTML = '<div id="slide"><div id="canvas" tabindex="0"></div></div><button></button><input><textarea></textarea><select></select>';
    page.document.body.append(host);
    const q = (s: string) => host.querySelector<HTMLElement>(s)!;
    const canvas = q("#canvas");
    await atSlide((d) => fn(page, d, { canvas, button: q("button"), input: q("input"), textarea: q("textarea"), select: q("select") }), p, { element: q("#slide"), canvas });
  });

test("keys: a key is taken only when it did something", async () => {
  await pressing(async (page) => {
    eq(await press(page, { key: "r" }), "taken", "R");
    eq(st().annotations.tool, "ruler", "the ruler is on");
    eq(await press(page, { key: "Escape" }), "taken", "Esc stops it");
    eq(await press(page, { key: "Escape" }), "left", "Esc with nothing to stop");
    eq(await press(page, { key: "q" }), "left", "Q means nothing");
    await page.unmount();
    eq([await press(page, { key: "r" }), st().annotations.tool], ["left", "pan"], "nothing listens once the window is gone");
  });
});

test("keys: typing, menus, dialogs and keys someone else used are left alone", async () => {
  await pressing(async (page, _d, on) => {
    const tool = () => st().annotations.tool;
    for (const k of ["input", "textarea", "select"] as const) eq([await press(page, { key: "r" }, on[k]), tool()], ["left", "pan"], `R in a ${k}`);
    const editable = page.document.createElement("div");
    Object.defineProperty(editable, "isContentEditable", { value: true }); // jsdom doesn't know it
    eq([await press(page, { key: "r" }, editable), tool()], ["left", "pan"], "R in editable text");
    eq([await press(page, { key: "r", handled: true }), tool()], ["taken", "pan"], "a key that was already used");
    st().setUi({ menu: { x: 0, y: 0, items: [] } });
    eq([await press(page, { key: "r" }), tool()], ["left", "pan"], "a menu is open: letters jump in it");
    st().setUi({ menu: null });
    for (const c of ["modal-backdrop", "sv-area-pick"]) {
      const el = page.document.createElement("div");
      el.className = c;
      page.document.body.append(el);
      eq([await press(page, { key: "r" }), tool()], ["left", "pan"], `behind a dialog (${c})`);
      el.remove();
    }
    eq([await press(page, { key: "r" }, on.button), tool()], ["taken", "ruler"], "on a button it works");
  });
});

test("keys: 'single-key shortcuts only on the slide' (WCAG 2.1.4)", async () => {
  await pressing(async (page, _d, on) => {
    useSettings.getState().setSection("a11y", { singleKeysOnSlide: true });
    const tool = () => st().annotations.tool;
    eq([await press(page, { key: "r" }, on.button), tool()], ["left", "pan"], "R on a button");
    eq([await press(page, { key: "r" }), tool()], ["left", "pan"], "R with the focus nowhere");
    eq([await press(page, { key: "r" }, on.canvas), tool()], ["taken", "ruler"], "R on the slide");
    eq([await press(page, { key: "Escape" }, on.button), tool()], ["taken", "pan"], "Esc works everywhere");
  });
});

test("keys: where the focus is", async () => {
  await pressing(async (page, _d, on) => {
    const { body, documentElement } = page.document;
    eq([on.canvas, on.button, body, null].map(slideHasFocus), [true, false, false, false], "on the slide itself");
    eq([on.canvas, on.button, body, documentElement, null].map(focusOnSlide), [true, false, true, true, true], "on the slide, or nowhere");
    setActiveViewer(null, null);
    eq([slideHasFocus(on.canvas), focusOnSlide(on.canvas), focusOnSlide(body)], [false, false, true], "no slide open");
  });
});

test("keys: X puts the focus on the slide, and then the arrows pan it", async () => {
  await pressing(async (page, d, on) => {
    on.button.focus();
    eq(await press(page, { key: "ArrowRight" }), "taken", "→ with the cursor off");
    eq([d.opened, d.did], [["/r/c.ndpi"], []], "next slide");
    await press(page, { key: "x" }, on.button);
    ok(useAnnUi.getState().kbCursor && page.document.activeElement === on.canvas, "X: cursor on, focus on the slide");
    await press(page, { key: "ArrowRight" }, on.canvas);
    eq([d.opened.length, d.did[0]], [1, ["centre", 480, 300]], "→ pans a tenth of 800 px");
    await press(page, { key: "ArrowLeft" }, on.button);
    eq(d.opened, ["/r/c.ndpi", "/r/b.ndpi"], "with the focus on a button, ← still goes to the previous slide");
    on.button.focus();
    eq(await press(page, { key: "x" }, on.button), "taken", "X");
    ok(!useAnnUi.getState().kbCursor && page.document.activeElement === on.button, "X again: off, and the focus stays");
  });
});

test("keys: holding a key down repeats the steps, not the switches", async () => {
  await pressing(async (page, d) => {
    const hold = async (key: string) => {
      await press(page, { key });
      for (let i = 0; i < 3; i++) await press(page, { key, repeat: true });
    };
    const map = useSettings.getState().s.viewer.showNavigator;
    await hold("p");
    eq(st().annotations.tool, "pin", "P held: the pin tool is on, it doesn't flicker");
    await hold("x");
    ok(useAnnUi.getState().kbCursor, "X held: the keyboard cursor is on");
    await hold("m");
    eq(useSettings.getState().s.viewer.showNavigator, !map, "M held: the map changed once");
    await hold("?");
    eq(d.menus, ["shortcuts"], "? held: the list of shortcuts opens once");
    await hold("+");
    eq(d.did.filter((x) => Array.isArray(x)).length, 4, "+ held keeps zooming");
    await hold(",");
    eq(view().rotation, 0, "and , keeps turning (4 × 90°)");
  });
});

test("keys: the native menu's items", async () => {
  const listen = platform.listen;
  const native: ((id: string) => void)[] = [];
  platform.listen = (async (_e: string, cb: (id: string) => void) => (native.push(cb), () => {})) as typeof platform.listen;
  try {
    await pressing(async (page, d) => {
      const choose = (id: MenuId) => page.do(() => fireMenu(id));
      st().commit([ann("a")]);
      await choose("undo");
      eq(st().annotations.items.length, 0, "Undo");
      await choose("redo");
      eq(st().annotations.items.length, 1, "Redo");
      await choose("next_slide");
      await choose("prev_slide");
      eq(d.opened, ["/r/c.ndpi", "/r/b.ndpi"], "Next and Previous Slide");
      await choose("rotate_left");
      eq(view().rotation, 270, "Rotate Left");
      await choose("rotate_right");
      await choose("rotate_right");
      eq(view().rotation, 90, "Rotate Right");
      await choose("zoom_fit");
      eq(view().homeNonce, 1, "Zoom to Fit");
      await page.do(() => native.forEach((cb) => cb("rotate_right")));
      eq(view().rotation, 180, "chosen in the menu bar: once");
    });
  } finally {
    platform.listen = listen;
  }
});
