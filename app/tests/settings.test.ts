// Preferences (lib/settings.ts): what is saved, what comes back after a restart or an update, and how the
// main and Preferences windows stay in step.
import { eq, ok, test } from "./harness";
import { defaultSettings, keyLabel, mergeSettings, useSettings } from "../src/lib/settings";

const KEY = "sv.settings.v1"; // changing it would lose every student's preferences

/** run `fn` with a localStorage of our own, then put the settings back */
function withStorage(fn: (saved: Map<string, string>, broken: { on: boolean }) => void) {
  const before = useSettings.getState();
  const d = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const saved = new Map<string, string>();
  const broken = { on: false };
  const guard = () => {
    if (broken.on) throw new Error("storage is blocked");
  };
  const fake = {
    getItem: (k: string) => (guard(), saved.get(k) ?? null),
    setItem: (k: string, v: string) => (guard(), void saved.set(k, v)),
    removeItem: (k: string) => (guard(), void saved.delete(k)),
  };
  Object.defineProperty(globalThis, "localStorage", { value: fake, configurable: true, writable: true });
  try {
    useSettings.setState({ s: defaultSettings });
    fn(saved, broken);
  } finally {
    if (d) Object.defineProperty(globalThis, "localStorage", d);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
    useSettings.setState(before, true);
  }
}
/** another window changed localStorage (`key` null: it was cleared) */
const elsewhere = (key: string | null) => {
  const e = new (window as unknown as { Event: typeof Event }).Event("storage");
  Object.defineProperty(e, "key", { value: key });
  window.dispatchEvent(e);
};
const s = () => useSettings.getState().s;

test("settings: a change is saved, and is there again after a restart", () => {
  withStorage((saved) => {
    useSettings.getState().setSection("viewer", { animate: false });
    useSettings.getState().setSection("viewer", { rotateStep: 5 });
    eq(mergeSettings(JSON.parse(saved.get(KEY) ?? "null")).viewer, { ...defaultSettings.viewer, animate: false, rotateStep: 5 }, "saved at once");
    useSettings.getState().setSection("browser", { lastFolder: "/course" });
    useSettings.getState().set({ collapsed: ["stain"] });
    const want = {
      ...defaultSettings,
      viewer: { ...defaultSettings.viewer, animate: false, rotateStep: 5 },
      browser: { ...defaultSettings.browser, lastFolder: "/course" },
      collapsed: ["stain"],
    };
    eq(s(), want, "in this window");
    eq([...saved.keys()], [KEY], "one entry, under the name every version uses");
    eq(mergeSettings(JSON.parse(saved.get(KEY)!)), want, "read back");
  });
});

test("settings: the other window's changes show up here", () => {
  withStorage((saved) => {
    saved.set(KEY, JSON.stringify({ a11y: { textScale: 1.5 } }));
    elsewhere("something else");
    eq(s().a11y.textScale, 1, "another key: not ours");
    elsewhere(KEY);
    eq([s().a11y.textScale, s().a11y.highContrast], [1.5, "system"], "taken over, with the defaults for the rest");
    saved.set(KEY, "{ half a fi");
    elsewhere(KEY);
    eq(s(), defaultSettings, "unreadable settings: the defaults, not a crash");
    useSettings.getState().setSection("viewer", { animate: false });
    saved.clear();
    elsewhere(null);
    eq(s(), defaultSettings, "everything cleared: the defaults");
  });
});

test("settings: a browser that blocks storage: preferences still work until the page closes", () => {
  withStorage((saved, broken) => {
    broken.on = true;
    useSettings.getState().setSection("viewer", { animate: false });
    useSettings.getState().set({ collapsed: ["x"] });
    eq([s().viewer.animate, s().collapsed, saved.size], [false, ["x"], 0], "changed, not saved");
    useSettings.getState().reset();
    eq(s(), defaultSettings, "reset works too");
  });
});

test("settings: reset goes back to the defaults, also for the next start", () => {
  withStorage((saved) => {
    useSettings.getState().setSection("annotations", { defaultColor: "#ff0000" });
    saved.set("other", "kept");
    useSettings.getState().reset();
    eq([s().annotations.defaultColor, [...saved.keys()]], ["#00ff00", ["other"]], "forgotten; other entries stay");
  });
});

test("settings: settings from an older version, or damaged ones, are filled in block by block", () => {
  const old = {
    viewer: { rotateStep: 45 },
    annotations: { showTitles: false },
    filters: { autoOnOpen: { levels: true, stain: false, normalize: false } },
    browser: { thumbSize: 0 },
    a11y: { colorBlindSafe: true },
    collapsed: ["levels"],
  };
  const m = mergeSettings(old);
  eq([m.viewer.rotateStep, m.annotations.showTitles, m.filters.autoOnOpen.levels, m.browser.thumbSize, m.a11y.colorBlindSafe, m.collapsed], [45, false, true, 0, true, ["levels"]], "every saved value is kept");
  for (const k of ["viewer", "annotations", "filters", "browser", "a11y"] as const) eq(Object.keys(m[k]).sort(), Object.keys(defaultSettings[k]).sort(), `${k}: nothing is missing`);
  for (const bad of ["text", 7, true, [], { viewer: "x", annotations: 3, filters: null, browser: true, a11y: "", collapsed: "levels" }])
    eq(mergeSettings(bad), defaultSettings, `${JSON.stringify(bad)}: the defaults`);
  ok(!defaultSettings.collapsed.length && defaultSettings.viewer.rotateStep === 15, "the defaults themselves aren't changed by merging");
});

test("settings: a new install behaves as the help pages and SPEC.md say", () => {
  const { viewer, annotations, filters, browser, a11y } = defaultSettings;
  eq([viewer.showNavigator, viewer.showScaleBar, viewer.showZoomBar, viewer.showToolbar], [true, true, false, false], "overview map and scale bar on; zoom bar and tool bar off");
  eq([viewer.rotateStep, viewer.animate, viewer.openFullScreen, viewer.dblClickZoom], [15, true, false, true], "⇧, and ⇧. turn 15°; smooth zoom; a normal window");
  eq([annotations.defaultColor, annotations.showTitles, annotations.autosaveMs, annotations.pinLook, annotations.flagLook], ["#00ff00", true, 1000, "pushpin", "flag"], "green pins with titles, saved after 1 s");
  eq(filters.autoOnOpen, { levels: false, stain: false, normalize: false }, "a slide opens unchanged");
  eq([browser.reopenLastFolder, browser.reopenLastSlide, browser.hideOnPick, browser.hideOnOpenFile, browser.lastFolder], [true, true, false, false, null], "carries on where you were");
  eq([a11y.colourSampler, a11y.samplerHover, a11y.colorBlindSafe, a11y.singleKeysOnSlide], [false, false, false, false], "the colour sampler is off (exams)");
  eq([a11y.highContrast, a11y.reduceMotion, a11y.textScale, a11y.annotationScale], ["system", "system", 1, 1], "contrast and motion follow the computer");
  eq(viewer.snapshot, { scale: 2, annotations: true, scaleBar: true, title: true }, "a snapshot has everything on it");
});

test("settings: key names", () => {
  eq([" ", "p", "[", "Escape"].map(keyLabel), ["Space", "P", "[", "Escape"], "as printed on the keys");
});
