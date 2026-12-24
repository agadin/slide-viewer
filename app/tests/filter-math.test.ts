// The arithmetic behind Adjust (lib/filters/math.ts, stain.ts) against values worked out by hand or from the CSS
// Filter Effects specification: a slip here shows the student a wrong picture without any error.
import { eq, near, ok, test } from "./harness";
import { applyPixel, applyToRgba, hueMatrix, inv3, isNeutral, IDENTITY, mul3, mulVec, NORM_REF, normScales, saturateMatrix, stainBasis, stainMatrix, uniformsFor, validVectors } from "../src/lib/filters/math";
import { analyseRgba, autoLevels, detectStainType, eigenSym3, estimateBackground, hueStats, isTissue, macenko, percentile, rgbToHsv, sampleTissue, stainLabel, stainMaxC, tissueMask, type TissueSample } from "../src/lib/filters/stain";
import { DEFAULT_FILTERS, type FilterParams, type StainAnalysis } from "../src/lib/types";

const P = (p: Partial<FilterParams>): FilterParams => ({ ...DEFAULT_FILTERS, ...p });
const r3 = (v: ArrayLike<number>) => Array.from(v, (x) => Math.round(x * 1000) / 1000 + 0);
const px = (p: Partial<FilterParams>, c: number[], a: StainAnalysis | null = null) => applyPixel(uniformsFor(P(p), a), c.slice());
const analysis = (o: Partial<StainAnalysis>): StainAnalysis => ({ width: 1, height: 1, tissueFraction: 0.5, stainType: "he", confidence: 0.9, subtype: null, scores: {}, vectors: null, maxC: null, levels: null, gamma: 1, ...o });

// ---------------------------------------------------------------- colour

test("filters: hue and saturation are the CSS ones", () => {
  // hue-rotate(90deg): cos 0, sin 1 in the specification's matrix
  eq(r3(hueMatrix(90)), [0, 0, 1, 0.356, 0.855, -0.211, -0.574, 1.43, 0.144], "90°");
  eq(r3(hueMatrix(180)), [-0.574, 1.43, 0.144, 0.426, 0.43, 0.144, 0.426, 1.43, -0.856], "180°");
  eq(r3(hueMatrix(0)), IDENTITY, "0° changes nothing");
  eq(r3(saturateMatrix(2)), [1.787, -0.715, -0.072, -0.213, 1.285, -0.072, -0.213, -0.715, 1.928], "saturate(2)");
  eq(r3(saturateMatrix(1)), IDENTITY, "saturate(1) changes nothing");
  eq(r3(px({ saturation: 1 }, [0.5, 0.4, 0.4])), [0.579, 0.379, 0.379], "+100 %: 0.5·1.787 − 0.4·0.787, 0.4·1.213 − 0.5·0.213");
  eq(r3(px({ hue: 90 }, [0.2, 0.2, 0.7])), [0.7, 0.095, 0.272], "hue is turned after nothing else");
  eq(r3(px({ hue: 90, saturation: -1 }, [1, 0, 0])), [0.213, 0.213, 0.213], "no colour left to turn");
});

test("filters: each adjustment alone counts as one, and out-of-range values stay usable", () => {
  const on: Partial<FilterParams>[] = [{ gamma: 0.9 }, { brightness: -0.1 }, { contrast: 0.1 }, { saturation: 0.1 }, { hue: -5 }, { grayscale: true }, { invert: true }, { sharpen: 0.2 }, { stain: { mode: "he", channel: -1, vectors: null } },
    { levels: { black: [0, 0, 0.1], white: [1, 1, 1] } }, { levels: { black: [0, 0, 0], white: [1, 1, 0.9] } }];
  for (const p of on) ok(!isNeutral(uniformsFor(P(p))), `${JSON.stringify(p)} is applied`);
  ok(isNeutral(uniformsFor(P({ sharpenRadius: 3, stain: { mode: "none", channel: 1, vectors: [[1, 0, 0], [0, 1, 0]] } }))), "a radius or stain vectors alone change nothing");
  const bad = NaN as number;
  ok(isNeutral(uniformsFor(P({ gamma: bad, brightness: bad, contrast: bad, saturation: bad, hue: bad, sharpen: bad }))), "settings that aren't numbers are ignored");
  ok(px({ gamma: 0 }, [0.5, 1, 0]).every((x) => x >= 0 && x <= 1), "gamma 0 doesn't break the picture");
  eq(r3(px({ levels: { black: [0.5, 0.5, 0.5], white: [0.5, 0.5, 0.5] } }, [0.4, 0.5, 0.6])), [0, 0, 1], "levels squeezed to nothing: black or white");
  eq(r3(px({ brightness: 0.4, contrast: -0.5 }, [0.5, 0.5, 0.5])), [0.6, 0.6, 0.6], "brightness first (+0.2), then half the contrast");
  eq(r3(px({ brightness: 1 }, [0.9, 0, 0.2])), [1, 0.5, 0.7], "clipped at white");
  eq(r3(px({ invert: true, grayscale: true }, [0, 1, 0])), [0.285, 0.285, 0.285], "grey (0.7152), then inverted");
});

// ---------------------------------------------------------------- sharpening

/** a flat grey picture (100) with one pixel at 132 */
function dot(w: number, h: number, x: number, y: number) {
  const d = new Uint8ClampedArray(w * h * 4).fill(100);
  for (let i = 0; i < w * h; i++) d[i * 4 + 3] = 200;
  for (let k = 0; k < 3; k++) d[(y * w + x) * 4 + k] = 132;
  return d;
}

test("filters: Sharpen uses the 3 × 3 blur, at its radius", () => {
  const at = (d: Uint8ClampedArray, w: number, x: number, y: number) => d[(y * w + x) * 4 + 1];
  const run = (d: Uint8ClampedArray, w: number, h: number, o: Partial<FilterParams>, k = 1) => applyToRgba(d, w, h, uniformsFor(P(o)), k);
  const one = run(dot(7, 7, 3, 3), 7, 7, { sharpen: 1, sharpenRadius: 1 });
  // blur = (4·centre + 2·sides + corners) / 16; result = 2·pixel − blur
  eq([at(one, 7, 3, 3), at(one, 7, 2, 3), at(one, 7, 4, 3), at(one, 7, 3, 2), at(one, 7, 3, 4)], [156, 96, 96, 96, 96], "the pixel: 132 + (132 − 108); beside it: 100 − 4");
  eq([[2, 2], [4, 2], [2, 4], [4, 4]].map(([x, y]) => at(one, 7, x, y)), [98, 98, 98, 98], "diagonal: 100 − 2");
  eq([at(one, 7, 1, 3), at(one, 7, 3, 5)], [100, 100], "two pixels away: nothing");
  eq(one[3], 200, "transparency kept");
  const half = run(dot(7, 7, 3, 3), 7, 7, { sharpen: 0.5, sharpenRadius: 1 });
  eq([at(half, 7, 3, 3), at(half, 7, 2, 3)], [144, 98], "half the amount");
  const two = run(dot(7, 7, 3, 3), 7, 7, { sharpen: 1, sharpenRadius: 1 }, 2);
  eq([at(two, 7, 3, 3), at(two, 7, 2, 3), at(two, 7, 1, 3), at(two, 7, 5, 5)], [156, 100, 96, 98], "on a 2× screen: two pixels away instead of one");
  // at the edge the picture's own last pixels are repeated: blur = (4+2+2+1)·132 + 7·100 over 16
  const corner = run(dot(4, 4, 0, 0), 4, 4, { sharpen: 1, sharpenRadius: 1 });
  eq(at(corner, 4, 0, 0), 132 + 14, "top left corner: 132 − 118 = 14 more");
  eq(at(run(dot(4, 4, 3, 3), 4, 4, { sharpen: 1, sharpenRadius: 1 }), 4, 3, 3), 146, "bottom right corner the same");
});

// ---------------------------------------------------------------- stains

test("filters: 3 × 3 matrices", () => {
  const m = [2, 1, 0, 0, 3, 1, 1, 0, 1];
  eq(mul3(m, [1, 2, 3, 4, 5, 6, 7, 8, 9]), [6, 9, 12, 19, 23, 27, 8, 10, 12], "product");
  eq(r3(inv3(m)!), r3([3 / 7, -1 / 7, 1 / 7, 1 / 7, 2 / 7, -2 / 7, -3 / 7, 1 / 7, 6 / 7]), "inverse (determinant 7)");
  eq(inv3([1, 2, 3, 2, 4, 6, 0, 0, 1]), null, "none for a flat one");
});

test("filters: stain vectors typed in by hand are checked", () => {
  const a = [1, 0, 0], b = [0, 1, 0], c = [0, 0, 1];
  eq([[a, b], [a, b, c]].map(validVectors), [true, true], "two or three");
  eq([null, undefined, [], [a], [a, b, c, a], [a, [0, 0, 0]], [a, [NaN, 1, 0]], [a, [1, 0]], [a, b, [1, 1, 0]]].map((v) => validVectors(v as number[][])), Array(9).fill(false), "none, one, four, a zero one, not numbers, too short, three in one plane");
  const he = stainBasis(NORM_REF.vectors)!, col = (i: number) => [he[i], he[i + 3], he[i + 6]], dot3 = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1] + u[2] * v[2];
  eq(r3([dot3(col(2), col(0)), dot3(col(2), col(1)), dot3(col(2), col(2))]), [0, 0, 1], "what two stains don't explain is measured at right angles to both");
  eq(stainBasis([a, b])!.map((x) => x + 0), IDENTITY, "two stains: the third is what neither explains");
});

test("filters: separating three stains, one at a time", () => {
  const vectors = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]; // each stain dims one colour only
  const c = [0.5, 0.25, 0.8];
  const only = (channel: number) => r3(px({ stain: { mode: "he", channel, vectors } }, c));
  eq([only(0), only(1), only(2), only(-1)], [[0.5, 1, 1], [1, 0.25, 1], [1, 1, 0.8], c], "each alone, then all together");
  eq(r3(px({ stain: { mode: "he", channel: -1, vectors: vectors.slice(0, 2) } }, c)), [0.5, 0.25, 1], "two stains: what neither explains is left out");
  // the glass is 0.8 grey: light is measured against it
  eq(r3(px({ stain: { mode: "he", channel: 0, vectors } }, [0.4, 0.4, 0.9], analysis({ background: [0.8, 0.8, 0.8] }))), [0.5, 1, 1], "against the slide's own glass");
});

test("filters: Normalise rebalances the two stains and needs the slide's own vectors", () => {
  const vectors = NORM_REF.vectors, maxC = [NORM_REF.maxC[0] / 2, NORM_REF.maxC[1] * 2]; // H too weak, E too strong by 2 each
  eq(r3(normScales(maxC)), [2, 0.5], "haematoxylin × 2, eosin × ½");
  eq(r3(normScales([NORM_REF.maxC[0] / 100, NORM_REF.maxC[1]])), [2, 0.5], "never more than that");
  const m = stainMatrix(P({ normalize: true }), analysis({ vectors, maxC }))!;
  const n = (v: number[]) => v.map((x) => x / Math.hypot(...v));
  eq(r3(mulVec(m, n(vectors[0]))), r3(n(vectors[0]).map((x) => x * 2)), "pure haematoxylin: twice as dense, same colour");
  eq(r3(mulVec(m, n(vectors[1]))), r3(n(vectors[1]).map((x) => x / 2)), "pure eosin: half");
  const h = stainMatrix(P({ normalize: true, stain: { mode: "he", channel: 0, vectors: null } }), analysis({ vectors, maxC }))!;
  eq([r3(mulVec(h, n(vectors[0]))), r3(mulVec(h, n(vectors[1])))], [r3(n(vectors[0]).map((x) => x * 2)), [0, 0, 0]], "with Haematoxylin only: eosin is gone");
  eq([analysis({ vectors }), analysis({ maxC }), analysis({ vectors: [vectors[0], vectors[0]], maxC }), analysis({ vectors, maxC: [1] })].map((a) => stainMatrix(P({ normalize: true }), a)), [null, null, null, null], "without usable vectors and strengths: off");
});

// ---------------------------------------------------------------- reading the slide

test("stain analysis: colours to hue, saturation and value", () => {
  const h = (r: number, g: number, b: number) => r3(rgbToHsv(r, g, b));
  eq([h(255, 0, 0), h(255, 255, 0), h(0, 255, 0), h(0, 255, 255), h(0, 0, 255), h(255, 0, 255)].map((x) => x[0]), [0, 60, 120, 180, 240, 300], "the six pure hues");
  eq(h(255, 0, 51), [348, 1, 1], "a red towards pink");
  eq([h(0, 0, 0), h(51, 51, 51), h(100, 50, 50)], [[0, 0, 0], [0, 0, 0.2], [0, 0.5, 0.392]], "black, grey, dull red");
});

test("stain analysis: every kind of pixel is counted once", () => {
  const rgb = [[230, 150, 190], [200, 20, 170], [150, 90, 40], [90, 80, 180], [40, 150, 200], [60, 160, 80], [30, 28, 29], [150, 150, 145]];
  const s: TissueSample = { od: new Float32Array(rgb.length * 3), rgb: new Uint8Array(rgb.flat()), n: rgb.length, bg: new Uint8Array(0), nBg: 0, total: rgb.length, i0: [1, 1, 1] };
  const { meanSat, ...k } = hueStats(s);
  eq(k, { pink: 0.25, magenta: 0.125, brown: 0.125, blue: 0.125, cyan: 0.125, green: 0.125, dark: 0.125, grey: 0.125 }, "pink (one of them magenta), brown, blue, cyan, green, dark, grey");
  ok(meanSat > 0.3 && meanSat < 0.6, "mean saturation");
  eq(hueStats({ ...s, n: 0 }).pink, 0, "no tissue");
  eq(detectStainType({ ...s, n: 99 }, null, 0.5).stainType, "unknown", "too few pixels to say");
});

test("stain analysis: tissue starts at an optical density of 0.15, and pen marks are left out", () => {
  // 255·e^−0.15 = 219.5; 255·e^−3 = 12.7
  eq([isTissue(219, 255, 255), isTissue(255, 219, 255), isTissue(255, 255, 219), isTissue(220, 220, 220)], [true, true, true, false], "one colour dimmed is enough");
  eq([isTissue(12, 12, 12), isTissue(13, 12, 12)], [false, true], "black in every colour isn't tissue");
  const p = new Uint8Array([200, 100, 150, 255, 200, 100, 150, 127, 255, 255, 255, 255, 5, 5, 5, 255]);
  eq([...tissueMask(p, 2, 2, 0.15, [1, 1, 1])], [1, 0, 0, 0], "tissue; see-through; glass; pen");
});

/** w × 100 pixels, column by column: [columns, r, g, b] */
function bands(...cols: [number, number, number, number][]) {
  const w = cols.reduce((n, c) => n + c[0], 0), h = 100;
  const d = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    let x = 0;
    for (const [n, r, g, b] of cols) for (let i = 0; i < n; i++, x++) d.set([r, g, b, 255], (y * w + x) * 4);
  }
  return { d, w, h };
}

test("stain analysis: the glass is found per colour, or taken as white", () => {
  const bg = (...c: Parameters<typeof bands>) => {
    const { d, w, h } = bands(...c);
    return r3(estimateBackground(d, w, h).map((x) => x * 255));
  };
  eq(bg([50, 230, 228, 210], [50, 150, 80, 120]), [230, 228, 210], "yellowish glass");
  eq(bg([100, 150, 80, 120]), [255, 255, 255], "tissue everywhere: white");
  eq(bg([2, 250, 250, 250], [48, 225, 225, 225], [50, 150, 80, 120]), [225, 225, 225], "a few brighter specks aren't the glass");
  const { d, w, h } = bands([50, 230, 230, 230], [50, 150, 80, 120]);
  for (let i = 0; i < w * h; i++) if (i % w < 50) d[i * 4 + 3] = 0;
  eq(r3(estimateBackground(d, w, h)), [1, 1, 1], "see-through padding isn't glass");
});

test("stain analysis: Auto levels and brightness from known pictures", () => {
  const lv = (...c: Parameters<typeof bands>) => {
    const { d, w, h } = bands(...c);
    return autoLevels(sampleTissue(d, w, h))!;
  };
  // glass 240, darkest tissue 40: a tone t becomes (t − 40)/200; gamma = √(ln that / ln 0.62), 0.7 to 1.6
  const g = (t: number) => lv([40, 240, 240, 240], [20, 40, 40, 40], [40, t, t, t]);
  eq(g(160), { black: [0.157, 0.157, 0.157], white: [0.941, 0.941, 0.941], gamma: 1.03 }, "middle tone 0.6: about right already");
  eq([g(100).gamma, g(180).gamma, g(60).gamma, g(200).gamma], [1.59, 0.86, 1.6, 0.7], "darker tissue is brightened, paler tissue darkened, within limits");
  const full = lv([20, 40, 60, 80], [80, 200, 150, 180]);
  eq(full.white, [0.784, 0.588, 0.706], "no glass in view: the brightest tissue is white");
  eq(full.black, [0.157, 0.157, 0.157], "one black point for all colours, so hues don't shift");
  const { d } = bands([1, 40, 40, 40]);
  eq(autoLevels(sampleTissue(d, 1, 40)), null, "too little tissue");
});

test("stain analysis: a large overview is sampled evenly", () => {
  const { d, w, h } = bands([100, 240, 240, 240], [100, 150, 80, 120]);
  const s = sampleTissue(d, w, h, 5000); // 20,000 pixels: every second one across and down
  eq([s.total, s.n, s.nBg], [5000, 2500, 2500], "a quarter of the pixels, half of them tissue");
  eq([...s.rgb.slice(0, 3), ...s.bg.slice(0, 3)], [150, 80, 120, 240, 240, 240], "their colours");
  eq(r3(s.od.slice(0, 3)), r3([150, 80, 120].map((v) => Math.log(240 / v))), "optical density against the glass");
});

test("stain analysis: the white point comes from glass all over a large slide", () => {
  const w = 400, d = new Uint8Array(w * w * 4).fill(255); // 160,000 pixels, more background than is kept
  for (let i = 0; i < w * w; i++) d.fill(i < (w * w) / 2.5 ? 240 : 230, i * 4, i * 4 + 3);
  for (let i = 0; i < 1000; i++) d.set([150, 80, 120], i * 4);
  const s = sampleTissue(d, w, w);
  eq([s.total, s.nBg], [160_000, 50_000], "every pixel looked at, 50,000 of the background kept");
  const bright = Array.from({ length: s.nBg }, (_, i) => s.bg[i * 3]).filter((v) => v === 240).length / s.nBg;
  near(bright, 63_000 / 159_000, 0.02, "in the same mix as on the slide (40 % brighter glass), not only the top of it");
  eq(autoLevels(s)!.white[0], 0.902, "so white is the glass most of the slide has (230)");
});

test("stain analysis: faint pixels are used only when there are too few strong ones", () => {
  // strong pixels: stains A and B; faint ones (one colour below 0.15): stain C
  const A = [0.6, 0.6, 0.53], B = [0.3, 0.9, 0.316], C = [0.05, 0.3, 0.6];
  const run = (strong: number, faint: number) => {
    const n = strong + faint, od = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const v = i < strong ? (i % 2 ? A : B) : i % 2 ? C : [0.1, 0.6, 0.2], c = 1 + (i % 10) / 25;
      od.set(v.map((x) => x * c), i * 3);
    }
    return macenko({ od, rgb: new Uint8Array(n * 3), n, bg: new Uint8Array(0), nBg: 0, total: n, i0: [1, 1, 1] })!.vectors;
  };
  const n = (v: number[]) => r3(v.map((x) => x / Math.hypot(...v)));
  eq(run(200, 100).map(r3), [n(A), n(B)], "200 strong pixels: exactly their two stains");
  eq(run(0, 400).map(r3), [n([0.1, 0.6, 0.2]), n(C)], "a pale slide with none: the faint pixels' two stains");
});

test("stain analysis: no guess from almost no tissue", () => {
  const s = sampleTissue(bands([50, 240, 240, 240], [50, 230, 150, 190]).d, 100, 100);
  eq([detectStainType(s, null, 0.001).stainType, detectStainType(s, null, 0.5).stainType], ["unknown", "he"], "0.1 % of the slide, and half of it");
});

test("stain analysis: percentiles, eigenvectors and stain strengths", () => {
  eq([percentile([3, 1, 2], 0), percentile([3, 1, 2], 100), percentile([3, 1, 2], 150), percentile([7], 99)], [1, 3, 3, 7], "ends");
  ok(Number.isNaN(percentile([], 50)), "of nothing");
  const m = [4, 1, 2, 1, 3, 0.5, 2, 0.5, 5];
  const { values, vectors } = eigenSym3(m);
  near(values[0] + values[1] + values[2], 12, 1e-9, "eigenvalues add up to the trace");
  vectors.forEach((v, i) => {
    near(Math.hypot(...v), 1, 1e-9, `vector ${i} has length 1`);
    ok(mulVec(m, v).every((x, k) => Math.abs(x - values[i] * v[k]) < 1e-9), `A·v = λ·v (${i})`);
  });
  eq(eigenSym3([1, 0, 0, 0, 3, 0, 0, 0, 2]).values, [3, 2, 1], "largest first");
  // 101 pixels with 0 … 1 of stain A and twice that of stain B
  const n = 101, od = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) od.set([i / 100, (2 * i) / 100, 0], i * 3);
  const s: TissueSample = { od, rgb: new Uint8Array(n * 3), n, bg: new Uint8Array(0), nBg: 0, total: n, i0: [1, 1, 1] };
  eq(r3(stainMaxC(s, [[1, 0, 0], [0, 1, 0]])!), [0.99, 1.98], "99th percentile of each stain");
  eq(stainMaxC(s, [[1, 0, 0], [1, 0, 0]]), null, "one stain twice");
  eq([macenko(s), macenko({ ...s, n: 49 })], [null, null], "a single colour has no two stains; nor has a handful of pixels");
});

test("stain analysis: H&E is told from its stain vectors, haematoxylin first", () => {
  const h = 160, w = 160, d = new Uint8Array(w * h * 4);
  const [H, E] = NORM_REF.vectors;
  for (let i = 0; i < w * h; i++) {
    const x = i % w, c = i % 2 ? [0.4 + (i % 9) / 8, 0.3] : [0.3, 0.4 + (i % 7) / 8];
    d.set(x < 40 ? [245, 243, 240, 255] : [...[0, 1, 2].map((k) => Math.round([245, 243, 240][k] * Math.exp(-H[k] * c[0] - E[k] * c[1]))), 255], i * 4);
  }
  const a = analyseRgba(d, w, h);
  eq([a.width, a.height, a.tissueFraction, a.stainType, a.subtype], [160, 160, 0.75, "he", null], "three quarters tissue, H&E");
  eq(a.background, r3([245 / 255, 243 / 255, 240 / 255]), "the glass");
  ok(a.vectors![0][0] > a.vectors![1][0] && a.maxC!.length === 2, "the stain that takes most red first");
  eq([stainLabel("hdab"), stainLabel("special"), stainLabel("unknown"), stainLabel(null)], ["H-DAB (IHC)", "Special stain", "Unknown", "—"], "names");
});
