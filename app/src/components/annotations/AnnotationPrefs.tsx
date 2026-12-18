/**
 * Preferences ▸ Pins & shapes (settings.annotations). Owner: annotations (CONTRACTS.md).
 */
import { useEffect, useRef } from "react";
import { MARKERS, PIN_EDGE_COLORS, PIN_EDGES, useSettings, type Marker } from "../../lib/settings";
import { drawMarker, edgeColor } from "../../lib/annotations";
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

/** a small picture of a marker look, drawn with the slide's own drawing code */
function MarkerPreview({ m, color, edge, edgeMode }: { m: Marker; color: string; edge: number; edgeMode: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    const ctx = cv?.getContext("2d");
    if (!cv || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = cv.height = 40 * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, 40, 40);
    const centred = m === "bullseye" || m === "crosshair";
    // the panel is dark: adaptive shows the white edge here
    drawMarker(ctx, m, centred ? 20 : 12, centred ? 20 : 32, color, 18, false, edge, edgeColor(edgeMode === "black" ? "black" : "white", null));
  }, [m, color, edge, edgeMode]);
  return <canvas ref={ref} width={40} height={40} style={{ width: 40, height: 40 }} aria-hidden />;
}

function MarkerPicker({ value, onChange, label }: { value: Marker; onChange: (m: Marker) => void; label: string }) {
  const a = useSettings((s) => s.s.annotations);
  return (
    <div className="ann-markers" role="group" aria-label={label}>
      {MARKERS.map(([m, name]) => (
        <button key={m} type="button" className={`ann-marker ${value === m ? "on" : ""}`} aria-pressed={value === m} title={name} onClick={() => onChange(m)}>
          <MarkerPreview m={m} color={a.defaultColor} edge={a.pinEdge} edgeMode={a.pinEdgeColor} />
          <span>{name}</span>
        </button>
      ))}
    </div>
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
          <MarkerPicker label="Pin look" value={a.pinLook ?? "pushpin"} onChange={(m) => set({ pinLook: m })} />
        </PrefRow>
        <PrefRow label="Flag look" help="How flags are drawn here. Saved files still hold an ordinary flag.">
          <MarkerPicker label="Flag look" value={a.flagLook ?? "flag"} onChange={(m) => set({ flagLook: m })} />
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
