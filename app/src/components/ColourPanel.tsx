/**
 * Right panel ▸ Colour tab (SPEC.md ▸ Colour sampler). The tab exists only while Preferences ▸ Accessibility ▸
 * Colour sampler is on. It shows the latest sample in words, the reference A, a comparison of two ticked
 * samples, and this slide's history (in memory, this session only).
 */
import type { ReactNode } from "react";
import { useSettings } from "../lib/settings";
import { useStore } from "../lib/store";
import { compareColours, nameWithHex, rgbText, toHex, type Rgb } from "../lib/colourSample";
import { clearHistory, pickedComparison, readColour, setRefA, takeSample, togglePicked, useSampler, type Sample } from "../lib/sampler";
import { getActiveViewer } from "./viewer/viewerHandle";
import { setEyedropper } from "./viewer/ColourSampler";
import { announce } from "../lib/announce";
import "./viewer/sampler.css";

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  const id = `cs-sec-${title.toLowerCase().replace(/[^a-z]+/g, "-")}`;
  return (
    <section className="adj-sec" aria-labelledby={id}>
      <div className="adj-sec-h">
        <h3 id={id} className="sv-h2" style={{ flex: 1 }}>
          {title}
        </h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

const Swatch = ({ c, big }: { c: Rgb; big?: boolean }) => <span className={`sv-swatch ${big ? "big" : ""}`} style={{ background: toHex(c) }} aria-hidden="true" />;

export function ColourPanel() {
  const style = useSettings((s) => s.s.a11y.samplerNames) ?? "simple";
  const hover = useSettings((s) => s.s.a11y.samplerHover);
  const eyedropper = useSampler((s) => s.eyedropper);
  const history = useSampler((s) => s.history);
  const refA = useSampler((s) => s.refA);
  const picked = useSampler((s) => s.picked);
  const hasSlide = useStore((s) => !!s.slide.info);
  const latest = history[0] ?? null;
  const comparison = useSampler(() => pickedComparison());

  /** sample at the view centre (the cross-hair's spot) from the panel */
  const sampleCentre = (asRef: boolean) => {
    const a = getActiveViewer();
    if (!a) return;
    const el = a.viewer.container;
    takeSample(readColour(a.viewer, el.clientWidth / 2, el.clientHeight / 2), asRef);
  };

  return (
    <div className="adj">
      <div className="adj-head">
        <button className={`btn ${eyedropper ? "on" : ""}`} aria-pressed={eyedropper} disabled={!hasSlide} onClick={() => setEyedropper(!eyedropper)} title="Eyedropper (I): click the slide to sample; Shift-click keeps it as A">
          Eyedropper (I)
        </button>
        <button className="btn" disabled={!hasSlide} onClick={() => sampleCentre(false)} title="Sample the centre of the view, where the keyboard cross-hair is (K)">
          Sample centre (K)
        </button>
      </div>

      <Section title="Latest sample">
        {latest ? (
          <Reading s={latest} style={style} />
        ) : (
          <p className="muted">
            No samples yet. Press <b>I</b> and click the slide, press <b>K</b> to sample under the keyboard cross-hair, or hold <b>⌥</b> (Alt) to peek.
            {hover ? " The label next to the pointer shows the colour as you move." : ""}
          </p>
        )}
        {latest && refA && latest.id !== refA.id && (
          <p className="cs-compare">
            #{latest.n} compared with A: {compareColours(refA.raw, latest.raw)}
          </p>
        )}
      </Section>

      <Section
        title="Reference A"
        aside={
          refA && (
            <button className="btn ghost" onClick={() => (setRefA(null), announce("Reference A cleared."))}>
              Clear
            </button>
          )
        }
      >
        {refA ? (
          <div className="cs-current">
            <Swatch c={refA.raw} />
            <span className="cs-text">
              A = #{refA.n}, {nameWithHex(refA.raw, style)}
            </span>
          </div>
        ) : (
          <p className="muted">Keep a sample as A (⇧K, Shift-click with the eyedropper, or “Set as A” below), and every later sample is compared with it.</p>
        )}
      </Section>

      <Section
        title="History"
        aside={
          history.length > 0 && (
            <button className="btn ghost" onClick={() => (clearHistory(), announce("Colour samples cleared."))}>
              Clear
            </button>
          )
        }
      >
        {history.length ? (
          <>
            <p className="muted">Tick two samples to compare them. Samples are kept for this slide until you open another one.</p>
            {comparison && (
              <p className="cs-compare" role="status">
                {comparison}
              </p>
            )}
            <ul className="cs-history" aria-label="Colour samples">
              {history.map((s) => (
                <li key={s.id}>
                  <input
                    type="checkbox"
                    checked={picked.includes(s.id)}
                    onChange={() => togglePicked(s.id)}
                    aria-label={`Compare sample ${s.n}: ${nameWithHex(s.raw, style)}`}
                  />
                  <Swatch c={s.raw} />
                  <span className="grow">
                    <b>#{s.n}</b> {nameWithHex(s.raw, style)}
                    {s.shown && <> · shown as {nameWithHex(s.shown, style)}</>}
                    {refA?.id === s.id && <b> (A)</b>}
                  </span>
                  {refA?.id !== s.id && (
                    <button className="btn ghost" onClick={() => (setRefA(s), announce(`Sample ${s.n} kept as A.`))} aria-label={`Set sample ${s.n} as A`}>
                      Set as A
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="muted">Nothing sampled on this slide yet.</p>
        )}
      </Section>
    </div>
  );
}

function Reading({ s, style }: { s: Sample; style: "simple" | "detailed" }) {
  return (
    <>
      <div className="cs-current">
        <Swatch c={s.raw} big />
        <div>
          <div className="cs-text">
            #{s.n}: {nameWithHex(s.raw, style)}
          </div>
          <div className="cs-values">{rgbText(s.raw)}</div>
        </div>
      </div>
      {s.shown && (
        <div className="cs-current">
          <Swatch c={s.shown} big />
          <div>
            <div className="cs-text">Shown with adjustments: {nameWithHex(s.shown, style)}</div>
            <div className="cs-values">{rgbText(s.shown)}</div>
          </div>
        </div>
      )}
    </>
  );
}
