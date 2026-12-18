/**
 * Preferences ▸ Pins & shapes (settings.annotations). Owner: annotations (CONTRACTS.md).
 */
import { PIN_EDGE_COLORS, PIN_EDGES, useSettings } from "../../lib/settings";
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
