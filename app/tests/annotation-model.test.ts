// What a student does with annotations (lib/annotations.ts): what a click hits, what is measured, what one
// Undo takes back, links from the description, and what is painted where (screen and snapshot).
// The screen is a plain scale of 0.01 px per nm, so expected positions are simple arithmetic.
import { JSDOM } from "jsdom";
import { eq, near, ok, test } from "./harness";
import {
  addAnnotation,
  boundsNm,
  canvasLuma,
  defaultTitle,
  deleteAnnotations,
  duplicateTitles,
  EDGE_BLACK,
  EDGE_WHITE,
  followLink,
  handlesOf,
  hitTest,
  makeAnnotation,
  MAX_FREEHAND_HANDLES,
  measureText,
  moveBy,
  nudgeSelection,
  paintAnnotations,
  rectFrom,
  renameAnnotation,
  replaceAnnotation,
  requestJump,
  setDescription,
  toggleHidden,
  updateAnnotation,
  useAnnUi,
  type PaintOptions,
} from "../src/lib/annotations";
import { serializeNdpa } from "../src/lib/ndpa";
import { MARKERS, useSettings } from "../src/lib/settings";
import { useStore } from "../src/lib/store";
import type { Annotation, AnnotationKind } from "../src/lib/types";
import type { ViewerCoords } from "../src/lib/viewerContext";

// the app's serializer is the browser's; under Node use jsdom's
(globalThis as { XMLSerializer?: unknown }).XMLSerializer ??= new JSDOM("").window.XMLSerializer;

type P = { x: number; y: number };
const coords = {
  nmToScreen: (p: P) => ({ x: p.x / 100, y: p.y / 100 }),
  screenToNm: (p: P) => ({ x: p.x * 100, y: p.y * 100 }),
  screenPxPerNm: () => 0.01,
} as unknown as ViewerCoords;
/** screen px → nm */
const at = (...xy: [number, number][]): P[] => xy.map(([x, y]) => ({ x: x * 100, y: y * 100 }));
const mk = (kind: AnnotationKind, pts: P[], o: Partial<Parameters<typeof makeAnnotation>[2]> = {}) =>
  makeAnnotation(kind, pts, { color: "#00ff00", items: [], title: kind, ...o });

/** run with the annotation parts of the store (and the view-only state) put back afterwards */
function withStore(items: Annotation[], fn: () => void) {
  const before = useStore.getState().annotations, ui = useAnnUi.getState();
  useStore.getState().setAnnotations({ items, selection: [], undo: [], redo: [], save: "idle", description: "" });
  useAnnUi.setState({ hidden: [], revealed: [], showLinkOnly: false, jump: null });
  try {
    fn();
  } finally {
    useStore.setState({ annotations: before });
    useAnnUi.setState(ui, true);
  }
}
const ann = () => useStore.getState().annotations;

// ---------------------------------------------------------------- clicking

const hit = (list: Annotation[], x: number, y: number, o?: Parameters<typeof hitTest>[3]) => {
  const h = hitTest(coords, list, { x, y }, o);
  return h ? [h.id, h.part] : null;
};

test("hit testing: an outline is caught from 6 px on either side, and no further", () => {
  const box = mk("rectangle", rectFrom(...(at([200, 200], [400, 400]) as [P, P])));
  eq(hit([box], 300, 194), [box.id, "edge"], "6 px outside the top edge");
  eq(hit([box], 300, 193), null, "7 px outside: nothing");
  eq(hit([box], 300, 206), [box.id, "edge"], "6 px inside the edge");
  eq(hit([box], 300, 207), [box.id, "inside"], "7 px in: the inside");
  eq(hit([box], 200, 300), [box.id, "edge"], "the left edge (from the last corner back to the first)");
  eq(hit([box], 194, 194), null, "8.5 px off a corner");
  eq(hit([box], 300, 185, { tol: 20 }), [box.id, "edge"], "a wider reach when asked for (touch)");
  const circle = mk("circle", at([600, 100]), { radiusNm: 5000 }); // 50 px
  eq(hit([circle], 656, 100), [circle.id, "edge"], "circle: 6 px outside");
  eq(hit([circle], 657, 100), null, "circle: 7 px outside");
  eq(hit([circle], 600, 144), [circle.id, "edge"], "circle: 6 px inside its line");
  eq(hit([circle], 600, 143), [circle.id, "inside"], "circle: 7 px inside its line");
});

test("hit testing: open lines have no inside and no closing side", () => {
  const pts = at([100, 100], [300, 100], [300, 300]);
  const open = mk("freehand", pts, { closed: false }), closed = mk("freehand", pts);
  eq(hit([open], 200, 200), null, "open line: nothing between its two ends");
  eq(hit([closed], 200, 200), [closed.id, "edge"], "closed outline: that side is there");
  eq(hit([open], 270, 130), null, "open line: no inside");
  eq(hit([closed], 270, 130), [closed.id, "inside"], "closed outline: inside");
  eq(hit([open], 300, 200), [open.id, "edge"], "open line: its last stretch");
  const ruler = mk("ruler", at([100, 100], [300, 100]));
  eq(hit([ruler], 200, 105), [ruler.id, "edge"], "a ruler's line");
  eq(hit([ruler], 309, 100), null, "past a ruler's end");
  const dot = mk("freehand", at([50, 50]), { closed: false });
  eq([hit([dot], 58, 50), hit([dot], 59, 50)], [[dot.id, "edge"], null], "a one-point line: 8 px round the point");
});

test("hit testing: the notch of a U-shaped outline is outside it", () => {
  const u = mk("freehand", at([0, 0], [300, 0], [300, 300], [200, 300], [200, 100], [100, 100], [100, 300], [0, 300]));
  eq(hit([u], 150, 200), null, "in the notch");
  eq(hit([u], 50, 200), [u.id, "inside"], "left arm");
  eq(hit([u], 250, 200), [u.id, "inside"], "right arm");
  eq(hit([u], 150, 50), [u.id, "inside"], "the bottom of the U");
  eq(hit([u], 350, 200), null, "beside it");
  const slope = mk("freehand", at([100, 100], [500, 300], [100, 500])); // a triangle pointing right
  eq([hit([slope], 200, 250), hit([slope], 200, 130), hit([slope], 400, 280), hit([slope], 400, 200), hit([slope], 450, 400)], [[slope.id, "inside"], null, [slope.id, "inside"], null, null], "slanted sides: inside and outside of them");
});

test("hit testing: which annotation wins where several overlap", () => {
  const small = mk("circle", at([300, 300]), { radiusNm: 5000 });
  const big = mk("rectangle", rectFrom(...(at([200, 200], [400, 400]) as [P, P])));
  const top = mk("rectangle", rectFrom(...(at([200, 200], [400, 400]) as [P, P])));
  eq(hit([small, big], 350, 300), [small.id, "edge"], "an outline is caught even under another shape's inside");
  eq(hit([small, big], 300, 300), [big.id, "inside"], "inside both: the one drawn last");
  eq(hit([big, top], 300, 200), [top.id, "edge"], "two outlines: the one drawn last");
  eq(hit([big, top], 300, 200, { hidden: [top.id] }), [big.id, "edge"], "a hidden one lets the click through");
  eq(hit([big, top], 400, 400, { selection: [big.id] }), [big.id, "handle"], "the selected one's handle, even underneath");
  eq(hit([big], 400, 400, { selection: [big.id], hidden: [big.id] }), null, "a hidden one has no handles");
  eq([hit([big], 408, 400, { selection: [big.id] }), hit([big], 409, 400, { selection: [big.id] })], [[big.id, "handle"], null], "a handle is caught from 8 px");
});

test("hit testing: pins are caught by the head and the needle", () => {
  const pin = mk("pin", at([100, 100]));
  // push-pin of size 20: head at (112.4, 87.6), radius 6.8 + 3 px of slack
  eq(hit([pin], 122, 87.6), [pin.id, "edge"], "right side of the head");
  eq(hit([pin], 122.5, 87.6), null, "just past it");
  eq([hit([pin], 100, 106), hit([pin], 100, 107)], [[pin.id, "edge"], null], "6 px below the tip, not 7");
  // a flag of size 20: the middle of its cloth is at (106.2, 83.2)
  const flag = mk("pin", at([100, 100]), { pinStyle: "flag" });
  eq([hit([flag], 118, 83), hit([flag], 100, 95), hit([flag], 120, 83)], [[flag.id, "edge"], [flag.id, "edge"], null], "a flag: its cloth and its pole");
  const s = useSettings.getState();
  const a11y = s.s.a11y;
  s.setSection("a11y", { annotationScale: 2 });
  eq(hit([pin], 140, 75), [pin.id, "edge"], "drawn twice as large: caught where it is drawn");
  s.setSection("a11y", { annotationScale: a11y.annotationScale });
  eq(hit([pin], 140, 75), null, "…and not there at normal size");
});

test("handles: which shapes can be reshaped", () => {
  const pos = (a: Annotation) => handlesOf(coords, a).map(({ p }) => [p.x, p.y]);
  eq(pos(mk("ruler", at([1, 2], [30, 40]))), [[1, 2], [30, 40]], "ruler: both ends");
  eq(pos(mk("circle", at([60, 10]), { radiusNm: 1000 })), [[70, 10]], "circle: one, on its right");
  eq(pos(mk("pin", at([1, 2]))), [], "a pin has none (it is dragged)");
  eq(pos({ ...mk("ruler", at([1, 2], [30, 40])), kind: "other" }), [], "NDP.view shapes the app can't edit have none");
  const line = (n: number) => mk("freehand", at(...Array.from({ length: n }, (_, i) => [i * 10, i % 2] as [number, number])));
  eq([handlesOf(coords, line(MAX_FREEHAND_HANDLES)).length, handlesOf(coords, line(MAX_FREEHAND_HANDLES + 1)).length], [40, 0], "outlines up to 40 points");
});

// ---------------------------------------------------------------- making and measuring

test("new annotations: what is stored for each kind", () => {
  const flag = mk("pin", at([1, 1]), { pinStyle: "flag" });
  eq([flag.pinStyle, mk("pin", at([1, 1])).pinStyle ?? null, mk("circle", at([1, 1]), { pinStyle: "flag" }).pinStyle ?? null], ["flag", null, null], "only pins can be flags");
  const r = mk("rectangle", at([0, 0], [1, 0], [1, 1], [0, 1]), { closed: false });
  eq([r.closed, mk("freehand", at([0, 0])).closed, mk("freehand", at([0, 0]), { closed: false }).closed, mk("ruler", at([0, 0])).closed ?? null], [true, true, false, null], "rectangles are always closed, outlines unless drawn as a line");
  eq([mk("circle", at([1, 1]), { radiusNm: 70.6 }).radiusNm, mk("pin", at([1, 1]), { radiusNm: 5 }).radiusNm ?? null], [71, null], "a circle's radius in whole nm");
  eq([mk("circle", at([1, 1]), { color: "#123456" }).color, mk("pin", at([1, 1]), { color: "#1010f0" }).color], ["#123456", "#0000ff"], "shapes keep their colour, pins get the nearest NDP.view one");
  const xml = serializeNdpa(null, [mk("pin", at([1, 1]), { lens: 20, z: 3 })]);
  ok(xml.includes("<lens>20.000000</lens>") && xml.includes("<z>3</z>"), "the magnification and focus it was made at are saved");
});

test("default titles: count up per kind and skip names in use", () => {
  const list = [mk("pin", at([1, 1]), { title: "Q1" }), mk("ruler", at([1, 1], [2, 2]), { title: " PIN 2 " })];
  eq(defaultTitle("pin", list), "Pin 3", "Pin 2 is taken, whatever its case");
  eq(defaultTitle("circle", list), "Circle 1", "other kinds start at 1");
  const blank = [mk("pin", at([1, 1]), { title: "" }), mk("pin", at([1, 1]), { title: "  " }), mk("pin", at([1, 1]), { title: "a" })];
  eq([...duplicateTitles(blank)], [], "untitled annotations aren't duplicates of each other");
});

test("measurements: what each shape says", () => {
  eq(measureText({ kind: "circle", points: at([0, 0]), radiusNm: 1000 }), "3.14 µm² · ⌀ 2.00 µm", "circle of radius 1 µm: area π µm², diameter 2 µm");
  eq(measureText({ kind: "rectangle", points: rectFrom({ x: 0, y: 0 }, { x: 2000, y: 3000 }) }), "2.00 µm × 3.00 µm · 6.00 µm²", "rectangle: width × height and area");
  eq(measureText({ kind: "freehand", closed: false, points: [{ x: 0, y: 0 }, { x: 3000, y: 4000 }, { x: 3000, y: 10000 }] }), "11.0 µm", "open line: its length (5 + 6 µm)");
  eq(measureText({ kind: "freehand", points: [{ x: 0, y: 0 }, { x: 3000, y: 0 }, { x: 3000, y: 4000 }] }), "6.00 µm² · perimeter 12.0 µm", "3-4-5 triangle");
  eq(measureText({ kind: "freehand", points: at([0, 0], [1, 1]) }), null, "two points enclose nothing");
  eq(measureText({ kind: "ruler", points: at([0, 0]) }), null, "half a ruler");
  eq(measureText({ kind: "pin", points: at([0, 0]) }), null, "a pin");
  eq(measureText({ kind: "ruler", points: [{ x: 0, y: 0 }, { x: 1_234_000, y: 0 }] }, false), "1,234 px", "no scale on the slide: pixels");
  eq(measureText({ kind: "ruler", points: [{ x: 0, y: 0 }, { x: 100_000, y: 0 }] }, false), "100 px", "whole pixels from 100 up");
  eq(measureText({ kind: "circle", points: at([0, 0]), radiusNm: 1000 }, false), "3.1 px² · ⌀ 2.0 px", "circle in pixels");
  eq(boundsNm({ points: [{ x: 100, y: 900 }, { x: -50, y: 20 }], radiusNm: 10 }), { x0: -60, y0: 10, x1: 110, y1: 910 }, "the area to show when jumping to it");
  eq(boundsNm({ points: [{ x: 5, y: 6 }] }), { x0: 5, y0: 6, x1: 5, y1: 6 }, "a pin is a point");
});

// ---------------------------------------------------------------- edits

test("edits: each change is one undo step, and changes that do nothing are none", () => {
  const a = mk("pin", at([1, 1]), { title: "Q1" }), b = mk("circle", at([5, 5]), { radiusNm: 100 });
  withStore([a, b], () => {
    updateAnnotation("nope", { title: "x" });
    updateAnnotation(a.id, { title: "Q1" });
    deleteAnnotations([]);
    deleteAnnotations(["nope"]);
    eq([ann().undo.length, ann().save], [0, "idle"], "nothing changed: nothing to undo or save");
    renameAnnotation(a.id, "  Q2 ");
    eq(ann().items.map((x) => x.title), ["Q2", "circle"], "renamed, spaces trimmed, only that one");
    updateAnnotation(a.id, { color: "#ee1010" });
    updateAnnotation(b.id, { color: "#ee1010" });
    eq(ann().items.map((x) => x.color), ["#ff0000", "#ee1010"], "a pin snaps to NDP.view's red, a shape keeps the exact colour");
    replaceAnnotation(moveBy(b, 100, 0));
    eq(ann().items.map((x) => x.points[0].x), [100, 600], "a dragged shape replaces the old one in its place");
    eq([ann().undo.length, ann().save], [4, "dirty"], "four changes, four steps, to be saved");
    const c = mk("pin", at([9, 9]));
    useStore.getState().select([a.id]);
    addAnnotation(c, false);
    eq([ann().items.map((x) => x.id), ann().selection], [[a.id, b.id, c.id], [a.id]], "added at the end; the selection stays when asked");
    deleteAnnotations([a.id, c.id]);
    eq(ann().items.map((x) => x.id), [b.id], "several deleted together");
    useStore.getState().undo();
    eq(ann().items.length, 3, "…and back with one Undo");
  });
});

test("edits: nudging only shapes that can't move isn't an undo step", () => {
  const arrow: Annotation = { ...mk("ruler", at([0, 0], [5, 5])), kind: "other" }, pin = mk("pin", at([1, 1]));
  withStore([arrow, pin], () => {
    useStore.getState().select([arrow.id]);
    ok(!nudgeSelection(100, 0), "nothing moved");
    eq(ann().undo.length, 0, "no step");
    useStore.getState().select([arrow.id, pin.id]);
    ok(nudgeSelection(0, 100), "moving down only is a move");
    eq(ann().items.map((x) => x.points[0]), [{ x: 0, y: 0 }, { x: 100, y: 200 }], "only the pin moved");
    ok(nudgeSelection(100, 0), "so is moving right only");
  });
});

test("description: an edit marks the file for saving; the same text doesn't", () => {
  withStore([], () => {
    setDescription("");
    eq(ann().save, "idle", "unchanged");
    setDescription("# Kidney");
    eq([ann().description, ann().save, ann().undo.length], ["# Kidney", "dirty", 0], "changed: to be saved, not an annotation undo step");
  });
});

test("description links: show the annotation while it is selected", () => {
  const open = mk("pin", at([1, 1])), hid1 = { ...mk("pin", at([2, 2])), linkOnly: true }, hid2 = { ...mk("pin", at([3, 3])), linkOnly: true };
  withStore([open, hid1, hid2], () => {
    const ui = () => useAnnUi.getState();
    followLink("deleted");
    eq([ui().jump, ann().selection], [null, []], "a link to a deleted annotation does nothing");
    followLink(hid1.id);
    eq([ui().revealed, ann().selection, ui().jump?.id], [[hid1.id], [hid1.id], hid1.id], "link-only: revealed, selected and shown");
    followLink(hid2.id);
    eq(ui().revealed, [hid2.id], "the next link hides the one before");
    useStore.getState().select([hid2.id, open.id]);
    eq(ui().revealed, [hid2.id], "still selected with another: still shown");
    useStore.getState().select([open.id]);
    eq(ui().revealed, [], "no longer selected: hidden again");
    followLink(open.id);
    eq([ui().revealed, ann().selection], [[], [open.id]], "an ordinary annotation has nothing to reveal");
    const n = ui().jump!.nonce;
    requestJump(open.id);
    ok(ui().jump!.nonce > n, "following the same link again moves the view again");
    toggleHidden(open.id);
    toggleHidden(hid1.id);
    toggleHidden(open.id);
    eq(ui().hidden, [hid1.id], "the eye button hides and shows one at a time");
  });
});

// ---------------------------------------------------------------- painting

interface Op {
  op: "stroke" | "fill" | "text";
  path: number[][];
  style: string;
  width: number;
  text?: string;
}
/** a 2D context that writes down what is drawn, in screen px × the canvas scale */
function recorder() {
  const ops: Op[] = [];
  const st = { strokeStyle: "" as unknown, fillStyle: "" as unknown, lineWidth: 1, font: "", k: 1 };
  const stack: (typeof st)[] = [];
  let path: number[][] = [];
  const add = (...v: number[]) => void path.push(v.map((x) => Math.round(x * st.k * 100) / 100));
  const ctx = {
    save: () => stack.push({ ...st }),
    restore: () => Object.assign(st, stack.pop()),
    scale: (x: number) => (st.k *= x),
    beginPath: () => (path = []),
    closePath: () => path.length && path.push(path[0]),
    moveTo: add,
    lineTo: add,
    quadraticCurveTo: (_a: number, _b: number, x: number, y: number) => add(x, y),
    arc: (x: number, y: number, r: number) => add(x, y, r),
    rect: (x: number, y: number, w: number, h: number) => add(x, y, w, h),
    stroke: () => ops.push({ op: "stroke", path: path.slice(), style: String(st.strokeStyle), width: st.lineWidth }),
    fill: () => ops.push({ op: "fill", path: path.slice(), style: String(st.fillStyle), width: 0 }),
    fillRect: () => {},
    fillText: (text: string, x: number, y: number) => ops.push({ op: "text", path: [[x * st.k, y * st.k]], style: "", width: 0, text }),
    measureText: (t: string) => ({ width: t.length * 6 }),
    createRadialGradient: () => {
      const stops: string[] = [];
      return { addColorStop: (_: number, c: string) => stops.push(c), toString: () => stops.join(",") };
    },
  };
  return { ops, depth: () => stack.length, ctx: Object.defineProperties(ctx, Object.fromEntries((["strokeStyle", "fillStyle", "lineWidth", "font"] as const).map((k) => [k, { get: () => st[k], set: (v) => Object.assign(st, { [k]: v }) }]))) as unknown as CanvasRenderingContext2D };
}
function paint(list: Annotation[], o: PaintOptions = {}) {
  const r = recorder();
  paintAnnotations(r.ctx, coords, list, { hidden: new Set(), calibrated: true, ...o });
  eq(r.depth(), 0, "the canvas state is put back");
  return { ops: r.ops, texts: r.ops.filter((x) => x.op === "text").map((x) => x.text), lines: (c: string) => r.ops.filter((x) => x.op === "stroke" && x.style === c) };
}
const LIME = "#00ff00", SELECTED = "#8cc8ff";

test("painting: shapes are drawn over the structure they mark, in their colour", () => {
  const pts = [[100, 100], [300, 100], [300, 300]] as [number, number][];
  eq(paint([mk("freehand", at(...pts))]).lines(LIME)[0].path, [...pts, pts[0]], "outline: through its points and closed");
  eq(paint([mk("freehand", at(...pts), { closed: false })]).lines(LIME)[0].path, pts, "open line: not closed");
  eq(paint([{ ...mk("ruler", at(...pts)), kind: "other" }]).lines(LIME)[0].path, pts, "an NDP.view shape the app doesn't know: not closed");
  eq(paint([mk("rectangle", at([0, 0], [9, 0], [9, 5], [0, 5]))]).lines(LIME)[0].path.length, 5, "rectangle: four sides");
  eq(paint([mk("circle", at([60, 70]), { radiusNm: 5000 })]).lines(LIME)[0].path, [[60, 70, 50]], "circle: centre and radius");
  const ruler = paint([mk("ruler", at([100, 100], [300, 100]))]).lines(LIME);
  eq(ruler.map((x) => x.path), [[[100, 100], [300, 100]], [[100, 106], [100, 94], [300, 106], [300, 94]]], "ruler: its line, and a 12 px tick across each end");
  const down = paint([mk("ruler", at([100, 100], [100, 300]))]).lines(LIME)[1].path;
  eq(down.map((p) => p[1]), [100, 100, 300, 300], "a vertical ruler: level ticks at its ends");
  eq(down.map((p) => p[0]).sort(), [106, 106, 94, 94], "…6 px to each side");
  const pair = paint([mk("circle", at([10, 10]), { radiusNm: 500 }), mk("circle", at([90, 90]), { radiusNm: 700 })]).lines(LIME);
  eq(pair.map((x) => x.path), [[[10, 10, 5]], [[90, 90, 7]]], "two shapes: each drawn once, not joined");
  eq(paint([mk("freehand", at([5, 6]))]).ops[0].path, [[5, 6, 4]], "a one-point line: a dot");
  eq(paint([mk("freehand", at(...pts))], { scale: 2 }).lines(LIME)[0].path[1], [600, 200], "a sharper canvas: everything scaled with it");
});

test("painting: what is left out", () => {
  const a = mk("pin", at([10, 10]), { title: "A" }), b = mk("pin", at([50, 50]), { title: "B" }), c = { ...mk("pin", at([90, 90]), { title: "C" }), linkOnly: true };
  eq(paint([a, b], { hidden: new Set([a.id]) }).texts, ["B"], "hidden ones");
  withStore([a, b, c], () => {
    useAnnUi.setState({ hidden: [b.id] });
    eq(paint([a, b, c], { hidden: undefined }).texts, ["A"], "without a list: the ones hidden in the panel, and link-only ones (snapshots)");
  });
  eq(paint([{ ...a, points: [] }]).ops, [], "one without a position");
  eq(paint([a, b], { showTitles: false }).ops.some((x) => x.op === "text"), false, "titles off");
  eq(paint([a, b], { editingId: a.id }).texts, ["B"], "the title being typed");
});

test("painting: labels say the title and the measurement, beside the annotation", () => {
  const ruler = mk("ruler", at([100, 100], [300, 100]), { title: "width" }); // 200 px = 20 µm
  const r = paint([ruler]);
  eq(r.texts, ["width", "20.0 µm"], "title and length");
  eq(paint([ruler], { showTitles: false }).texts, ["20.0 µm"], "titles off: still the length");
  eq(paint([ruler], { calibrated: false }).texts, ["width", "20.0 px"], "no scale on the slide: pixels");
  // the text starts 7 px into its label
  const x = (a: Annotation) => paint([a]).ops.find((o) => o.op === "text")!.path[0];
  near(x(ruler)[0], 200 + 10 + 7, 1e-9, "a ruler's label is by its middle");
  ok(x(ruler)[1] < 100, "…and above the line");
  near(x(mk("freehand", at([10, 10], [90, 40], [30, 80])))[0], 90 + 8 + 7, 1e-9, "an outline's is right of its rightmost point");
  // a circle of 30 px at (60, 60): on its upper right (0.71 · 30 = 21.3 px)
  near(x(mk("circle", at([60, 60]), { radiusNm: 3000 }))[0], 60 + 21.3 + 6 + 7, 1e-9, "a circle's starts just outside it");
  ok(x(mk("circle", at([60, 60]), { radiusNm: 3000 }))[1] < 60, "…at its top right");
  const lines = r.ops.filter((o) => o.op === "text").map((o) => o.path[0][1]);
  eq(lines[1] - lines[0], 16, "the measurement is on the line below the title");
  const before = useStore.getState().slide;
  try {
    useStore.getState().setSlide({ info: { calibrated: false } as never });
    eq(paint([ruler], { calibrated: undefined }).texts, ["width", "20.0 px"], "without being told: as the open slide is");
    useStore.getState().setSlide({ info: null });
    eq(paint([ruler], { calibrated: undefined }).texts, ["width", "20.0 µm"], "no slide open: in µm");
  } finally {
    useStore.setState({ slide: before });
  }
  near(x(mk("pin", at([100, 100])))[0], 112.4 + 6.8 + 4 + 7, 1e-9, "a pin's is right of its head");
  const over = mk("pin", at([105, 95]));
  const ops = paint([ruler, over]).ops;
  ok(ops.findIndex((o) => o.op === "text") > ops.map((o) => o.op).lastIndexOf("stroke"), "labels are drawn after every shape, so none is covered");
});

test("painting: the selected shape is blue with handles, and its inside is tinted", () => {
  const box = mk("rectangle", at([10, 10], [50, 10], [50, 40], [10, 40]));
  const sel = paint([box], { selection: new Set([box.id]) });
  eq([sel.lines(SELECTED).length, sel.lines(LIME).length], [1, 0], "blue instead of its own colour");
  eq(sel.ops.filter((o) => o.op === "fill" && o.style === "#fff").map((o) => o.path[0].slice(0, 2)), [[6, 6], [46, 6], [46, 36], [6, 36]], "a square centred on each corner");
  eq(sel.ops[0].style, "#00ff0022", "the tint is its own colour, see-through");
  eq(paint([box]).ops.filter((o) => o.op === "fill" && o.style.startsWith("#")).length, 0, "not selected: neither");
  const round = mk("circle", at([10, 10]), { radiusNm: 500 });
  eq([paint([round], { selection: new Set([round.id]) }).ops[0].style, paint([round]).ops.some((o) => o.style === "#00ff0022")], ["#00ff0022", false], "a circle the same");
  const line = mk("freehand", at([10, 10], [50, 10], [50, 40]), { closed: false });
  ok(!paint([line], { selection: new Set([line.id]) }).ops.some((o) => o.style === "#00ff0022"), "an open line has no inside to tint");
});

test("painting: every pin look points exactly at its place, in the pin's colour", () => {
  const { s, setSection } = useSettings.getState();
  const before = s.annotations;
  const pin = mk("pin", at([100, 200]), { color: "#ff0000", title: "Q" });
  try {
    for (const [look, name] of MARKERS) {
      setSection("annotations", { pinLook: look });
      const { ops } = paint([pin]);
      const xy = ops.filter((o) => o.op !== "text").flatMap((o) => o.path);
      if (look === "bullseye") ok(ops.some((o) => o.op === "fill" && o.path.length === 1 && o.path[0][0] === 100 && o.path[0][1] === 200), `${name}: a dot on the point`);
      else if (look === "crosshair") {
        const arms = ops.filter((o) => o.style === "#ff0000")[0].path;
        near(arms.reduce((t, p) => t + p[0], 0) / arms.length, 100, 0.01, `${name}: arms all round the point (x)`);
        near(arms.reduce((t, p) => t + p[1], 0) / arms.length, 200, 0.01, `${name}: arms all round the point (y)`);
        ok(arms.every((p) => Math.hypot(p[0] - 100, p[1] - 200) > 5), `${name}: open in the middle`);
      } else {
        const lowest = xy.reduce((m, p) => (p[1] + (p[2] ?? 0) > m[1] + (m[2] ?? 0) ? p : m));
        eq(lowest, [100, 200], `${name}: its lowest point is the place itself`);
      }
      ok(ops.some((o) => o.style.includes("#ff0000")), `${name}: red`);
      const picked = paint([pin], { selection: new Set([pin.id]) });
      ok(picked.lines(SELECTED).length > 0 && !paint([pin]).lines(SELECTED).length, `${name}: a blue band only while selected`);
      ok(picked.ops.some((o) => o.style.includes("#ff0000")), `${name}: …and it keeps its colour`);
    }
    setSection("annotations", { pinLook: "pushpin", flagLook: "arrow" });
    const same = (a: Annotation) => paint([a]).ops.map((o) => o.path);
    const flag = { ...pin, pinStyle: "flag" as const };
    ok(JSON.stringify(same(flag)) !== JSON.stringify(same(pin)), "flags have their own look");
  } finally {
    setSection("annotations", { pinLook: before.pinLook, flagLook: before.flagLook });
  }
});

test("painting: the pin's edge follows its setting and the slide under it", () => {
  const { s, setSection } = useSettings.getState();
  const before = s.annotations;
  const pin = mk("pin", at([100, 200]));
  const edge = (o: PaintOptions = {}) => [EDGE_WHITE, EDGE_BLACK].filter((c) => paint([pin], o).lines(c).length);
  try {
    eq(edge(), [EDGE_WHITE], "adaptive, brightness unknown: white");
    const boxes: number[][] = [];
    eq(edge({ bgLuma: (...b) => (boxes.push(b), 0.9) }), [EDGE_BLACK], "adaptive on a pale slide: black");
    eq(boxes[0].map((v) => Math.round(v * 10) / 10), [100, 180.8, 119.2, 200], "judged from the part of the slide the icon covers");
    eq(edge({ bgLuma: () => 0.3 }), [EDGE_WHITE], "adaptive on a dark slide: white");
    setSection("annotations", { pinEdgeColor: "black" });
    eq(edge({ bgLuma: () => 0.1 }), [EDGE_BLACK], "always black");
    setSection("annotations", { pinEdge: 0 });
    eq(edge(), [], "no edge");
  } finally {
    setSection("annotations", { pinEdge: before.pinEdge, pinEdgeColor: before.pinEdgeColor });
  }
});

test("painting: colour-blind-safe display adds the colour's name and a white outline", () => {
  const { s, setSection } = useSettings.getState();
  const before = s.a11y;
  const list = [mk("pin", at([10, 10]), { title: "Q1" }), mk("ruler", at([100, 100], [300, 100]), { title: "" })];
  const white = (l: Annotation[]) => paint(l).ops.filter((o) => o.style === "rgba(255,255,255,0.95)").length;
  const plain = list.map((a) => white([a]));
  try {
    setSection("a11y", { colorBlindSafe: true });
    eq(paint(list).texts, ["Q1", "green", "20.0 µm · green"], "names in the labels");
    ok(list.every((a, i) => white([a]) > plain[i]), "and a white outline round each");
  } finally {
    setSection("a11y", { colorBlindSafe: before.colorBlindSafe });
  }
});

test("adaptive edge: the brightness is read from the right part of the picture", () => {
  const calls: number[][] = [];
  const src = { canvas: { width: 100, height: 80 }, getImageData: (...a: number[]) => (calls.push(a), { data: [255, 255, 255, 255] }) } as unknown as CanvasRenderingContext2D;
  const luma = canvasLuma(src, 2, 10, 5);
  near(luma(20, 15, 30.2, 25)!, 1, 1e-9, "white");
  eq(calls[0], [20, 20, 21, 20], "(screen − origin) × scale, rounded outwards");
  luma(0, 0, 200, 200);
  eq(calls[1], [0, 0, 100, 80], "kept inside the picture");
  eq([luma(70, 5, 80, 15), luma(20, 60, 30, 70)], [null, null], "beside it: unknown");
  let reads = 0;
  const locked = canvasLuma({ canvas: { width: 9, height: 9 }, getImageData: () => (reads++, (() => { throw new Error("tainted"); })()) } as unknown as CanvasRenderingContext2D, 1);
  eq([locked(0, 0, 5, 5), locked(0, 0, 5, 5), reads], [null, null, 1], "a picture the browser won't let us read: unknown, asked once");
});
