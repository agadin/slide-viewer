// What a screen reader is told (lib/announce.ts, WCAG 4.1.3): the two live regions, and the messages the app
// sends as things happen (useAnnouncements, mounted by App.tsx). The wording helpers are in a11y-semantics.test.ts.
import { eq, ok, test } from "./harness";
import { render, type Page } from "./render";
import {
  announce, announceLog, annotationRowName, describeAnnotation, diffAnnotations, diffMessage, colorName, mountAnnouncer, openedMessage, planeMessage, rotationMessage,
  sliderValueText, slideFacts, spokenMag, spokenUnits, spokenZoom, stainMessage, timeMessage, treePositions, useAnnouncements, zoomChanged,
} from "../src/lib/announce";
import { useAnnUi } from "../src/lib/annotations";
import { installFilterState } from "../src/lib/filters/pipeline";
import { useSettings } from "../src/lib/settings";
import { useStore } from "../src/lib/store";
import type { Annotation, SlideInfo, StainAnalysis } from "../src/lib/types";

const st = () => useStore.getState();
const ann = (id: string, p: Partial<Annotation> = {}): Annotation => ({ id, ndpaId: null, kind: "pin", title: id, details: "", color: "#00ff00", points: [{ x: 0, y: 0 }], ...p });
const info = (p: Partial<SlideInfo> = {}) =>
  ({
    id: 1, path: "/r/a.ndpi", width: 1234567, height: 800, mppX: 0.25, mppY: 0.25, calibrated: true, xOffsetNm: 0, yOffsetNm: 0,
    zPlanes: [], timePoints: [], series: [], seriesIndex: 0, seriesKind: "Image", levels: [], associated: [], ...p,
  }) as unknown as SlideInfo;

// ---------------------------------------------------------------- the live regions

const Nothing = () => null;
const live = (page: Page) => [...page.document.querySelectorAll("[aria-live]")];
const read = (page: Page) => live(page).map((e) => e.textContent);

test("announce: two hidden live regions, polite and assertive", async () => {
  await render(Nothing, async (page) => {
    const unmount = mountAnnouncer();
    mountAnnouncer();
    eq(live(page).map((e) => [e.getAttribute("aria-live"), e.getAttribute("role"), e.getAttribute("aria-atomic"), e.textContent]),
      [["polite", "status", "true", ""], ["assertive", "alert", "true", ""]], "one of each, empty, with the roles older readers need");
    for (const e of live(page) as HTMLElement[]) eq([e.style.position, e.style.width, e.style.display], ["absolute", "1px", ""], "out of sight, but not display: none (that silences it)");
    unmount();
    eq(live(page).length, 0, "removed with the app");
  });
});

test("announce: messages sent together are read together, and a repeat is read again", async () => {
  await render(Nothing, async (page) => {
    const unmount = mountAnnouncer();
    announce("Saved");
    announce("  Zoom \n 10 ");
    announce("Saved");
    announce("Failed", "assertive");
    eq(read(page), ["", ""], "emptied first, or readers skip a message that didn't change");
    await page.tick(100);
    eq(read(page), ["Saved Zoom 10", "Failed"], "each once, in order, the urgent one apart");
    announce("Failed", "assertive");
    eq(read(page), ["Saved Zoom 10", ""], "the same message again: emptied");
    await page.tick(100);
    eq(read(page), ["Saved Zoom 10", "Failed"], "and read again");
    live(page)[0].remove();
    announce("Still here");
    await page.tick(100);
    ok(read(page).includes("Still here"), "a region that was removed is made again");
    unmount();
  });
});

test("announce: goes on after the window's content was mounted again", async () => {
  await render(Nothing, async (page) => {
    const first = mountAnnouncer();
    announce("on its way");
    first(); // before it was read
    const second = mountAnnouncer();
    announce("Hello");
    await page.tick(100);
    eq(read(page), ["Hello", ""], "the new regions speak, without the old message");
    second();
    eq(page.timers(), 0, "nothing waits");
  });
});

test("announce: the log keeps the last 50", () => {
  for (let i = 1; i <= 60; i++) announce(`message ${i}`);
  eq([announceLog.length, announceLog[0].text, announceLog.at(-1)!.text], [50, "message 11", "message 60"], "50");
});

// ---------------------------------------------------------------- wording

test("announce: units, numbers and colours in words", () => {
  eq(spokenUnits("5 px × 6 px · 30 px²"), "5 pixels by 6 pixels, 30 square pixels", "pixels");
  eq(spokenUnits("⌀ 3mm · 7px"), "diameter 3 millimetres, 7 pixels", "without a space");
  eq([spokenMag(100.4), spokenMag(12.345), spokenMag(0.123), spokenMag(0), spokenMag(-1), spokenMag(NaN)], ["100 times", "12.3 times", "0.12 times", "", "", ""], "only as precise as is useful");
  const plain = { calibrated: false };
  eq([spokenZoom(plain, 5, 0.5), spokenZoom(plain, null, 30), spokenZoom(plain, null, 3), spokenZoom(plain, 5, null), spokenZoom({ calibrated: true }, null, 1)], ["zoom 200 percent", "zoom 3.3 percent", "zoom 33 percent", "", ""], "zoom");
  eq(slideFacts(info()), "1,234,567 by 800 pixels, 0.25 micrometres per pixel", "one plane, time point and image: not worth a word");
  const two = { zPlanes: [0, 1], timePoints: [0, 1], series: ["a", "b"], seriesIndex: 0 } as never;
  eq(slideFacts(info(two)), "1,234,567 by 800 pixels, 0.25 micrometres per pixel, 2 focal planes, 2 time points, image 1 of 2", "all of them");
  eq(openedMessage({ name: "a", annotations: 1, zoom: "" }), "Opened a. 1 annotation.", "one annotation");
  eq(stainMessage({ stainType: "he", subtype: null, confidence: 0.996 }), "Stain detected: H&E, 100 percent confidence.", "rounded");
  eq([rotationMessage(-90), rotationMessage(359.7), rotationMessage(14.6)], ["Rotated to 270 degrees.", "Rotation 0 degrees.", "Rotated to 15 degrees."], "rotation");
  eq([sliderValueText("Level", NaN), sliderValueText("Size", 5, 0, "px"), sliderValueText("Width", 1.5, 1, "µm"), sliderValueText("Time", 5, 0, "s")], ["Level ", "Size 5 pixels", "Width 1.5 micrometres", "Time 5 s"], "sliders");
  eq([zoomChanged(100, 104), zoomChanged(100, 105), zoomChanged(100, 95)], [false, true, true], "more than 4 %, either way");
  eq(colorName(undefined as never).startsWith("custom colour near "), true, "no colour stored: still something to say");
});

test("announce: annotation names", () => {
  eq(describeAnnotation(ann("  Q1 ")), "“Q1”, pin, green", "without a position");
  eq([describeAnnotation(ann("a"), { index: 0 }), describeAnnotation(ann("a"), { total: 3 })], ["“a”, pin, green", "“a”, pin, green"], "both are needed for a position");
  eq(annotationRowName({ title: " ", kind: "pin", color: "#ff0000" }, null, { index: 0 }), "Untitled, Pin, red", "row without a title");
  eq(annotationRowName({ title: "a", kind: "pin", color: "#ff0000" }, null, { total: 2 }), "a, Pin, red", "a total alone says nothing");
  eq(annotationRowName({ title: "a", kind: "pin", color: "#ff0000" }, null, { hidden: true, duplicate: true, index: 0, total: 2 }), "a, Pin, red, hidden, title used more than once, 1 of 2", "everything");
});

test("announce: several changes at once", () => {
  const a = ann("a"), b = ann("b"), all = (p: Partial<Annotation>) => [{ ...a, ...p }, { ...b, ...p }];
  const said = (next: Annotation[], prev = [a, b]) => diffMessage(diffAnnotations(prev, next));
  eq(said([a, b], []), "2 annotations added.", "added");
  eq(said([{ ...a, title: "x" }, { ...b, title: "y" }]), "2 annotations renamed.", "renamed");
  eq(said(all({ points: [{ x: 1, y: 0 }] })), "2 annotations moved.", "moved");
  eq(said(all({ color: "#ff0000" })), "2 annotations recoloured.", "recoloured");
  eq(said(all({ details: "x" })), "2 annotations changed.", "changed otherwise");
  eq(said([{ ...a, details: "x" }, ann("c")]), "Pin “c” added. Pin “b” deleted.", "a small change isn't mentioned next to a bigger one");
  const c = ann("c", { kind: "circle", radiusNm: 5 }), f = ann("f", { kind: "freehand", points: [{ x: 0, y: 0 }, { x: 9, y: 9 }] });
  eq(said([{ ...c, radiusNm: 6 }], [c]), "Circle “c” moved.", "a circle resized");
  eq(said([{ ...f, points: [...f.points, { x: 1, y: 1 }] }], [f]), "Freehand “f” moved.", "a point more");
  eq(said([{ ...f, points: [{ x: 0, y: 0 }, { x: 9, y: 8 }] }], [f]), "Freehand “f” moved.", "only the last point's y");
});

test("announce: planes, times and tree positions", () => {
  const z = { zPlanes: [{ index: 4, offsetNm: null, label: "" }, { index: 5, offsetNm: 500, label: "Top" }] } as never;
  eq([planeMessage(z, 4), planeMessage(z, 5), planeMessage(z, 0)], ["Focal plane 1 of 2.", "Focal plane 2 of 2, Top.", ""], "planes");
  const t = { timePoints: ["1 h 01 min", "1 min 1 s", "0.5 s", "11 h 11 min", "11 s", "T 12"].map((label, index) => ({ index, seconds: 0, label })) } as never;
  eq([0, 1, 2, 3, 4, 5, 9].map((i) => timeMessage(t, i)), ["Time point 1 of 6, 1 hour 1 minute.", "Time point 2 of 6, 1 minute 1 second.", "Time point 3 of 6, 0.5 seconds.", "Time point 4 of 6, 11 hours 11 minutes.", "Time point 5 of 6, 11 seconds.", "Time point 6 of 6.", ""], "times");
  const p = treePositions([{ key: "deep", depth: 2 }, { key: "a", depth: 0 }, { key: "a1", depth: 1 }, { key: "b", depth: 0 }, { key: "b1", depth: 1 }, { key: "b2", depth: 1 }, { key: "low", depth: -1 }]);
  eq(["deep", "a", "a1", "b", "b1", "b2", "low"].map((k) => Object.values(p.get(k)!)), [[3, 1, 1], [1, 3, 1], [2, 1, 1], [1, 3, 2], [2, 2, 1], [2, 2, 2], [1, 3, 3]], "level, how many, which one");
});

// ---------------------------------------------------------------- the app's events

function Speaking() {
  useAnnouncements();
  return null;
}

/** the app with screen-reader messages on; `heard()` gives what was said since the last call ("!" = interrupts) */
async function listening(fn: (page: Page, heard: () => string[]) => Promise<void>) {
  const store = st(), ui = useAnnUi.getState(), settings = useSettings.getState();
  installFilterState(); // as in the app: it remembers each slide's adjustments and stain
  try {
    st().setSlide({ path: null, info: null, loading: false, error: null });
    st().setAnnotations({ items: [], selection: [], undo: [], redo: [], save: "idle", saveError: null });
    st().setView({ rotation: 0, z: 0, t: 0, playing: false, magnification: 5, umPerScreenPx: 2 });
    st().setFilters({ analysis: null, bySlide: {}, auto: { ...st().filters.auto, status: "idle", error: null } });
    useAnnUi.setState({ notice: null, loadError: null });
    await render(Speaking, async (page) => {
      announceLog.length = 0;
      await fn(page, () => announceLog.splice(0).map((m) => (m.politeness === "assertive" ? "! " : "") + m.text));
    });
  } finally {
    useStore.setState(store, true);
    useAnnUi.setState(ui, true);
    useSettings.setState(settings, true);
  }
}
/** as store.openSlide does it, in its two steps */
const open = async (page: Page, path = "/r/a.ndpi", p: Partial<SlideInfo> = {}) => {
  await page.do(() => {
    st().setSlide({ path, info: null, loading: true, error: null });
    st().setAnnotations({ items: [], undo: [], redo: [], save: "idle" });
  });
  await page.do(() => st().setSlide({ info: info({ path, ...p }), loading: false, openNonce: st().slide.openNonce + 1 }));
};
const opened = async (page: Page, heard: () => string[], p: Partial<SlideInfo> = {}) => {
  await open(page, "/r/a.ndpi", p);
  await page.tick(2000);
  heard();
};
const analysis = { stainType: "he", subtype: null, confidence: 0.9 } as unknown as StainAnalysis;

test("announce: opening a slide: one summary, once everything is there", async () => {
  await listening(async (page, heard) => {
    eq(page.document.title, "Slide Viewer", "the window's title, no slide");
    await open(page);
    eq([heard(), page.document.title], [["Opening a.ndpi…"], "a.ndpi — Slide Viewer"], "at once");
    await page.do(() => {
      st().setAnnotations({ items: [ann("1"), ann("2")] }); // loaded from the file
      st().setView({ magnification: 1.25 }); // fitted to the window
      st().setFilters({ analysis });
    });
    await page.tick(5000);
    eq(heard(), ["Opened a.ndpi. 2 annotations. H&E stain detected. Magnification 1.25 times."], "the loading steps aren't read one by one");
    await page.do(() => st().setView({ magnification: 1.26 }));
    await page.tick(5000);
    eq(heard(), [], "the zoom it mentioned isn't said again");
  });
});

test("announce: going through slides quickly: only the last one is summed up", async () => {
  await listening(async (page, heard) => {
    await open(page, "/r/a.ndpi");
    await page.tick(500);
    await open(page, "/r/b.ndpi");
    await page.tick(5000);
    eq(heard(), ["Opening a.ndpi…", "Opening b.ndpi…", "Opened b.ndpi. No annotations. Magnification 5 times."], "b");
    await open(page, "/r/c.ndpi");
    await page.tick(500);
    await page.do(() => st().setSlide({ path: null, info: null }));
    await page.tick(5000);
    eq(heard(), ["Opening c.ndpi…"], "closed again: no summary");
    await page.do(() => st().setSlide({ path: "/r/d.ndpi", loading: true }));
    await page.do(() => st().setSlide({ loading: false, error: "damaged" }));
    eq(heard(), ["Opening d.ndpi…", "! Could not open the slide: damaged"], "a slide that doesn't open: said at once");
    await page.do(() => st().setSlide({ loading: false }));
    eq(heard(), [], "and once");
    await open(page, "/r/a.ndpi");
    await page.tick(500);
    await open(page, "/r/a.ndpi");
    await page.tick(5000);
    eq(heard().filter((m) => m.startsWith("Opened")).length, 1, "the same slide opened twice in a row: one summary");
  });
});

test("announce: edits, undo and redo", async () => {
  await listening(async (page, heard) => {
    await opened(page, heard);
    await page.do(() => st().commit([ann("Q1")]));
    eq(heard(), ["Pin “Q1” added."], "added");
    await page.do(() => st().undo());
    await page.do(() => st().redo());
    eq(heard(), ["Undo. Pin “Q1” deleted.", "Redo. Pin “Q1” added."], "undo and redo say so");
    await page.do(() => st().commit([...st().annotations.items]));
    await page.do(() => st().select(["Q1"]));
    eq(heard(), [], "nothing changed: nothing said");
  });
});

test("announce: saving is heard once, a failure at once, and so is its end", async () => {
  await listening(async (page, heard) => {
    await opened(page, heard);
    const save = async (...steps: Parameters<ReturnType<typeof st>["setAnnotations"]>[0][]) => {
      for (const s of steps) await page.do(() => st().setAnnotations(s));
    };
    // the steps saveNow() in autosave.ts goes through
    const works = [{ save: "dirty" }, { save: "saving" }, { save: "saved", saveError: null }] as const;
    const fails = [{ save: "dirty" }, { save: "saving" }, { save: "error", saveError: "disk full" }] as const;
    await save(...works);
    eq(heard(), ["Annotations saved."], "the first save");
    await save(...works, ...works);
    eq(heard(), [], "later ones are quiet");
    await save(...fails);
    eq(heard(), ["! Annotations not saved: disk full"], "a failure interrupts");
    await save(...works);
    eq(heard(), ["Annotations saved again."], "and the student hears when their work is safe again");
    await save(...works);
    eq(heard(), [], "once");
    await save(...fails);
    heard();
    await opened(page, heard);
    await save(...works);
    eq(heard(), ["Annotations saved."], "on the next slide it starts afresh");
    await save({ save: "error", saveError: null });
    eq(heard(), ["! Annotations not saved: unknown error"], "no reason given");
  });
});

test("announce: zoom and rotation, once they settle", async () => {
  await listening(async (page, heard) => {
    await opened(page, heard);
    for (const magnification of [6, 8, 10]) {
      await page.do(() => st().setView({ magnification }));
      await page.tick(300);
    }
    eq(heard(), [], "still zooming");
    await page.tick(1000);
    eq(heard(), ["Magnification 10 times."], "where it ended");
    await page.do(() => st().setView({ magnification: 10.2 }));
    await page.tick(2000);
    eq(heard(), [], "a hair's breadth isn't worth it");
    await page.do(() => st().setView({ rotation: 30 }));
    await page.tick(200);
    await page.do(() => st().setView({ rotation: 90 }));
    await page.tick(200);
    eq(heard(), [], "still turning");
    await page.tick(1000);
    eq(heard(), ["Rotated to 90 degrees."], "where it ended");
  });
  await listening(async (page, heard) => {
    await opened(page, heard, { calibrated: false });
    await page.do(() => st().setView({ umPerScreenPx: 4 }));
    await page.tick(2000);
    eq(heard(), ["Zoom 25 percent."], "without a pixel size, in percent");
  });
});

test("announce: focal planes, time points, playing and other images", async () => {
  await listening(async (page, heard) => {
    const zPlanes = [0, 1].map((index) => ({ index, offsetNm: index * 1000, label: "" }));
    const timePoints = [0, 1, 2].map((index) => ({ index, seconds: index, label: `${index} s` }));
    await opened(page, heard, { zPlanes, timePoints, series: ["left", "right"], seriesIndex: 0, seriesKind: "Position" });
    await page.do(() => st().setView({ z: 1 }));
    await page.do(() => st().setView({ t: 1 }));
    eq(heard(), ["Focal plane 2 of 2, 1.0 micrometres.", "Time point 2 of 3, 1 second."], "stepping");
    await page.do(() => st().setView({ playing: true }));
    await page.do(() => st().setView({ t: 2 }));
    await page.do(() => st().setView({ t: 0 }));
    eq(heard(), ["Playing the time series."], "not every frame");
    await page.do(() => st().setView({ playing: false }));
    eq(heard(), ["Paused. Time point 1 of 3, 0 seconds."], "where it stopped");
    await page.do(() => st().setSlide({ info: { ...st().slide.info!, seriesIndex: 1 } }));
    eq(heard(), ["Position 2 of 2: right. 1,234,567 by 800 pixels, 0.25 micrometres per pixel, 2 focal planes, 3 time points."], "another image of the file");
    await page.do(() => st().setSlide({ info: { ...st().slide.info! } }));
    eq(heard(), [], "the same one");
  });
});

test("announce: stain analysis, notices and the overview map", async () => {
  await listening(async (page, heard) => {
    const map = (showNavigator: boolean) => page.do(() => useSettings.getState().setSection("viewer", { showNavigator }));
    await map(false);
    eq(heard(), [], "no slide open: the map isn't there");
    await opened(page, heard);
    await map(true);
    await map(false);
    await page.do(() => useSettings.getState().setSection("viewer", { animate: false }));
    eq(heard(), ["Overview map shown.", "Overview map hidden."], "the map");
    await page.do(() => st().setFilters({ analysis }));
    await page.do(() => st().setFilterParams({ gamma: 1.1 }));
    await page.do(() => st().setFilters({ analysis: null }));
    eq(heard(), ["Stain detected: H&E, 90 percent confidence."], "the stain, once");
    const auto = (p: object) => page.do(() => st().setFilters({ auto: { ...st().filters.auto, ...p } }));
    await auto({ status: "error", error: "no memory" });
    await auto({ stainType: "he" });
    eq(heard(), ["! Analysis failed: no memory"], "a failure, once");
    await page.do(() => useAnnUi.setState({ notice: "Saved in the app's folder", loadError: "Can't read the file" }));
    eq(heard(), ["Saved in the app's folder", "! Can't read the file"], "notices");
    await page.do(() => useAnnUi.setState({ hidden: ["x"] }));
    await page.do(() => useAnnUi.setState({ notice: null, loadError: null }));
    eq(heard(), [], "once");
  });
});

test("announce: going back to a slide doesn't announce its stain, or a failed analysis, as if it were new", async () => {
  await listening(async (page, heard) => {
    await opened(page, heard);
    await page.do(() => st().setFilters({ analysis }));
    await open(page, "/r/b.ndpi");
    await page.do(() => st().setFilters({ auto: { ...st().filters.auto, status: "error", error: "no memory" } }));
    await page.tick(5000);
    heard();
    await open(page, "/r/a.ndpi");
    await page.tick(5000);
    eq(heard(), ["Opening a.ndpi…", "Opened a.ndpi. No annotations. H&E stain detected. Magnification 5 times."], "the summary has it, once");
    await open(page, "/r/b.ndpi");
    await page.tick(5000);
    eq(heard(), ["Opening b.ndpi…", "Opened b.ndpi. No annotations. Magnification 5 times."], "the old failure isn't news");
  });
});

test("announce: nothing is said, or waits, once the window is gone", async () => {
  await listening(async (page, heard) => {
    await opened(page, heard);
    await page.do(() => st().setView({ magnification: 40, rotation: 90 }));
    await page.unmount();
    eq(page.timers(), 0, "no timers");
    st().commit([ann("x")]);
    useAnnUi.setState({ notice: "late" });
    useSettings.getState().setSection("viewer", { showNavigator: !useSettings.getState().s.viewer.showNavigator });
    await page.tick(5000);
    eq(heard(), [], "silence");
  });
  await listening(async (page) => {
    await open(page);
    await page.unmount();
    eq(page.timers(), 0, "nor for the summary of a slide that was just opened");
  });
});
