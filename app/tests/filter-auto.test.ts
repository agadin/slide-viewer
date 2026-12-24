// The Auto buttons in Adjust (lib/filters/auto.ts) and their Undo (lib/filters/history.ts), on a small made-up H&E overview.
import { act, createElement } from "react";
import { JSDOM } from "jsdom";
import { eq, ok, test } from "./harness";
import { platform } from "../src/lib/backend";
import { autoLevels, detectStain, ensureAnalysis, estimateVectors, normalise, OVERVIEW_PX, runAutoOnOpen } from "../src/lib/filters/auto";
import { undoAdjustment, useAdjustmentUndoCount } from "../src/lib/filters/history";
import { REF_VECTORS } from "../src/lib/filters/math";
import { useStore } from "../src/lib/store";
import { DEFAULT_FILTERS, T_STRIDE, type SlideInfo } from "../src/lib/types";

const st = () => useStore.getState();
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const W = 100, H = 80;

/** glass at 240 with a block of tissue: pixels of mostly haematoxylin or mostly the second stain */
function overview(vectors: number[][] | null) {
  const px = new Uint8Array(W * H * 4).fill(240);
  for (let i = 0; i < W * H; i++) {
    px[i * 4 + 3] = 255;
    const x = i % W;
    if (!vectors || x < 25 || x >= 75) continue;
    const strong = 0.3 + ((i * 7) % 11) / 9, c = i % 2 ? [strong, 0.25] : [0.25, strong];
    for (let k = 0; k < 3; k++) px[i * 4 + k] = Math.round(240 * Math.exp(-vectors[0][k] * c[0] - vectors[1][k] * c[1]));
  }
  return px;
}
const HE = overview(REF_VECTORS.he), DAB = overview(REF_VECTORS.hdab), BLANK = overview(null);

type Call = { id: number; maxPx: number; z: number; done: (px?: Uint8Array | Error) => Promise<void> };
/** an open slide whose overview is `px` (null: the test answers each request itself); everything is put back afterwards */
async function withSlide(px: Uint8Array | null, fn: (calls: Call[]) => Promise<void>) {
  const before = st(), { slideOverview } = platform;
  const calls: Call[] = [];
  platform.slideOverview = (id, maxPx, z = 0) =>
    new Promise((ok_, fail) => {
      const done = async (r: Uint8Array | Error = HE) => {
        if (r instanceof Error) fail(r);
        else ok_(r);
        await tick(5);
      };
      calls.push({ id, maxPx, z, done });
      if (px) void done(px);
    });
  st().setSlide({ path: "/auto.ndpi", info: { id: 1, path: "/auto.ndpi", width: W, height: H } as SlideInfo });
  st().setView({ z: 0, t: 0 });
  st().setFilters({ params: DEFAULT_FILTERS, analysis: null, auto: { status: "idle", error: null, stainType: null, confidence: 0, vectors: null } });
  st().setUi({ toast: null });
  try {
    await fn(calls);
  } finally {
    platform.slideOverview = slideOverview;
    useStore.setState(before, true);
  }
}
const P = () => st().filters.params;
const toast = () => st().ui.toast;

test("auto: one analysis serves every button", async () => {
  await withSlide(HE, async (calls) => {
    await Promise.all([autoLevels(), detectStain()]);
    eq(calls.map((c) => [c.id, c.maxPx, c.z]), [[1, OVERVIEW_PX, 0]], "the overview is read once");
    eq([st().filters.auto.status, st().filters.auto.stainType, st().filters.auto.error], ["done", "he", null], "the panel shows the result");
    ok(P().levels !== null && Math.abs(P().levels!.white[0] - 240 / 255) < 0.01, "levels: the glass (240) becomes white");
    ok(/^Detected H&E \([5-9]\d%\)$/.test(toast()?.text ?? "") && toast()?.kind === "info", `says what was found (${toast()?.text})`);
    eq(P().stain.mode, "none", "separation stays off until the student picks a stain");
    await estimateVectors();
    eq([P().stain.mode, P().stain.channel, P().stain.vectors?.length], ["he", -1, 2], "vectors: separation on, all stains together");
    st().setFilterParams({ stain: { ...P().stain, channel: 1 } });
    await estimateVectors();
    eq(P().stain.channel, 1, "again: the stain being looked at stays");
    eq(calls.length, 1, "still one read");
    await ensureAnalysis(true);
    eq(calls.length, 2, "unless a new one is asked for");
  });
});

test("auto: Normalise switches on and off", async () => {
  await withSlide(HE, async (calls) => {
    await normalise();
    eq(P().normalize, true, "on");
    await normalise();
    eq(P().normalize, false, "off");
    await normalise(false);
    eq([P().normalize, calls.length], [false, 1], "asked to be off: stays off");
  });
});

test("auto: DAB slides are separated as DAB, and not normalised to H&E on open", async () => {
  await withSlide(DAB, async () => {
    await runAutoOnOpen({ levels: true, stain: true, normalize: true });
    eq([st().filters.auto.stainType, P().normalize, toast()], ["hdab", false, null], "detected; not normalised; no message while opening");
    ok(P().levels !== null && P().contrast > 0, "levels and the stain's preset are applied");
    await estimateVectors();
    eq([P().stain.mode, P().stain.channel], ["hdab", -1], "H-DAB separation");
  });
  await withSlide(HE, async (calls) => {
    await runAutoOnOpen({ levels: false, stain: false, normalize: false });
    eq(calls.length, 0, "everything off: the slide isn't read");
    await runAutoOnOpen({ levels: false, stain: true, normalize: false });
    eq([P().contrast > 0, P().levels, P().normalize], [true, null, false], "only the stain's preset when only that is on");
    st().setFilters({ params: DEFAULT_FILTERS });
    await runAutoOnOpen({ levels: false, stain: false, normalize: true });
    eq([P().normalize, P().levels, P().contrast], [true, null, 0], "H&E is normalised, and only that when only that is on");
  });
});

test("auto: a slide without tissue changes nothing and says why", async () => {
  await withSlide(BLANK, async () => {
    for (const [f, what] of [[autoLevels, /^Auto levels failed: not enough tissue/], [estimateVectors, /^Vector estimation failed: not enough stained tissue/], [() => normalise(true), /^Normalisation failed: not enough stained tissue/]] as const) {
      st().setUi({ toast: null });
      await f();
      ok(what.test(toast()?.text ?? "") && toast()?.kind === "error", `${toast()?.text}`);
    }
    eq(P(), DEFAULT_FILTERS, "the picture is as it was");
  });
});

test("auto: an overview that can't be read is reported", async () => {
  await withSlide(null, async (calls) => {
    const p = autoLevels();
    eq(st().filters.auto.status, "running", "busy meanwhile");
    await calls[0].done(new Error("broken file"));
    await p;
    eq([st().filters.auto.status, st().filters.auto.error, toast()?.text], ["error", "broken file", "Auto levels failed: broken file"], "error");
    const q = autoLevels();
    await calls[1].done(HE.slice(4));
    await q;
    ok(/expected 32000/.test(st().filters.auto.error ?? ""), "one that is too short, too");
    const r = autoLevels();
    await calls[2].done();
    await r;
    eq([st().filters.auto.status, st().filters.auto.error], ["done", null], "trying again works");
    st().setSlide({ path: null, info: null });
    let e = "";
    await ensureAnalysis().catch((x) => (e = String(x)));
    ok(/No slide is open/.test(e), "no slide");
  });
});

test("auto: a result that comes too late isn't used for the next slide", async () => {
  const next = { path: "/next.ndpi", info: { id: 2, path: "/next.ndpi", width: W, height: H } as SlideInfo };
  await withSlide(null, async (calls) => {
    const p = detectStain();
    st().setSlide(next);
    st().setFilters({ auto: { ...st().filters.auto, status: "idle" } });
    await calls[0].done();
    await p;
    eq([st().filters.analysis, st().filters.auto.status, P(), toast()], [null, "idle", DEFAULT_FILTERS, null], "nothing changes, no message");
  });
  await withSlide(null, async (calls) => {
    const p = detectStain();
    st().setSlide(next);
    await calls[0].done(new Error("unknown slide"));
    await p;
    eq(toast(), null, "the last slide being closed meanwhile isn't an error on this one");
  });
});

test("auto: another image of the same file gets its own analysis", async () => {
  await withSlide(null, async (calls) => {
    const p = detectStain();
    st().setSlide({ info: { ...st().slide.info!, id: 7 } }); // the Image picker: same path
    st().setFilters({ analysis: null, auto: { ...st().filters.auto, status: "idle" } });
    const q = detectStain();
    eq(calls.map((c) => c.id), [1, 7], "the new image is read");
    await calls[0].done(DAB);
    await p;
    eq(st().filters.analysis, null, "the first image's result is dropped");
    await calls[1].done(HE);
    await q;
    eq(st().filters.auto.stainType, "he", "the shown image's result is used");
  });
});

test("auto: the plane and time point on screen are the ones analysed", async () => {
  await withSlide(HE, async (calls) => {
    st().setView({ z: 2, t: 3 });
    await ensureAnalysis();
    eq(calls[0].z, 2 + 3 * T_STRIDE, "plane 2 of time point 3");
  });
});

// ---------------------------------------------------------------- Undo in Adjust

test("adjust undo: keeps the last 60 steps, and other changes aren't steps", async () => {
  await withSlide(HE, async () => {
    const now = performance.now;
    let t = 1e6;
    performance.now = () => t;
    try {
      while (undoAdjustment());
      st().setFilterParams({ gamma: 1 });
      st().setFilters({ enabled: false });
      st().setView({ rotation: 5 });
      while (undoAdjustment());
      const g = (i: number) => 1 + i / 100;
      for (let i = 0; i <= 65; i++) {
        t += 1000;
        st().setFilterParams({ gamma: g(i) });
        t += 1000;
        st().setView({ rotation: i }); // not an adjustment
      }
      let n = 0;
      while (undoAdjustment()) n++;
      eq([n, P().gamma], [60, g(5)], "60 steps back from the 65th");
      t += 1000;
      st().setFilterParams({ gamma: 2 });
      t += 600;
      st().setFilterParams({ gamma: 2.1 });
      t += 600;
      st().setFilterParams({ gamma: 2.2 });
      undoAdjustment();
      eq(P().gamma, g(5), "changes at most 0.6 s apart are one step, however long the drag");
      st().setFilterParams({ gamma: 3 });
      undoAdjustment();
      eq(P().gamma, g(5), "a change right after an Undo is a step of its own");
    } finally {
      performance.now = now;
    }
  });
});

test("adjust undo: the Undo button knows when there is something to undo", async () => {
  const g = globalThis as unknown as Record<string, unknown>, doc = g.document, { error } = console;
  const dom = new JSDOM('<div id="r"></div>').window;
  g.document = dom.document; // react-dom looks at it when it loads
  g.IS_REACT_ACT_ENVIRONMENT = true;
  console.error = () => {};
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(dom.document.getElementById("r")!);
  let n = -1;
  const Button = () => ((n = useAdjustmentUndoCount()), null);
  try {
    await withSlide(HE, async () => {
      await act(async () => root.render(createElement(Button)));
      while (undoAdjustment());
      await act(async () => st().setFilterParams({ gamma: 2 }));
      eq(n, 1, "after a change: one step");
      await act(async () => void undoAdjustment());
      eq(n, 0, "undone: none");
      await act(async () => st().setFilterParams({ gamma: 2 }));
      await act(async () => st().setSlide({ path: "/other.ndpi" }));
      eq(n, 0, "another slide: none");
      await act(async () => root.unmount());
    });
  } finally {
    console.error = error;
    delete g.IS_REACT_ACT_ENVIRONMENT;
    if (doc) g.document = doc;
    else delete g.document;
    dom.close();
  }
});
