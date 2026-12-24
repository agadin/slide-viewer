// The shared store (lib/store.ts): undo and redo, what opening another slide resets, choosing between the images
// of one file, and what must be saved first. Plus the small helpers behind it: measurements, description
// links, the question about two annotation files, the ZIP writer's limits.
import { eq, ok, test } from "./harness";
import { platform } from "../src/lib/backend";
import { answerCopies, askWhichCopy, newerCopy, useCopies, type CopiesQuestion } from "../src/lib/copies";
import { linkMarkdown, linkTarget } from "../src/lib/description";
import { area, centre, fmtArea, fmtLength, measureLabel, perimeter } from "../src/lib/measure";
import { isTilted, useStore } from "../src/lib/store";
import { DEFAULT_FILTERS, type Annotation, type SlideInfo } from "../src/lib/types";
import { zipStore } from "../src/lib/zip";

const st = () => useStore.getState();
const pin = (id: string, ndpaId: number | null = null): Annotation => ({ id, ndpaId, kind: "pin", title: id, details: "", color: "#00ff00", points: [{ x: 0, y: 0 }] });
const ids = () => st().annotations.items.map((a) => a.id);
const tick = () => new Promise((r) => setTimeout(r, 0));

/** the store is put back afterwards; `openSlide` calls wait until the test lets them finish */
async function withSlides(fn: (h: { opened: string[]; closed: number[]; finish: (key: string, error?: string) => Promise<void> }) => Promise<void>) {
  const before = st();
  const { openSlide, closeSlide } = platform;
  const waiting = new Map<string, (error?: string) => void>();
  const h = {
    opened: [] as string[],
    closed: [] as number[],
    finish: async (key: string, error?: string) => {
      waiting.get(key)!(error);
      waiting.delete(key);
      await tick();
    },
  };
  let next = 100;
  platform.openSlide = (path, series = 0) =>
    new Promise((done, fail) => {
      const key = `${path}#${series}`;
      h.opened.push(key);
      const timePoints = Array.from({ length: series === 1 ? 2 : 5 }, (_, index) => ({ index, seconds: null, label: "" }));
      waiting.set(key, (e) => (e ? fail(new Error(e)) : done({ id: ++next, path, seriesIndex: series, timePoints } as unknown as SlideInfo)));
    });
  platform.closeSlide = async (id) => (h.closed.push(id), true);
  try {
    await fn(h);
    const end = st().closeSlide();
    await end;
  } finally {
    platform.openSlide = openSlide;
    platform.closeSlide = closeSlide;
    useStore.setState(before, true);
  }
}
const open = async (h: { finish: (k: string) => Promise<void> }, path: string) => {
  const p = st().openSlide(path);
  await tick();
  await h.finish(`${path}#0`);
  await p;
};

// ---------------------------------------------------------------- undo

test("undo: steps back and forward one at a time, and a new edit drops what was undone", async () => {
  await withSlides(async () => {
    st().setAnnotations({ items: [], undo: [], redo: [], save: "idle" });
    st().undo();
    st().redo();
    eq([ids(), st().annotations.save], [[], "idle"], "nothing to undo or redo: nothing changes, nothing to save");
    for (const n of [1, 2, 3]) st().commit(Array.from({ length: n }, (_, i) => pin(String(i))));
    st().setAnnotations({ save: "saved" });
    st().undo();
    eq([ids(), st().annotations.save], [["0", "1"], "dirty"], "one step back, and the file has to be saved again");
    st().undo();
    st().undo();
    eq(ids(), [], "back to the start");
    st().setAnnotations({ save: "saved" });
    st().redo();
    eq([ids(), st().annotations.save], [["0"], "dirty"], "one step forward, saved again too");
    st().redo();
    eq(ids(), ["0", "1"], "and another");
    st().undo();
    st().undo();
    eq(ids(), [], "undone again, both");
    st().redo();
    st().redo();
    st().commit([pin("new")]);
    st().redo();
    eq(ids(), ["new"], "after a new edit there is nothing to redo");
    st().undo();
    eq(ids(), ["0", "1"], "…and Undo goes to just before it");
  });
});

test("undo: keeps the last 200 edits", async () => {
  await withSlides(async () => {
    st().setAnnotations({ items: [pin("0")], undo: [], redo: [] });
    for (let i = 1; i <= 205; i++) st().commit([pin(String(i))]);
    let n = 0;
    while (st().annotations.undo.length) {
      st().undo();
      n++;
    }
    eq([n, ids()], [200, ["5"]], "200 steps back from the 205th edit");
  });
});

// ---------------------------------------------------------------- opening slides

test("opening another slide: starts clean, but keeps the chosen tool and the adjustments", async () => {
  await withSlides(async (h) => {
    await open(h, "/a.ndpi");
    const nonce = st().slide.openNonce;
    st().setTool("pin");
    st().commit([pin("a")]);
    st().setAnnotations({ description: "about A" });
    st().setView({ rotation: 90, z: 2, tiltX: 10 });
    st().setFilterParams({ gamma: 2 });
    const p = st().openSlide("/b.ndpi");
    await tick();
    eq([st().slide.path, st().slide.info, st().slide.loading], ["/b.ndpi", null, true], "loading");
    const a = st().annotations;
    eq([a.items, a.undo, a.description, a.save, a.tool], [[], [], "", "idle", "pin"], "nothing of the last slide's annotations is left; the tool stays");
    eq([st().view.rotation, st().view.z, isTilted(st().view)], [0, 0, false], "upright, in the first plane");
    eq(st().filters.params.gamma, 2, "adjustments are not reset here");
    await h.finish("/b.ndpi#0");
    await p;
    eq([st().slide.info?.path, st().slide.loading, st().slide.openNonce], ["/b.ndpi", false, nonce + 1], "open");
    eq(h.closed.length, 1, "the last slide's file is closed");
    st().setFilters({ params: DEFAULT_FILTERS });
  });
});

test("opening a slide: edits are saved first, and a failed save doesn't block it", async () => {
  await withSlides(async (h) => {
    await open(h, "/a.ndpi");
    const order: string[] = [];
    let saved!: () => void;
    const { error } = console;
    console.error = () => {};
    st().registerFlush("test-ok", () => new Promise((r) => (saved = () => (order.push(`saved ${st().slide.path}`), r()))));
    st().registerFlush("test-bad", () => Promise.reject(new Error("disk full")));
    const p = st().openSlide("/b.ndpi");
    await tick();
    eq([st().slide.path, h.opened.length], ["/a.ndpi", 1], "waits for the save");
    saved();
    await tick();
    await h.finish("/b.ndpi#0");
    await p;
    eq(order, ["saved /a.ndpi"], "saved while its slide was still the open one");
    st().registerFlush("test-ok", null);
    st().registerFlush("test-bad", null);
    ok(!("test-ok" in st().flushers), "no longer asked");
    console.error = error;
  });
});

test("opening a slide that can't be read says why", async () => {
  await withSlides(async (h) => {
    const p = st().openSlide("/bad.ndpi");
    await tick();
    await h.finish("/bad.ndpi#0", "not a slide");
    await p;
    eq([st().slide.loading, st().slide.info, st().slide.error], [false, null, "Error: not a slide"], "stopped, with the reason");
    const slow = st().openSlide("/slow.ndpi");
    await tick();
    const next = open(h, "/next.ndpi");
    await next;
    await h.finish("/slow.ndpi#0", "gone");
    await slow;
    eq([st().slide.info?.path, st().slide.error], ["/next.ndpi", null], "a failure of a slide left behind isn't shown on this one");
  });
});

test("another image of the same file: keeps the annotations and the rotation", async () => {
  await withSlides(async (h) => {
    await open(h, "/m.lif");
    const nonce = st().slide.openNonce, first = st().slide.info!.id;
    st().commit([pin("a")]);
    st().setView({ rotation: 90, z: 3, t: 4, playing: true });
    st().setFilters({ analysis: { stainType: "he" } as never, auto: { ...st().filters.auto, status: "done" } });
    const p = st().openSlide("/m.lif", 1);
    await tick();
    ok(st().slide.loading && st().slide.info?.id === first, "the first image stays on screen while the other opens");
    await h.finish("/m.lif#1");
    await p;
    eq([st().slide.info?.seriesIndex, st().slide.loading, st().slide.openNonce], [1, false, nonce], "shown, without counting as a new file");
    eq([ids(), st().annotations.undo.length], [["a"], 1], "annotations and Undo are kept");
    eq([st().view.rotation, st().view.z, st().view.t, st().view.playing], [90, 0, 1, false], "rotation kept; first plane; the last time point it has; stopped");
    eq([st().filters.analysis, st().filters.auto.status], [null, "idle"], "the first image's stain analysis isn't used for this one");
    eq(h.closed, [first], "the first image is closed");
    const bad = st().openSlide("/m.lif", 2);
    await tick();
    await h.finish("/m.lif#2", "damaged");
    await bad;
    eq([st().slide.info?.seriesIndex, st().slide.loading, st().ui.toast?.text], [1, false, "Error: damaged"], "one that can't be read: the image before stays, with a message");
    eq(h.closed.length, 1, "…and stays open");
  });
});

test("two images picked quickly: the last one picked is shown, whichever opens first", async () => {
  await withSlides(async (h) => {
    await open(h, "/m.lif");
    const p1 = st().openSlide("/m.lif", 1), p2 = st().openSlide("/m.lif", 2);
    await tick();
    await h.finish("/m.lif#2");
    await h.finish("/m.lif#1");
    await Promise.all([p1, p2]);
    eq([st().slide.info?.seriesIndex, st().slide.loading], [2, false], "the slower first choice doesn't replace it");
    eq(h.closed.length, 2, "the two others are closed");
    ok(!h.closed.includes(st().slide.info!.id), "the shown one is not");
    const p3 = st().openSlide("/m.lif", 1), p4 = st().openSlide("/m.lif", 3);
    await tick();
    await h.finish("/m.lif#1", "damaged");
    ok(st().slide.loading, "the earlier choice failing doesn't end the wait");
    await h.finish("/m.lif#3");
    await Promise.all([p3, p4]);
    eq(st().slide.info?.seriesIndex, 3, "the last choice is shown");
  });
});

test("the same image picked twice quickly: the backend's one copy of it stays open", async () => {
  await withSlides(async (h) => {
    await open(h, "/m.lif");
    // the backend gives an image that is already open the same id again
    const done: (() => void)[] = [];
    platform.openSlide = (path, series = 0) => new Promise((ok) => done.push(() => ok({ id: 500, path, seriesIndex: series, timePoints: [] } as unknown as SlideInfo)));
    const p1 = st().openSlide("/m.lif", 1), p2 = st().openSlide("/m.lif", 1);
    await tick();
    done[0]();
    await p1;
    eq(h.closed, [], "nothing is closed while the second open is on its way");
    done[1]();
    await p2;
    eq([st().slide.info?.id, st().slide.loading], [500, false], "it is shown");
    eq([h.closed.length, h.closed.includes(500)], [1, false], "only the first image was closed");
  });
});

test("closing the slide leaves nothing open", async () => {
  await withSlides(async (h) => {
    await open(h, "/a.ndpi");
    st().setTool("ruler");
    st().commit([pin("a")]);
    const nonce = st().slide.openNonce;
    await st().closeSlide();
    eq([st().slide.path, st().slide.info, ids(), st().annotations.undo.length, st().annotations.tool, st().slide.openNonce], [null, null, [], 0, "ruler", nonce], "empty, with the same tool");
    eq(h.closed.length, 1, "its file is closed");
  });
});

test("tilt: a slide tipped either way counts as tilted", () => {
  eq([{ tiltX: 0, tiltY: 0 }, { tiltX: 1, tiltY: 0 }, { tiltX: 0, tiltY: -1 }, { tiltX: 0.05, tiltY: -0.05 }].map(isTilted), [false, true, true, false], "annotations can't be placed on a tilted slide");
});

// ---------------------------------------------------------------- measuring

test("measure: lengths and areas in the units people read", () => {
  eq([8400, 9994, 10_000, 99_940, 100_000, 245_400, 999_400].map(fmtLength), ["8.40 µm", "9.99 µm", "10.0 µm", "99.9 µm", "100 µm", "245 µm", "999 µm"], "µm");
  eq([1e6, 1.24e6, 25e6, 1234e6].map(fmtLength), ["1.00 mm", "1.24 mm", "25.0 mm", "1,234 mm"], "mm from 1000 µm");
  eq([5.2e6, 520e6, 99_999e6].map(fmtArea), ["5.20 µm²", "520 µm²", "99,999 µm²"], "µm²");
  eq([1e11, 2.5e12].map(fmtArea), ["0.10 mm²", "2.50 mm²"], "mm² from 100,000 µm²");
});

test("measure: outlines", () => {
  const L = [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 1 }, { x: 1, y: 1 }, { x: 1, y: 3 }, { x: 0, y: 3 }];
  eq([area(L), area([...L].reverse()), perimeter(L)], [6, 6, 14], "an L shape: 4×1 + 1×2, drawn either way round; sides add up to 14");
  eq(centre([{ x: 0, y: 0 }, { x: 4, y: 2 }]), { x: 2, y: 1 }, "middle");
  eq(measureLabel({ kind: "line", pts: [{ x: 0, y: 0 }, { x: 3000, y: 4000 }] }), "5.00 µm", "a line");
  eq(measureLabel({ kind: "area", pts: [{ x: 0, y: 0 }, { x: 3000, y: 0 }, { x: 3000, y: 4000 }] }), "6.00 µm² · perimeter 12.0 µm", "an outline");
});

// ---------------------------------------------------------------- small helpers

test("description links: the words are kept readable, and a link finds its annotation", () => {
  const a = { title: " Glom ", kind: "pin" as const, ndpaId: 4 };
  eq(linkMarkdown("", a), "[Glom](#ann:4)", "a title with spaces round it");
  eq(linkMarkdown("two\n  lines ", a), "[two lines](#ann:4)", "words selected over two lines");
  eq(linkMarkdown("", { ...a, title: " ", pinStyle: "flag" }), "[Flag](#ann:4)", "an untitled flag");
  const list = [pin("a", 1), pin("b", 2), pin("c")];
  eq([linkTarget("#ann:2", list)?.id, linkTarget("#ann:9", list), linkTarget("https://x.org", list)], ["b", null, null], "found; deleted; a web link");
});

test("two annotation files: the question, its answer, and which is newer", async () => {
  const copy = (modifiedMs: number | null) => ({ count: 1, hasDescription: false, modifiedMs });
  const q = (s: number | null, a: number | null): CopiesQuestion => ({ slidePath: "/a", slide: copy(s), app: copy(a) });
  eq([newerCopy(q(2, 1)), newerCopy(q(1, 2)), newerCopy(q(1, 1)), newerCopy(q(null, null)), newerCopy(q(5, null)), newerCopy(q(null, 5))], ["slide", "app", "app", "app", "slide", "app"], "the later one; the app's when that isn't known");
  const first = askWhichCopy(q(1, 2));
  eq(useCopies.getState().pending?.slidePath, "/a", "asked");
  const second = askWhichCopy({ ...q(1, 2), slidePath: "/b" });
  eq([await first, useCopies.getState().pending?.slidePath], [null, "/b"], "a question about the next slide drops the first");
  answerCopies("slide");
  eq([await second, useCopies.getState().pending], ["slide", null], "answered, and the question is gone");
  answerCopies("app"); // a second click on a button does nothing
  eq(useCopies.getState().pending, null, "nothing left to answer");
});

test("zip: dates outside what a ZIP can hold, and names that are too long", () => {
  const date = (d: Date) => {
    const v = new DataView(zipStore([{ name: "a", data: "" }], d).buffer);
    const x = v.getUint16(12, true);
    return [1980 + (x >> 9), (x >> 5) & 15, x & 31];
  };
  eq(date(new Date(2026, 0, 31)), [2026, 1, 31], "31 January");
  eq(date(new Date(1970, 5, 2)), [1980, 6, 2], "a clock set before 1980");
  const long = (n: number) => {
    try {
      return zipStore([{ name: "x".repeat(n), data: "" }]).length;
    } catch (e) {
      return String(e);
    }
  };
  eq(long(65535), 30 + 46 + 22 + 2 * 65535, "the longest name fits");
  ok(/too long/.test(String(long(65536))), "a longer one is refused, not written wrongly");
});
