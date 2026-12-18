/**
 * Preferences ▸ Pins & shapes (settings.annotations). Owner: annotations (CONTRACTS.md).
 */
import { useEffect, useRef } from "react";
import { MARKERS, PIN_EDGE_COLORS, PIN_EDGES, useSettings, type Marker } from "../../lib/settings";
import { canvasLuma, drawMarker, edgeColor, markerGeom, PIN_SIZE } from "../../lib/annotations";
import { PIN_COLORS } from "../../lib/ndpa";
import { Check, PrefGroup, PrefRow, Seg } from "../prefsUi";
import "./annotations.css";

const DELAYS: [string, string][] = [
  ["500", "0.5 s"],
  ["1000", "1 s"],
  ["3000", "3 s"],
];

/** link colours offered for slide descriptions (all readable on the dark panel) */
const LINK_COLORS: [string, string][] = [
  ["#6cb8ff", "blue"],
  ["#5fd38d", "green"],
  ["#ffd24d", "yellow"],
  ["#ff9f43", "orange"],
  ["#ff7ab6", "pink"],
  ["#ffffff", "white"],
];

type Stain = "he" | "toluidine" | "ihc" | "reticulin";
const STAINS: { id: Stain; label: string }[] = [
  { id: "he", label: "H&E" },
  { id: "toluidine", label: "Toluidine blue" },
  { id: "ihc", label: "IHC (DAB)" },
  { id: "reticulin", label: "Silver reticulin" },
];
/** a soft wash in each stain's colours (as Micro Speed Grader's preview), plus the colour of its nuclei */
const STAIN_WASH: Record<Stain, { stops: string[]; bloom: [string, string]; nuclei: string }> = {
  he: { stops: ["#f3cfe0", "#e6aacb", "#d48bb6", "#c27aa8"], bloom: ["rgba(150,95,190,0.35)", "rgba(255,225,235,0.5)"], nuclei: "#3f1f5c" },
  toluidine: { stops: ["#dbe3f5", "#b7c6ea", "#95a9de", "#7f8fd0"], bloom: ["rgba(150,90,190,0.35)", "rgba(235,242,255,0.5)"], nuclei: "#25206a" },
  ihc: { stops: ["#f2efec", "#e3e2ea", "#cfd3e6", "#c9b8a6"], bloom: ["rgba(150,95,45,0.35)", "rgba(170,185,225,0.4)"], nuclei: "#5a3818" },
  reticulin: { stops: ["#efe4c2", "#dccb98", "#c7ae74", "#9c8558"], bloom: ["rgba(60,50,35,0.3)", "rgba(250,240,210,0.5)"], nuclei: "#231d15" },
};

function drawWash(ctx: CanvasRenderingContext2D, w: number, h: number, stain: Stain) {
  const { stops, bloom } = STAIN_WASH[stain];
  const g = ctx.createLinearGradient(0, 0, w, h);
  stops.forEach((c, i) => g.addColorStop(i / (stops.length - 1), c));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, w, h);
  for (const [x, y, r, c] of [
    [w * 0.72, h * 0.25, w * 0.35, bloom[0]],
    [w * 0.2, h * 0.85, w * 0.3, bloom[1]],
  ] as [number, number, number, string][]) {
    const b = ctx.createRadialGradient(x, y, 0, x, y, r);
    b.addColorStop(0, c);
    b.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = b;
    ctx.fillRect(0, 0, w, h);
  }
}

/** a nucleus: a soft dark blob, so the preview shows markers on dark structures as well as pale ones */
function drawNucleus(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
  const g = ctx.createRadialGradient(x - r * 0.3, y - r * 0.3, r * 0.2, x, y, r);
  g.addColorStop(0, color);
  g.addColorStop(0.85, color);
  g.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.ellipse(x, y, r * 1.15, r, 0.4, 0, Math.PI * 2);
  ctx.fill();
}

/**
 * The pin and flag looks, in the current colour and edge, over a stained-tissue wash: each on a dark
 * nucleus and on pale tissue (so the adaptive edge shows both ways). Click for the next stain.
 */
function MarkerPreview() {
  const ref = useRef<HTMLCanvasElement>(null);
  const a = useSettings((s) => s.s.annotations);
  const set = (p: Partial<typeof a>) => useSettings.getState().setSection("annotations", p);
  const stain: Stain = STAINS.some((t) => t.id === a.previewStain) ? (a.previewStain as Stain) : "he";
  const next = () => set({ previewStain: STAINS[(STAINS.findIndex((t) => t.id === stain) + 1) % STAINS.length].id });
  useEffect(() => {
    const c = ref.current;
    const ctx = c?.getContext("2d", { willReadFrequently: true });
    if (!c || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawWash(ctx, w, h, stain);
    const nuclei = STAIN_WASH[stain].nuclei;
    const items: { look: Marker; dark: boolean; caption: string }[] = [
      { look: a.pinLook ?? "pushpin", dark: true, caption: "pin" },
      { look: a.pinLook ?? "pushpin", dark: false, caption: "pin" },
      { look: a.flagLook ?? "flag", dark: true, caption: "flag" },
      { look: a.flagLook ?? "flag", dark: false, caption: "flag" },
    ];
    const step = (w - 80) / (items.length - 1);
    const pts = items.map((_, i) => ({ x: 40 + i * step, y: h * 0.6 }));
    items.forEach((it, i) => it.dark && drawNucleus(ctx, pts[i].x, pts[i].y, 11, nuclei));
    // a few more nuclei, for the look of tissue
    for (const [fx, fy, r] of [[0.12, 0.22, 7], [0.5, 0.18, 6], [0.86, 0.3, 8], [0.62, 0.86, 6], [0.3, 0.9, 5]] as const) drawNucleus(ctx, w * fx, h * fy, r, nuclei);
    const luma = canvasLuma(ctx, dpr);
    items.forEach((it, i) => {
      const { x, y } = pts[i];
      const g = markerGeom(it.look, { x, y }, PIN_SIZE);
      const col = edgeColor(a.pinEdgeColor, luma(Math.min(x, g.head.x - g.r), Math.min(y, g.head.y - g.r), Math.max(x, g.head.x + g.r), Math.max(y, g.head.y + g.r)));
      drawMarker(ctx, it.look, x, y, a.defaultColor, PIN_SIZE, false, a.pinEdge, col);
      ctx.font = '600 9.5px "IBM Plex Mono", ui-monospace, monospace';
      const cap = it.caption;
      const tw = ctx.measureText(cap).width;
      ctx.fillStyle = "rgba(15,15,15,0.6)";
      ctx.fillRect(x - tw / 2 - 3, h - 15, tw + 6, 13);
      ctx.fillStyle = "#fff";
      ctx.fillText(cap, x - tw / 2, h - 5);
    });
  }, [a.pinLook, a.flagLook, a.defaultColor, a.pinEdge, a.pinEdgeColor, stain]);
  const label = STAINS.find((t) => t.id === stain)!.label;
  return (
    <button type="button" className="preview-strip" onClick={next} title="Pins and flags on this stain: click to try the next stain">
      <span className="pl">
        Preview · {label} <span className="nx" aria-hidden>›</span>
      </span>
      <canvas ref={ref} aria-hidden />
    </button>
  );
}

export function AnnotationPrefs() {
  const a = useSettings((s) => s.s.annotations);
  const set = (p: Partial<typeof a>) => useSettings.getState().setSection("annotations", p);
  return (
    <>
      <PrefGroup title="New pins and shapes">
        <PrefRow label="Colour" help="Pins use NDP.view's pin colours, so they look the same there.">
          <div className="ann-colors">
            {PIN_COLORS.map((c) => (
              <button
                key={c.hex}
                className={`ann-swatch ${a.defaultColor === c.hex ? "on" : ""}`}
                style={{ background: c.hex }}
                title={c.name}
                aria-label={c.name}
                onClick={() => set({ defaultColor: c.hex })}
              />
            ))}
          </div>
        </PrefRow>
        <PrefRow label="Pin look" help="How pins are drawn here. Saved files still hold an ordinary pin, so NDP.view2 and grading see no difference.">
          <Seg value={a.pinLook ?? "pushpin"} options={MARKERS} onChange={(m) => set({ pinLook: m })} />
        </PrefRow>
        <PrefRow label="Flag look" help="How flags are drawn here. Saved files still hold an ordinary flag.">
          <Seg value={a.flagLook ?? "flag"} options={MARKERS} onChange={(m) => set({ flagLook: m })} />
        </PrefRow>
        <PrefRow label="Pin edge" help="An outline round pins and flags, so they stand out from the slide. Thicker is easier to see, thinner covers less of the slide.">
          <Seg
            value={String(a.pinEdge)}
            options={PIN_EDGES.some(([v]) => v === String(a.pinEdge)) ? PIN_EDGES : [...PIN_EDGES, [String(a.pinEdge), `${a.pinEdge} px`]]}
            onChange={(v) => set({ pinEdge: Number(v) })}
          />
        </PrefRow>
        <PrefRow label="Edge colour" help="Adaptive picks black on pale parts of the slide and white on dark ones, for each pin.">
          <Seg value={a.pinEdgeColor ?? "auto"} options={PIN_EDGE_COLORS} onChange={(v) => set({ pinEdgeColor: v as typeof a.pinEdgeColor })} />
        </PrefRow>
        <PrefRow label="Titles">
          <Check checked={a.showTitles} onChange={(v) => set({ showTitles: v })}>
            Show titles on the slide
          </Check>
        </PrefRow>
        <MarkerPreview />
      </PrefGroup>
      <PrefGroup title="Slide descriptions">
        <PrefRow label="Link colour" help="Links to pins and shapes in the Description tab are bold words in this colour.">
          <div className="ann-colors">
            {LINK_COLORS.map(([hex, name]) => (
              <button
                key={hex}
                className={`ann-swatch ${a.linkColor === hex ? "on" : ""}`}
                style={{ background: hex }}
                title={name}
                aria-label={`Link colour ${name}`}
                aria-pressed={a.linkColor === hex}
                onClick={() => set({ linkColor: hex })}
              />
            ))}
            <input type="color" value={a.linkColor} title="Any colour" aria-label="Any link colour" onChange={(e) => set({ linkColor: e.target.value })} />
          </div>
        </PrefRow>
      </PrefGroup>
      <PrefGroup title="Saving">
        <PrefRow
          label="Autosave after"
          help="Annotations save as <slide>.ndpa next to the slide (NDP.view's format), keeping the previous version as .ndpa.bak. A read-only folder saves to the app's data folder instead."
        >
          <Seg value={String(a.autosaveMs)} options={DELAYS.some(([v]) => v === String(a.autosaveMs)) ? DELAYS : [...DELAYS, [String(a.autosaveMs), `${a.autosaveMs} ms`]]} onChange={(v) => set({ autosaveMs: Number(v) })} />
        </PrefRow>
      </PrefGroup>
    </>
  );
}
