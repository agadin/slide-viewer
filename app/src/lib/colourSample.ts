/**
 * Colour sampler (Preferences ▸ Accessibility ▸ Colour sampler): describes a colour of the SLIDE in words for
 * colour-blind and low-vision students. Pure functions, no DOM (tested in tests/colour-sampler.test.ts).
 *
 * EXAM-SAFE BY DESIGN (SPEC.md ▸ Colour sampler): every word here describes a colour only (hue, lightness,
 * how greyish), never a stain, structure or tissue. Don't add words such as "nucleus", "eosin" or "DAB" here.
 *
 * Names come from OKLCH (perceptual lightness L 0–1, chroma C, hue h in degrees), so "dark" and "pale" match
 * what people see, and nearby colours keep the same name.
 */

export type Rgb = [number, number, number];
export type NameStyle = "simple" | "detailed";

// ---------------------------------------------------------------- colour maths

const lin = (c: number) => {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
};

/** sRGB bytes → OKLab [L, a, b] */
export function oklab([r8, g8, b8]: Rgb): [number, number, number] {
  const r = lin(r8), g = lin(g8), b = lin(b8);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/** sRGB bytes → OKLCH { L 0–1, C ≥ 0, h 0–360 } */
export function oklch(c: Rgb): { L: number; C: number; h: number } {
  const [L, a, b] = oklab(c);
  return { L, C: Math.hypot(a, b), h: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360 };
}

export const toHex = (c: Rgb) => "#" + c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("").toUpperCase();

/** mean colour of RGBA bytes, ignoring transparent pixels (off the slide); null when there are none */
export function meanRgb(d: ArrayLike<number>): Rgb | null {
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i + 3 < d.length; i += 4) {
    if (d[i + 3] < 128) continue;
    r += d[i];
    g += d[i + 1];
    b += d[i + 2];
    n++;
  }
  return n ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : null;
}

// ---------------------------------------------------------------- names

/** the hue word for OKLCH, before lightness words are added */
function hueWord(L: number, C: number, h: number, style: NameStyle): string {
  const d = style === "detailed";
  // how pure the colour is, whatever its lightness: a pure red is about 0.4 from bright to nearly black, browns
  // are about 0.25 or less
  const purity = C / L;
  // reds and pinks wrap round 0°
  if (h >= 345 || h < 20) {
    if (L >= 0.72) return d && C < 0.09 ? "rose" : "pink";
    if (L < 0.45) return d ? "maroon" : "red";
    return d ? (C < 0.12 ? "dusty pink" : "crimson") : h >= 345 ? "pink" : "red";
  }
  if (h < 45) {
    if (L >= 0.72) return d ? "salmon" : h >= 35 && C >= 0.14 ? "orange" : "pink"; // coral is orange, not pink
    // a dark red is brown only when it's dull; near orange, so are the lighter dull ones (sienna)
    if (L < 0.5 ? purity < 0.3 : L < 0.62 && h >= 38 && purity < 0.26) return d ? "red-brown" : "brown";
    return "red";
  }
  if (h < 75) {
    if (L < 0.62) return d ? (h < 60 ? "red-brown" : "brown") : "brown";
    if (L < 0.72 && C < 0.12) return d ? "tan" : "brown";
    return d && L >= 0.85 ? "peach" : "orange";
  }
  if (h < 115) {
    if (L < 0.6) return d ? "olive brown" : "brown";
    if (L < 0.75 && C < 0.12) return d ? "golden brown" : "brown";
    return d && L >= 0.9 && C < 0.1 ? "cream" : "yellow";
  }
  if (h < 170) return d && h < 130 ? "yellow-green" : "green";
  if (h < 225) return "teal";
  if (h < 268) return "blue";
  if (h < 282) return d ? "blue-purple" : h < 275 ? "blue" : "purple";
  if (h < 315) {
    if (!d) return "purple";
    if (L >= 0.7) return "lilac";
    return h < 295 ? "violet" : "purple";
  }
  // 315–345: between purple and pink
  if (!d) return L >= (h >= 335 ? 0.55 : 0.7) ? "pink" : "purple";
  return L >= 0.75 ? "pink" : "magenta";
}

/** "dark purple", "very pale pink", "light grey", "white" … */
export function colourName(c: Rgb, style: NameStyle = "simple"): string {
  const { L, C, h } = oklch(c);
  // neutrals (greys need a little more chroma to count as a colour when they're dark)
  if (C < 0.025 || (L < 0.3 && C < 0.04)) {
    if (L >= 0.95) return "white";
    if (L >= 0.85) return "near white";
    if (L < 0.2) return "black";
    if (L < 0.3) return "near black";
    return L >= 0.72 ? "light grey" : L < 0.45 ? "dark grey" : "grey";
  }
  if (L < 0.2) return "black";
  const word = hueWord(L, C, h, style);
  // vivid colours are bright by nature (pure yellow isn't "pale"), so lightness words need lower chroma there
  const tone =
    L >= 0.93 && C < 0.12 ? "very pale" : L >= 0.82 && C < 0.15 ? "pale" : L >= 0.7 && C < 0.2 ? "light"
    : L < 0.32 ? "very dark" : L < 0.47 && !(L >= 0.4 && C > 0.2) ? "dark" : "";
  // these words already carry their lightness ("pale cream" adds nothing)
  const toneUsed = ["maroon", "cream", "peach"].includes(word) ? "" : tone;
  const greyish = C < 0.05 && !/grey|brown|tan|rose|dusty/.test(word) ? "greyish " : "";
  return `${toneUsed ? toneUsed + " " : ""}${greyish}${word}`.trim();
}

// ---------------------------------------------------------------- compare

/**
 * How `b` differs from `a` in words ("much darker and more purple", "about the same colour"): lightness,
 * hue (named by b's hue word) and chroma (more colourful / greyer).
 */
export function compareColours(a: Rgb, b: Rgb): string {
  const A = oklch(a), B = oklch(b);
  const [, a1, b1] = oklab(a), [, a2, b2] = oklab(b);
  const dL = B.L - A.L, dC = B.C - A.C;
  if (Math.hypot(dL, a2 - a1, b2 - b1) < 0.02) return "about the same colour";
  const parts: string[] = [];
  if (Math.abs(dL) >= 0.03) parts.push(`${Math.abs(dL) >= 0.15 ? "much " : ""}${dL > 0 ? "lighter" : "darker"}`);
  // hue: only when both have a colour; named by where B's hue lies ("more purple"), never by stain
  if (A.C >= 0.04 && B.C >= 0.04) {
    const dh = Math.abs(((B.h - A.h + 540) % 360) - 180);
    const wa = hueWord(A.L, A.C, A.h, "simple"), wb = hueWord(B.L, B.C, B.h, "simple");
    if (dh >= 10) parts.push(wa !== wb ? `more ${wb}` : "a slightly different shade");
  }
  if (Math.abs(dC) >= 0.025) parts.push(dC > 0 ? "more colourful" : "greyer");
  if (!parts.length) return "nearly the same colour";
  return parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
}

// ---------------------------------------------------------------- a whole reading

export interface ColourReading {
  /** the slide's own colour (before Adjust) */
  raw: Rgb;
  /** what's on screen after Adjust; null when no adjustment is on or it gives the same colour */
  shown: Rgb | null;
}

/** "dark purple (#5A3C8C)" */
export const nameWithHex = (c: Rgb, style: NameStyle) => `${colourName(c, style)} (${toHex(c)})`;
export const rgbText = (c: Rgb) => `RGB ${c.map((v) => Math.round(v)).join(", ")}`;

/** the one-line text for a label or an announcement */
export function describeReading(r: ColourReading, style: NameStyle): string {
  const raw = nameWithHex(r.raw, style);
  if (!r.shown) return raw;
  return `${raw}; shown as ${nameWithHex(r.shown, style)} with adjustments`;
}

/** the shown colour only when it differs from the raw one by more than rounding */
export function distinctShown(raw: Rgb, shown: Rgb | null): Rgb | null {
  if (!shown) return null;
  return Math.max(Math.abs(raw[0] - shown[0]), Math.abs(raw[1] - shown[1]), Math.abs(raw[2] - shown[2])) > 2 ? shown : null;
}
