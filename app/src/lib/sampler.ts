/**
 * Colour sampler state and pixel reading (SPEC.md ▸ Colour sampler). The words come from lib/colourSample.ts.
 *
 * - Samples live in memory, per slide, for this session only: opening another slide clears them, and
 *   nothing is ever written to the .ndpa or to settings.
 * - The RAW colour is read from OpenSeadragon's own 2D canvas (the slide as tiles, before Adjust; the filter
 *   pass draws on a separate canvas above it). The SHOWN colour is the same pixels through the CPU copy of
 *   the Adjust maths (applyFiltersToImageData), so both match what the shader draws.
 */
import { create } from "zustand";
import type OpenSeadragon from "openseadragon";
import { useStore } from "./store";
import { useSettings } from "./settings";
import { announce } from "./announce";
import { applyFiltersToImageData } from "./filters/pipeline";
import { compareColours, describeReading, distinctShown, meanRgb, nameWithHex, type ColourReading } from "./colourSample";

export interface Sample extends ColourReading {
  id: number;
  /** 1, 2, 3 … in the order taken on this slide (the history's "#3") */
  n: number;
}

export interface SamplerState {
  /** the eyedropper tool (I) is active */
  eyedropper: boolean;
  /** ⌥ held: peek at the colour under the pointer */
  peek: boolean;
  /** the live reading under the pointer (hover / peek), with its position in the viewer (CSS px) */
  live: (ColourReading & { x: number; y: number }) | null;
  /** the slide the history belongs to */
  slidePath: string | null;
  /** taken samples, newest first (at most HISTORY_MAX) */
  history: Sample[];
  /** reference "A": later samples are compared with it */
  refA: Sample | null;
  /** up to two history samples ticked for comparison (ids) */
  picked: number[];
}

export const HISTORY_MAX = 20;
let nextId = 1;

const EMPTY = { live: null, history: [], refA: null, picked: [] };
export const useSampler = create<SamplerState>(() => ({ eyedropper: false, peek: false, slidePath: null, ...EMPTY }));

/** is the sampler switched on in Preferences? (everything else is a no-op when it isn't) */
export const samplerOn = () => !!useSettings.getState().s.a11y.colourSampler;
const names = () => useSettings.getState().s.a11y.samplerNames ?? "simple";

// a new slide: clear (the history is per slide)
let installed = false;
export function installSamplerReset() {
  if (installed) return;
  installed = true;
  useStore.subscribe((s, prev) => {
    if (s.slide.path !== prev.slide.path) useSampler.setState({ slidePath: s.slide.path, eyedropper: false, ...EMPTY });
  });
  // switched off in Preferences: drop the tool and the readings at once
  useSettings.subscribe((s, prev) => {
    if (prev.s.a11y.colourSampler && !s.s.a11y.colourSampler) useSampler.setState({ eyedropper: false, peek: false, ...EMPTY });
  });
}

// ---------------------------------------------------------------- reading pixels

/** OSD's own 2D canvas (the unfiltered slide), or null */
function osdCanvas(viewer: OpenSeadragon.Viewer): HTMLCanvasElement | null {
  const c = (viewer as unknown as { drawer?: { canvas?: unknown } }).drawer?.canvas;
  return c instanceof HTMLCanvasElement && c.clientWidth ? c : null;
}

/** the RGBA bytes of a part of an image */
function crop(img: ImageData, x: number, y: number, w: number, h: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let j = 0; j < h; j++) {
    const from = ((y + j) * img.width + x) * 4;
    out.set(img.data.subarray(from, from + w * 4), j * w * 4);
  }
  return out;
}

/**
 * The colour of the slide around (x, y), CSS px relative to the viewer's canvas: the mean over a `size` × `size`
 * screen-px square. Null off the slide, or when the canvas can't be read.
 */
export function readColour(viewer: OpenSeadragon.Viewer, x: number, y: number, size = useSettings.getState().s.a11y.samplerSize || 5): ColourReading | null {
  const cv = osdCanvas(viewer);
  const g = cv?.getContext("2d");
  if (!cv || !g) return null;
  const k = cv.width / cv.clientWidth;
  const side = Math.max(1, Math.round(Math.max(1, size) * k));
  // the square may stick out over an edge: only the part on the canvas counts
  const left = Math.floor(x * k - side / 2 + 0.5), top = Math.floor(y * k - side / 2 + 0.5);
  const x0 = Math.max(0, left), y0 = Math.max(0, top);
  const x1 = Math.min(cv.width, left + side), y1 = Math.min(cv.height, top + side);
  if (x1 <= x0 || y1 <= y0) return null;
  let img: ImageData;
  try {
    img = g.getImageData(x0, y0, x1 - x0, y1 - y0);
  } catch {
    return null; // a canvas we may not read
  }
  const raw = meanRgb(img.data);
  if (!raw) return null;
  const st = useStore.getState().filters;
  let shown = null;
  if (st.enabled) {
    // Sharpen looks at the pixels up to its radius away, so filter those too, then keep the square itself
    const pad = st.params.sharpen > 0 ? Math.max(1, Math.round(st.params.sharpenRadius * (window.devicePixelRatio || 1))) : 0;
    const px = Math.max(0, x0 - pad), py = Math.max(0, y0 - pad);
    const area = pad ? g.getImageData(px, py, Math.min(cv.width, x1 + pad) - px, Math.min(cv.height, y1 + pad) - py) : img;
    const f = applyFiltersToImageData(area);
    if (f !== area) shown = meanRgb(pad ? crop(f, x0 - px, y0 - py, x1 - x0, y1 - y0) : f.data);
  }
  return { raw, shown: distinctShown(raw, shown) };
}

// ---------------------------------------------------------------- taking samples

/** the text read out / shown for a taken sample, including the comparison with A */
export function sampleText(s: ColourReading, refA: Sample | null = useSampler.getState().refA): string {
  const style = names();
  const base = describeReading(s, style);
  return refA ? `${base}. Compared with A: ${compareColours(refA.raw, s.raw)}` : base;
}

/** keep a reading in the history (and as A when `asRef`), and announce it */
export function takeSample(r: ColourReading | null, asRef = false): Sample | null {
  if (!r) {
    announce("No slide under the sampler.");
    return null;
  }
  const st = useSampler.getState();
  const n = (st.history[0]?.n ?? 0) + 1;
  const s: Sample = { ...r, id: nextId++, n };
  const history = [s, ...st.history].slice(0, HISTORY_MAX);
  if (asRef) {
    useSampler.setState({ history, refA: s });
    announce(`Sample ${n}, kept as A: ${describeReading(s, names())}`);
  } else {
    useSampler.setState({ history });
    announce(`Sample ${n}: ${sampleText(s, st.refA)}`);
  }
  return s;
}

export const setRefA = (s: Sample | null) => useSampler.setState({ refA: s });
export const clearHistory = () => useSampler.setState({ history: [], refA: null, picked: [] });

/** tick / untick a history sample for comparing (keeps the last two) */
export function togglePicked(id: number) {
  const p = useSampler.getState().picked;
  useSampler.setState({ picked: p.includes(id) ? p.filter((x) => x !== id) : [...p, id].slice(-2) });
}

/** "#2 compared with #1: darker and more purple" for two picked samples */
export function pickedComparison(): string | null {
  const { picked, history } = useSampler.getState();
  if (picked.length !== 2) return null;
  const [a, b] = picked.map((id) => history.find((s) => s.id === id)).filter((s): s is Sample => !!s).sort((x, y) => x.n - y.n);
  if (!a || !b) return null;
  return `#${b.n} compared with #${a.n}: ${compareColours(a.raw, b.raw)}`;
}

export const shortName = (s: ColourReading) => nameWithHex(s.raw, names());
