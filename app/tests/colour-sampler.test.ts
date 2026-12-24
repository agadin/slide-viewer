// Colour sampler (SPEC.md ▸ Colour sampler): colour words, comparisons, and "off by default, nothing changes".
import { eq, ok, test } from "./harness";
import type OpenSeadragon from "openseadragon";
import { announceLog } from "../src/lib/announce";
import { applyFiltersToImageData } from "../src/lib/filters/pipeline";
import { colourName, compareColours, describeReading, distinctShown, meanRgb, rgbText, toHex, type NameStyle, type Rgb } from "../src/lib/colourSample";
import { a11yDefaults, mergeSettings, useSettings, type A11ySettings } from "../src/lib/settings";
import {
  clearHistory, HISTORY_MAX, installSamplerReset, pickedComparison, readColour, samplerOn, sampleText, setRefA, shortName, takeSample, togglePicked, useSampler,
} from "../src/lib/sampler";
import { useStore } from "../src/lib/store";
import { DEFAULT_FILTERS, type FilterParams } from "../src/lib/types";

/** run `fn` with some accessibility settings changed, then put the settings back */
function withA11y(a: Partial<A11ySettings>, fn: () => void) {
  const before = useSettings.getState().s;
  useSettings.setState({ s: { ...before, a11y: { ...before.a11y, ...a } } });
  try {
    fn();
  } finally {
    useSettings.setState({ s: before });
  }
}

test("colour sampler: off by default, and old settings files get it off", () => {
  eq(a11yDefaults.colourSampler, false);
  eq(a11yDefaults.samplerHover, false);
  eq(a11yDefaults.samplerSize, 5);
  eq(a11yDefaults.samplerNames, "simple");
  const old = mergeSettings({ a11y: { textScale: 1.3 } });
  eq(old.a11y.colourSampler, false);
  eq(old.a11y.textScale, 1.3);
});

test("colour sampler: everyday names for typical slide colours", () => {
  const cases: [Rgb, string][] = [
    [[75, 60, 140], "dark purple"],
    [[240, 160, 200], "light pink"],
    [[245, 180, 190], "pale pink"],
    [[220, 60, 80], "red"],
    [[140, 90, 40], "brown"],
    [[245, 245, 245], "white"],
    [[128, 128, 128], "grey"],
    [[10, 10, 10], "black"],
    [[255, 255, 0], "yellow"],
    [[0, 200, 0], "green"],
    [[0, 0, 255], "blue"],
  ];
  for (const [c, name] of cases) eq(colourName(c), name, toHex(c));
});

test("colour sampler: detailed names add finer words", () => {
  eq(colourName([200, 170, 220], "detailed"), "light lilac");
  eq(colourName([255, 0, 255], "detailed"), "magenta");
  eq(colourName([190, 150, 100], "detailed"), "tan");
  eq(colourName([75, 60, 140], "detailed"), "dark violet");
});

test("colour sampler: names never mention stains or structures (exam-safe)", () => {
  const banned = /nucle|cytopl|eosin|haemat|hemat|dab|stain|tissue|cell|collagen|muscle|blood/i;
  const bad: Record<"simple" | "detailed" | "comparison", string[]> = { simple: [], detailed: [], comparison: [] };
  for (let r = 0; r < 256; r += 17)
    for (let g = 0; g < 256; g += 17)
      for (let b = 0; b < 256; b += 17) {
        const c: Rgb = [r, g, b];
        const said = { simple: colourName(c), detailed: colourName(c, "detailed"), comparison: compareColours([240, 160, 200], c) };
        for (const k of ["simple", "detailed", "comparison"] as const) if (banned.test(said[k])) bad[k].push(`${toHex(c)} "${said[k]}"`);
      }
  // one check per group; a failure lists the first offenders
  for (const [k, v] of Object.entries(bad)) eq(v.slice(0, 5), [], `no banned word in any ${k} text (${v.length} offenders)`);
});

/** each row: a colour and the name it should get; neighbours in a list sit on either side of one threshold */
function names(style: NameStyle, rows: [r: number, g: number, b: number, name: string][]) {
  for (const [r, g, b, name] of rows) eq(colourName([r, g, b], style), name, `${toHex([r, g, b])} is ${name} (${style})`);
}

// Most pairs below differ by one step in one channel and straddle the threshold in the comment (OKLCH lightness L,
// chroma C, hue h), so moving a threshold or dropping a rule changes a name.
test("colour sampler: greys, white and black, on both sides of each threshold", () => {
  names("simple", [
    // L 0.2, 0.3, 0.45, 0.72, 0.85, 0.95
    [23, 22, 18, "black"], [23, 22, 19, "near black"],
    [52, 44, 38, "near black"], [52, 44, 39, "dark grey"],
    [95, 82, 77, "dark grey"], [95, 82, 78, "grey"],
    [159, 167, 160, "grey"], [159, 167, 161, "light grey"],
    [202, 208, 197, "light grey"], [202, 208, 198, "near white"],
    [247, 234, 243, "near white"], [247, 234, 244, "white"],
    // C 0.025: grey or a colour; C 0.04 when dark (L < 0.3)
    [183, 201, 212, "light grey"], [183, 202, 212, "pale greyish blue"],
    [9, 42, 50, "near black"], [9, 43, 50, "very dark greyish teal"],
    [44, 48, 31, "near black"], [44, 48, 32, "very dark greyish green"],
    // L 0.2: too dark to have a hue
    [45, 7, 2, "black"], [45, 7, 3, "very dark red"],
  ]);
});

test("colour sampler: lightness words, on both sides of each threshold", () => {
  names("simple", [
    // L 0.32, 0.47, 0.7, 0.82, 0.93
    [14, 62, 10, "very dark green"], [14, 62, 11, "dark green"],
    [129, 77, 0, "dark brown"], [129, 77, 1, "brown"],
    [121, 179, 11, "green"], [121, 179, 12, "light green"],
    [140, 218, 148, "light green"], [140, 218, 149, "pale green"],
    [247, 233, 167, "pale yellow"], [247, 233, 168, "very pale yellow"],
    // vivid colours are bright by nature: C 0.2, 0.15, 0.12
    [3, 248, 159, "green"], [4, 248, 159, "light green"],
    [88, 232, 173, "light green"], [89, 232, 173, "pale green"],
    [239, 244, 147, "pale yellow"], [240, 244, 147, "very pale yellow"],
    // a vivid colour isn't "dark" from L 0.4 up (C over 0.2)
    [8, 15, 211, "dark blue"], [9, 15, 211, "blue"],
    [94, 38, 176, "dark purple"], [95, 38, 176, "purple"],
    // C 0.05: greyish
    [101, 134, 156, "blue"], [101, 135, 156, "greyish blue"],
  ]);
  // words that say their own lightness or greyness don't get it twice
  names("detailed", [
    [84, 24, 48, "maroon"], [250, 235, 205, "greyish cream"], [255, 200, 150, "peach"],
    [150, 115, 122, "dusty pink"], [216, 180, 186, "light rose"], [120, 100, 85, "red-brown"],
  ]);
});

test("colour sampler: simple hue words, on both sides of each threshold", () => {
  names("simple", [
    // reds and pinks: h 0 (at mid lightness), L 0.72, h 20, h 45
    [228, 60, 131, "pink"], [228, 60, 130, "red"],
    [237, 127, 131, "light red"], [237, 127, 132, "light pink"],
    [110, 48, 72, "dark red"], [178, 60, 110, "pink"],
    [105, 62, 62, "dark red"], [106, 62, 62, "dark brown"],
    [215, 143, 133, "light red"], [215, 143, 134, "light pink"],
    [120, 72, 58, "dark brown"], [200, 40, 30, "red"],
    [246, 189, 164, "pale pink"], [245, 189, 164, "pale orange"],
    // oranges and browns: L 0.62, L 0.72, C 0.12, h 75
    [193, 111, 7, "brown"], [193, 111, 8, "orange"],
    [214, 148, 91, "light brown"], [214, 148, 92, "light orange"],
    [204, 142, 64, "brown"], [204, 141, 64, "orange"],
    [254, 173, 7, "light orange"], [254, 173, 6, "light yellow"],
    // yellows and browns: L 0.6, L 0.75, C 0.12, h 115
    [152, 126, 5, "brown"], [152, 126, 6, "yellow"],
    [212, 165, 89, "light brown"], [212, 165, 90, "light yellow"],
    [154, 140, 36, "brown"], [153, 140, 36, "yellow"],
    [110, 119, 14, "brown"], [110, 119, 15, "green"],
    // h 170, 225, 268 (blue either side), 275
    [46, 130, 105, "green"], [45, 130, 105, "teal"],
    [11, 183, 230, "light teal"], [12, 183, 230, "light blue"],
    [48, 76, 193, "blue"], [35, 6, 241, "blue"],
    [114, 129, 242, "blue"], [114, 129, 243, "purple"],
    // h 282 and 315 (purple either side), L 0.7 from 315 to 345
    [68, 42, 179, "purple"], [68, 42, 178, "dark purple"],
    [213, 129, 249, "light purple"], [213, 128, 249, "light pink"],
    [195, 137, 177, "pink"], [195, 137, 178, "light pink"],
    // strong reds and dull browns, coral, and pinks from h 335
    [215, 115, 206, "purple"], [215, 116, 206, "light pink"], // L.7 h315-335
    [222, 78, 199, "purple"], [222, 78, 198, "pink"], // h335
    [179, 54, 150, "purple"], [179, 55, 150, "pink"], // L.55
    [144, 46, 42, "dark brown"], [144, 45, 42, "dark red"], // purity.3
    [175, 77, 35, "brown"], [175, 76, 35, "red"], // purity.26
    [163, 100, 81, "red"], [163, 100, 80, "brown"], // h38
    [207, 96, 58, "brown"], [207, 97, 58, "red"], // L.62
    [251, 133, 104, "light pink"], [251, 133, 103, "light orange"], // h35
    [241, 136, 97, "light pink"], [242, 136, 97, "light orange"], // C.14
  ]);
});

test("colour sampler: detailed hue words, on both sides of each threshold", () => {
  names("detailed", [
    // h 345, h 20, L 0.72, C 0.09, L 0.45, C 0.12
    [243, 178, 214, "pale pink"], [243, 179, 214, "pale rose"],
    [202, 118, 167, "magenta"], [202, 119, 167, "dusty pink"],
    [222, 159, 158, "light rose"], [223, 159, 158, "light salmon"],
    [225, 133, 153, "light dusty pink"], [225, 133, 154, "light pink"],
    [245, 169, 169, "light pink"], [245, 169, 170, "light rose"],
    [137, 52, 71, "maroon"], [137, 52, 72, "dark dusty pink"],
    [168, 77, 88, "dusty pink"], [168, 77, 89, "crimson"],
    // h 20 to 45: L 0.72, L 0.5, then h 45
    [215, 143, 133, "light red"], [215, 143, 134, "light salmon"],
    [120, 72, 58, "dark red-brown"], [200, 40, 30, "red"],
    [246, 189, 164, "pale salmon"], [245, 189, 164, "pale orange"],
    // h 45 to 75: h 60, L 0.62, L 0.72, C 0.12, L 0.85, then h 75
    [175, 98, 9, "red-brown"], [175, 98, 8, "brown"],
    [193, 111, 7, "brown"], [193, 111, 8, "orange"],
    [214, 148, 91, "light tan"], [214, 148, 92, "light orange"],
    [204, 142, 64, "tan"], [204, 141, 64, "orange"],
    [254, 193, 111, "pale orange"], [254, 193, 112, "peach"],
    [138, 93, 10, "brown"], [138, 93, 9, "olive brown"],
    // h 75 to 115: L 0.6, L 0.75, C 0.12, L 0.9, C 0.1, then h 115
    [148, 127, 43, "olive brown"], [148, 127, 44, "golden brown"],
    [212, 165, 89, "light golden brown"], [212, 165, 90, "light yellow"],
    [154, 140, 36, "golden brown"], [153, 140, 36, "yellow"],
    [243, 221, 152, "pale yellow"], [243, 221, 153, "cream"],
    [239, 227, 148, "pale yellow"], [238, 227, 148, "cream"],
    [231, 249, 21, "yellow"], [231, 249, 22, "yellow-green"],
    // h 130, 170, 225, 268, 282, 295, 315
    [157, 237, 1, "yellow-green"], [157, 237, 2, "green"],
    [46, 130, 105, "green"], [45, 130, 105, "teal"],
    [11, 183, 230, "light teal"], [12, 183, 230, "light blue"],
    [35, 7, 241, "blue"], [35, 6, 241, "blue-purple"],
    [113, 115, 151, "blue-purple"], [113, 115, 152, "violet"],
    [145, 127, 198, "violet"], [145, 127, 197, "purple"],
    [130, 82, 151, "purple"], [130, 81, 151, "magenta"],
    // L 0.7 (lilac) and L 0.75 (pink from 315 to 345)
    [174, 146, 189, "purple"], [174, 146, 190, "light lilac"],
    [187, 167, 181, "light greyish magenta"], [187, 167, 182, "light greyish pink"],
  ]);
});

test("colour sampler: comparisons in words", () => {
  eq(compareColours([240, 160, 200], [75, 60, 140]), "much darker and more purple");
  eq(compareColours([75, 60, 140], [76, 61, 140]), "about the same colour");
  eq(compareColours([200, 200, 200], [100, 100, 100]), "much darker");
  const cases: [Rgb, Rgb, string][] = [
    [[100, 100, 100], [200, 200, 200], "much lighter"],
    [[100, 100, 100], [130, 130, 130], "lighter"],
    [[130, 130, 130], [100, 100, 100], "darker"],
    [[128, 128, 128], [135, 135, 135], "nearly the same colour"],
    // chroma only
    [[120, 80, 170], [118, 98, 146], "greyer"],
    [[118, 98, 146], [120, 80, 170], "more colourful"],
    // hue: another word, or the same word at 10° or more
    [[60, 90, 170], [40, 130, 140], "lighter, more teal and greyer"],
    [[60, 150, 60], [60, 150, 110], "a slightly different shade and greyer"],
    [[240, 160, 200], [90, 50, 170], "much darker, more purple and more colourful"],
    // a grey has no hue to compare, on either side
    [[110, 110, 110], [90, 60, 140], "darker and more colourful"],
    [[90, 60, 140], [110, 110, 110], "lighter and greyer"],
    // under 10° apart nothing is said about hue, even where the word changes (blue 275° purple)
    [[114, 129, 238], [130, 144, 255], "lighter"],
  ];
  for (const [a, b, want] of cases) eq(compareColours(a, b), want, `${toHex(b)} against ${toHex(a)}: ${want}`);
});

test("colour sampler: strong reds aren't brown, and browns aren't red", () => {
  const rows: [Rgb, string, string][] = [
    [[178, 34, 34], "red", "red"], [[139, 0, 0], "dark red", "dark red"], [[160, 24, 24], "dark red", "dark red"], [[70, 0, 0], "very dark red", "very dark red"],
    [[160, 82, 45], "brown", "red-brown"], [[139, 69, 19], "brown", "red-brown"], [[122, 74, 42], "dark brown", "dark red-brown"], [[123, 63, 53], "dark brown", "dark red-brown"],
    [[181, 68, 60], "red", "red"],
    [[255, 127, 80], "light orange", "light salmon"], [[250, 128, 114], "light pink", "light salmon"], [[214, 100, 170], "pink", "magenta"],
    // usual H&E and brown-stain colours
    [[232, 160, 192], "light pink", "light pink"], [[110, 70, 150], "purple", "purple"], [[75, 60, 140], "dark purple", "dark violet"], [[150, 80, 150], "purple", "magenta"],
  ];
  for (const [c, simple, detailed] of rows) eq([colourName(c), colourName(c, "detailed")], [simple, detailed], toHex(c));
});

test("colour sampler: comparing hues either side of 0° (pink and red)", () => {
  // 354° and 6°, 12° apart
  eq(compareColours([200, 90, 140], [200, 90, 118]), "more red", "pink to red");
  eq(compareColours([200, 90, 118], [200, 90, 140]), "more pink", "red to pink");
  // 358° and 2°: too close to mention, so only the lightness differs
  eq(compareColours([200, 90, 133], [216, 106, 141]), "lighter", "4° apart across 0°");
  eq(compareColours([216, 106, 141], [200, 90, 133]), "darker", "and back");
});

test("colour sampler: mean colour ignores transparent (off-slide) pixels", () => {
  eq(meanRgb([10, 20, 30, 255, 30, 40, 50, 255, 255, 255, 255, 0]), [20, 30, 40]);
  eq(meanRgb([1, 2, 3, 0]), null);
  eq(meanRgb([10, 20, 30, 127, 40, 50, 60, 128]), [40, 50, 60], "half transparent or more is off the slide");
});

test("colour sampler: the shown colour only when adjustments change it", () => {
  eq(distinctShown([100, 100, 100], [101, 100, 99]), null);
  eq(distinctShown([100, 100, 100], [128, 128, 128]), [128, 128, 128]);
  eq(distinctShown([100, 100, 100], null), null);
  eq(distinctShown([100, 100, 100], [102, 98, 102]), null, "2 steps is rounding");
  for (const c of [[103, 100, 100], [100, 97, 100], [100, 100, 103]] as Rgb[]) eq(distinctShown([100, 100, 100], c), c, `3 steps in one channel counts (${c})`);
  eq(rgbText([75, 60, 140]), "RGB 75, 60, 140");
  eq(toHex([5, 0, 255]), "#0500FF", "two digits for each channel");
  eq(describeReading({ raw: [75, 60, 140], shown: null }, "simple"), "dark purple (#4B3C8C)");
  eq(describeReading({ raw: [240, 160, 200], shown: [180, 180, 180] }, "simple"), "light pink (#F0A0C8); shown as light grey (#B4B4B4) with adjustments");
});

test("colour sampler: history is numbered, capped, and two ticked samples compare", () => {
  useSampler.setState({ history: [], refA: null, picked: [] });
  const a = takeSample({ raw: [240, 160, 200], shown: null })!;
  const b = takeSample({ raw: [75, 60, 140], shown: null })!;
  eq([a.n, b.n], [1, 2]);
  togglePicked(b.id);
  togglePicked(a.id);
  eq(pickedComparison(), "#2 compared with #1: much darker and more purple");
  for (let i = 0; i < HISTORY_MAX + 5; i++) takeSample({ raw: [i, i, i], shown: null });
  eq(useSampler.getState().history.length, HISTORY_MAX);
  const ref = takeSample({ raw: [10, 10, 10], shown: null }, true)!;
  eq(useSampler.getState().refA?.id, ref.id);
  useSampler.setState({ history: [], refA: null, picked: [] });
});

// ---------------------------------------------------------------- reading the slide's canvas

type Px = [number, number, number, number];
const BLACK: Px = [0, 0, 0, 255];

/**
 * A viewer whose drawer canvas is `w` × `h` CSS px at `k` canvas px per CSS px. jsdom has no canvas pixels, so
 * getContext gives a small stand-in that behaves like a real one: transparent outside the canvas, a negative
 * size reads backwards, and a zero size throws.
 */
function fakeViewer(w: number, h: number, k: number, colourAt: (x: number, y: number) => Px) {
  const cv = document.createElement("canvas");
  cv.width = w * k;
  cv.height = h * k;
  Object.defineProperty(cv, "clientWidth", { value: w, configurable: true });
  Object.defineProperty(cv, "clientHeight", { value: h, configurable: true });
  const g = {
    getImageData(x: number, y: number, sw: number, sh: number) {
      [x, y, sw, sh] = [x, y, sw, sh].map(Math.trunc);
      if (!sw || !sh) throw new Error("IndexSizeError");
      if (sw < 0) [x, sw] = [x + sw, -sw];
      if (sh < 0) [y, sh] = [y + sh, -sh];
      const data = new Uint8ClampedArray(sw * sh * 4);
      for (let j = 0; j < sh; j++)
        for (let i = 0; i < sw; i++) {
          const inside = x + i >= 0 && y + j >= 0 && x + i < cv.width && y + j < cv.height;
          if (inside) data.set(colourAt(x + i, y + j), (j * sw + i) * 4);
        }
      return { data, width: sw, height: sh, colorSpace: "srgb" };
    },
  };
  const getContext = (type: string): unknown => (type === "2d" ? g : null);
  Object.assign(cv, { getContext });
  return { viewer: { drawer: { canvas: cv } } as unknown as OpenSeadragon.Viewer, cv, g };
}

/** the browser globals readColour needs, and no adjustments; all put back afterwards */
function withCanvas(fn: () => void) {
  const g = globalThis as Record<string, unknown>;
  const win = window as unknown as Record<string, unknown>;
  const saved = ["document", "HTMLCanvasElement", "ImageData"].map((k) => [k, Object.getOwnPropertyDescriptor(g, k)] as const);
  const set = (k: string, value: unknown) => Object.defineProperty(g, k, { value, configurable: true, writable: true });
  set("document", win.document);
  set("HTMLCanvasElement", win.HTMLCanvasElement);
  set("ImageData", class { constructor(public data: Uint8ClampedArray, public width: number, public height: number) {} });
  const filters = useStore.getState().filters;
  setAdjust(true, {});
  try {
    fn();
  } finally {
    useStore.setState({ filters });
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(g, k, d);
      else delete g[k];
    }
  }
}

function setAdjust(enabled: boolean, params: Partial<FilterParams>) {
  useStore.setState((s) => ({ filters: { ...s.filters, enabled, analysis: null, params: { ...DEFAULT_FILTERS, ...params } } }));
}

/**
 * Which canvas pixels a reading uses, found from outside: light one pixel at a time on a black slide and see
 * whether the colour changes. "x 8-12, y 6-10", or "none" when there's no reading.
 */
function pixelsRead(k: number, size: number | undefined, x: number, y: number): string {
  const W = 20, H = 16;
  let lit = -1;
  const { viewer } = fakeViewer(W, H, k, (px, py) => (py * W * k + px === lit ? [255, 255, 255, 255] : BLACK));
  if (!readColour(viewer, x, y, size)) return "none";
  const xs: number[] = [], ys: number[] = [];
  for (lit = 0; lit < W * k * H * k; lit++)
    if (readColour(viewer, x, y, size)!.raw[0] > 0) {
      xs.push(lit % (W * k));
      ys.push(Math.floor(lit / (W * k)));
    }
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  return `x ${x0}-${x1}, y ${y0}-${y1}${xs.length === (x1 - x0 + 1) * (y1 - y0 + 1) ? "" : " with gaps"}`;
}

test("colour sampler: a reading averages the square of pixels around the pointer", () => {
  withCanvas(() => {
    // one canvas px per CSS px
    eq(pixelsRead(1, 1, 10, 8), "x 10-10, y 8-8", "1 px");
    eq(pixelsRead(1, 3, 10, 8), "x 9-11, y 7-9", "3 px");
    eq(pixelsRead(1, 5, 10, 8), "x 8-12, y 6-10", "5 px");
    // high-density screen: the same area of the screen is twice as many canvas px each way
    eq(pixelsRead(2, 1, 10, 8), "x 19-20, y 15-16", "1 px at 2x");
    eq(pixelsRead(2, 3, 10, 8), "x 17-22, y 13-18", "3 px at 2x");
    eq(pixelsRead(2, 5, 10, 8), "x 15-24, y 11-20", "5 px at 2x");
    // sizes under 1 count as 1
    eq(pixelsRead(1, 0.2, 10, 8), "x 10-10, y 8-8", "never less than one pixel");
    // a plain average, not the middle pixel
    const { viewer } = fakeViewer(20, 16, 1, (x) => (x < 10 ? [200, 100, 0, 255] : [100, 0, 50, 255]));
    eq(readColour(viewer, 10, 8, 5), { raw: [140, 40, 30], shown: null }, "2 columns of one colour, 3 of the other");
  });
});

test("colour sampler: the sample size comes from Preferences, 5 px when it's missing", () => {
  withCanvas(() => {
    withA11y({ samplerSize: 1 }, () => eq(pixelsRead(1, undefined, 10, 8), "x 10-10, y 8-8", "size 1"));
    withA11y({ samplerSize: 11 }, () => eq(pixelsRead(1, undefined, 10, 8), "x 5-15, y 3-13", "size 11"));
    withA11y({ samplerSize: 0 }, () => eq(pixelsRead(1, undefined, 10, 8), "x 8-12, y 6-10", "no size"));
  });
});

test("colour sampler: at the edges only the part of the square on the canvas is read", () => {
  withCanvas(() => {
    eq(pixelsRead(1, 5, 0, 0), "x 0-2, y 0-2", "top left");
    eq(pixelsRead(1, 5, 19, 15), "x 17-19, y 13-15", "bottom right");
    eq(pixelsRead(1, 5, 1, 8), "x 0-3, y 6-10", "left");
    eq(pixelsRead(1, 5, 10, 1), "x 8-12, y 0-3", "top");
    eq(pixelsRead(1, 5, 18, 8), "x 16-19, y 6-10", "right");
    eq(pixelsRead(1, 5, 10, 14), "x 8-12, y 12-15", "bottom");
    eq(pixelsRead(1, 3, 0, 0), "x 0-1, y 0-1", "3 px, top left");
    eq(pixelsRead(1, 1, 0, 0), "x 0-0, y 0-0", "1 px, top left");
    eq(pixelsRead(2, 5, 0, 0), "x 0-4, y 0-4", "top left at 2x");
    eq(pixelsRead(2, 5, 19, 15), "x 33-39, y 25-31", "bottom right at 2x");
  });
});

test("colour sampler: no reading off the canvas or off the slide", () => {
  withCanvas(() => {
    for (const [x, y, where] of [[-10, 8, "left"], [10, -10, "above"], [30, 8, "right"], [10, 30, "below"]] as const)
      for (const k of [1, 2]) eq(pixelsRead(k, 5, x, y), "none", `${where} of the canvas at ${k}x`);
    // the slide covers x 6 to 13; the rest of the canvas is transparent
    const { viewer } = fakeViewer(20, 16, 1, (x) => (x >= 6 && x < 14 ? [240, 160, 200, 255] : [0, 0, 0, 0]));
    eq(readColour(viewer, 2, 8, 5), null, "beside the slide");
    eq(readColour(viewer, 5, 8, 5), { raw: [240, 160, 200], shown: null }, "at the slide's edge the empty part isn't mixed in");
  });
});

test("colour sampler: no reading when the canvas is missing or can't be read", () => {
  withCanvas(() => {
    const pink = (): Px => [240, 160, 200, 255];
    const good = fakeViewer(20, 16, 1, pink);
    eq(readColour(good.viewer, 10, 8, 5)?.raw, [240, 160, 200], "readable to start with");
    eq(readColour({} as OpenSeadragon.Viewer, 10, 8, 5), null, "no drawer yet");
    const div = document.createElement("div");
    Object.defineProperty(div, "clientWidth", { value: 20 });
    eq(readColour({ drawer: { canvas: div } } as unknown as OpenSeadragon.Viewer, 10, 8, 5), null, "a drawer without a canvas");
    Object.defineProperty(good.cv, "clientWidth", { value: 0 });
    eq(readColour(good.viewer, 10, 8, 5), null, "a hidden canvas");
    const webgl = fakeViewer(20, 16, 1, pink);
    Object.assign(webgl.cv, { getContext: () => null });
    eq(readColour(webgl.viewer, 10, 8, 5), null, "no 2D context");
    const tainted = fakeViewer(20, 16, 1, pink);
    tainted.g.getImageData = () => {
      throw new Error("SecurityError");
    };
    eq(readColour(tainted.viewer, 10, 8, 5), null, "a canvas we may not read");
  });
});

test("colour sampler: a reading has the shown colour only while Adjust changes it", () => {
  withCanvas(() => {
    const { viewer } = fakeViewer(20, 16, 1, () => [240, 160, 200, 255]);
    const read = () => readColour(viewer, 10, 8, 5);
    eq(read(), { raw: [240, 160, 200], shown: null }, "nothing adjusted");
    setAdjust(true, { grayscale: true });
    eq(read(), { raw: [240, 160, 200], shown: [180, 180, 180] }, "greyscale: both colours, the slide's own unchanged");
    setAdjust(true, { invert: true });
    eq(read(), { raw: [240, 160, 200], shown: [15, 95, 55] }, "inverted");
    setAdjust(false, { grayscale: true });
    eq(read(), { raw: [240, 160, 200], shown: null }, "adjustments switched off");
    setAdjust(true, { brightness: 0.004 });
    eq(read(), { raw: [240, 160, 200], shown: null }, "a change too small to see");
  });
});

test("colour sampler: with Sharpen on, the shown colour is the one on screen", () => {
  withCanvas(() => {
    // uneven colours, so every neighbour matters
    const at = (x: number, y: number): Px => [(x * 37 + y * 11) % 200 + 20, (x * 13 + y * 53) % 200 + 20, (x * y * 7) % 200 + 20, 255];
    const { viewer, g } = fakeViewer(20, 16, 1, at);
    for (const [sharpen, sharpenRadius] of [[1, 1], [2, 3], [0.5, 5]])
      for (const [x, y, size] of [[10, 8, 1], [10, 8, 5], [0, 0, 5], [19, 15, 5], [2, 14, 11]]) {
        setAdjust(true, { sharpen, sharpenRadius, contrast: 0.2 });
        // the whole picture filtered, as the screen shows it, then the same square
        const whole = applyFiltersToImageData(g.getImageData(0, 0, 20, 16) as unknown as ImageData);
        const left = Math.floor(x - size / 2 + 0.5), top = Math.floor(y - size / 2 + 0.5);
        const px: number[] = [];
        for (let j = Math.max(0, top); j < Math.min(16, top + size); j++)
          for (let i = Math.max(0, left); i < Math.min(20, left + size); i++) px.push(...whole.data.subarray((j * 20 + i) * 4, (j * 20 + i) * 4 + 4));
        const got = readColour(viewer, x, y, size)!;
        eq(got.shown, distinctShown(got.raw, meanRgb(px)), `${size} px at ${x}, ${y}; Sharpen ${sharpen}, radius ${sharpenRadius}`);
      }
  });
});

// ---------------------------------------------------------------- samples and settings

const PINK: Rgb = [240, 160, 200], PURPLE: Rgb = [75, 60, 140];
const EMPTY = { live: null, history: [], refA: null, picked: [] };

/** run `fn` with an empty sampler and put its state back */
function withSampler(fn: () => void) {
  const before = useSampler.getState();
  useSampler.setState({ eyedropper: false, peek: false, slidePath: null, ...EMPTY });
  try {
    fn();
  } finally {
    useSampler.setState(before, true);
  }
}

test("colour sampler: starts switched off and empty", () => {
  eq(useSampler.getInitialState(), { eyedropper: false, peek: false, slidePath: null, ...EMPTY });
  withA11y({ colourSampler: false }, () => eq(samplerOn(), false));
  withA11y({ colourSampler: true }, () => eq(samplerOn(), true));
});

test("colour sampler: another slide, or switching it off, clears the samples", () => {
  const slide = useStore.getState().slide;
  const setPath = (path: string | null) => useStore.setState((s) => ({ slide: { ...s.slide, path } }));
  const fill = () => {
    const s = { id: 1, n: 1, raw: PINK, shown: null };
    useSampler.setState({ eyedropper: true, peek: true, live: { raw: PINK, shown: null, x: 1, y: 2 }, history: [s], refA: s, picked: [1] });
    return useSampler.getState();
  };
  installSamplerReset();
  installSamplerReset(); // each mount of the viewer calls it
  let changes = 0;
  const off = useSampler.subscribe(() => void changes++);
  withSampler(() => {
    try {
      setPath("/slides/one.ndpi");
      const full = fill();
      useStore.setState((s) => ({ slide: { ...s.slide } }));
      eq(useSampler.getState(), full, "the same slide keeps its samples");
      changes = 0;
      setPath("/slides/two.ndpi");
      eq(useSampler.getState(), { eyedropper: false, peek: true, slidePath: "/slides/two.ndpi", ...EMPTY }, "a new slide starts empty");
      eq(changes, 1, "cleared once, however often the viewer mounted");

      withA11y({ colourSampler: true }, () => {
        const kept = fill();
        withA11y({ samplerHover: true }, () => eq(useSampler.getState(), kept, "another setting changes nothing"));
        withA11y({ colourSampler: false }, () => {
          eq(useSampler.getState(), { eyedropper: false, peek: false, slidePath: "/slides/two.ndpi", ...EMPTY }, "switched off: tool and samples go");
          const later = fill();
          withA11y({ samplerHover: true }, () => eq(useSampler.getState(), later, "only the moment of switching off clears"));
        });
        const again = fill();
        withA11y({ textScale: 1.3 }, () => eq(useSampler.getState(), again, "still on: nothing is cleared"));
      });
    } finally {
      off();
      useStore.setState({ slide });
    }
  });
});

test("colour sampler: taken samples are announced, compared with A once there is one", () => {
  const said = () => announceLog[announceLog.length - 1]?.text;
  withA11y({ samplerNames: "simple" }, () =>
    withSampler(() => {
      eq(takeSample(null), null);
      eq(said(), "No slide under the sampler.");
      eq(useSampler.getState().history, [], "nothing is kept");
      const first = takeSample({ raw: PINK, shown: null })!;
      eq(said(), "Sample 1: light pink (#F0A0C8)");
      eq(useSampler.getState().refA, null, "an ordinary sample isn't A");
      takeSample({ raw: PINK, shown: null }, true);
      eq(said(), "Sample 2, kept as A: light pink (#F0A0C8)");
      takeSample({ raw: PURPLE, shown: null });
      eq(said(), "Sample 3: dark purple (#4B3C8C). Compared with A: much darker and more purple");
      setRefA(null);
      eq(sampleText({ raw: PURPLE, shown: null }), "dark purple (#4B3C8C)", "A removed");
      setRefA(first);
      eq(useSampler.getState().refA, first, "a sample from the history as A");
      togglePicked(first.id);
      clearHistory();
      eq([useSampler.getState().history, useSampler.getState().refA, useSampler.getState().picked], [[], null, []], "cleared");
    }),
  );
});

test("colour sampler: the names follow the Preferences setting", () => {
  const s = { raw: PURPLE, shown: null };
  withA11y({ samplerNames: "simple" }, () => eq(shortName(s), "dark purple (#4B3C8C)"));
  withA11y({ samplerNames: "detailed" }, () => {
    eq(shortName(s), "dark violet (#4B3C8C)");
    eq(sampleText(s, null), "dark violet (#4B3C8C)");
  });
  withA11y({ samplerNames: undefined }, () => eq(shortName(s), "dark purple (#4B3C8C)", "simple when it's missing"));
});

test("colour sampler: ticking samples keeps the last two and compares them in the order taken", () => {
  withSampler(() => {
    const [a, b, c] = [PINK, PURPLE, [128, 128, 128] as Rgb].map((raw) => takeSample({ raw, shown: null })!);
    eq(new Set([a.id, b.id, c.id]).size, 3, "each sample has its own id");
    togglePicked(a.id);
    eq(pickedComparison(), null, "one ticked: nothing to compare");
    togglePicked(b.id);
    eq(pickedComparison(), "#2 compared with #1: much darker and more purple");
    togglePicked(c.id);
    eq(useSampler.getState().picked, [b.id, c.id], "a third tick replaces the oldest");
    togglePicked(b.id);
    eq(useSampler.getState().picked, [c.id], "unticked");
    useSampler.setState({ picked: [a.id, -1] });
    eq(pickedComparison(), null, "a ticked sample that has left the history");
  });
});
