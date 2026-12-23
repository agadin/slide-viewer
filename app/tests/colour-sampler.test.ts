// Colour sampler (SPEC.md ▸ Colour sampler): colour words, comparisons, and "off by default, nothing changes".
import { eq, ok, test } from "./harness";
import { colourName, compareColours, describeReading, distinctShown, meanRgb, toHex, type Rgb } from "../src/lib/colourSample";
import { a11yDefaults, mergeSettings } from "../src/lib/settings";
import { HISTORY_MAX, pickedComparison, takeSample, togglePicked, useSampler } from "../src/lib/sampler";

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
  for (let r = 0; r < 256; r += 17)
    for (let g = 0; g < 256; g += 17)
      for (let b = 0; b < 256; b += 17) {
        const c: Rgb = [r, g, b];
        for (const st of ["simple", "detailed"] as const) ok(!banned.test(colourName(c, st)), colourName(c, st));
        ok(!banned.test(compareColours([240, 160, 200], c)), compareColours([240, 160, 200], c));
      }
});

test("colour sampler: comparisons in words", () => {
  eq(compareColours([240, 160, 200], [75, 60, 140]), "much darker and more purple");
  eq(compareColours([75, 60, 140], [76, 61, 140]), "about the same colour");
  eq(compareColours([200, 200, 200], [100, 100, 100]), "much darker");
});

test("colour sampler: mean colour ignores transparent (off-slide) pixels", () => {
  eq(meanRgb([10, 20, 30, 255, 30, 40, 50, 255, 255, 255, 255, 0]), [20, 30, 40]);
  eq(meanRgb([1, 2, 3, 0]), null);
});

test("colour sampler: the shown colour only when adjustments change it", () => {
  eq(distinctShown([100, 100, 100], [101, 100, 99]), null);
  eq(distinctShown([100, 100, 100], [128, 128, 128]), [128, 128, 128]);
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
