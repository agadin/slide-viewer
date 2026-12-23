/**
 * Colour sampler on the slide (SPEC.md ▸ Colour sampler). SlideViewer mounts this ONLY while Preferences ▸
 * Accessibility ▸ Colour sampler is on, so with it off none of this exists (no keys, no listeners, no label).
 *
 *   I        eyedropper on / off: a click samples (⇧-click keeps it as A); drag still pans, scroll still zooms
 *   K / ⇧K   sample under the keyboard cross-hair (or the view centre), ⇧ keeps it as A
 *   hold ⌥   peek: a label with the colour under the pointer while ⌥ is down
 *   hover    a live label under the pointer (Preferences ▸ Accessibility ▸ Live hover readout)
 *   Esc      leaves the eyedropper
 *
 * Taken samples (click, K) are announced; hover and peek never are, so screen readers aren't flooded.
 * The label is aria-hidden: the announcement and the Colour tab carry the same text.
 */
import { useEffect, useRef, useState } from "react";
import { useViewer } from "../../lib/viewerContext";
import { useSettings } from "../../lib/settings";
import { useStore } from "../../lib/store";
import { useAnnUi } from "../../lib/annotations";
import { characterKeyBlocked } from "../../lib/keys";
import { announce } from "../../lib/announce";
import { compareColours, nameWithHex, toHex, type ColourReading } from "../../lib/colourSample";
import { installSamplerReset, readColour, takeSample, useSampler } from "../../lib/sampler";
import "./sampler.css";

const typing = (t: EventTarget | null) => {
  const el = t as HTMLElement | null;
  return !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable);
};

/** turn the eyedropper on or off (also from the Colour tab) */
export function setEyedropper(on: boolean) {
  if (useSampler.getState().eyedropper === on) return;
  // the eyedropper replaces the drawing tools while it's on
  if (on && useStore.getState().annotations.tool !== "pan") useStore.getState().setTool("pan");
  useSampler.setState({ eyedropper: on, live: null });
  announce(on ? "Eyedropper on. Click the slide to sample a colour; Shift-click keeps it as A. Esc or I to leave." : "Eyedropper off.");
}

/** a label to draw: a reading at a spot, and whether it was taken (stays until the view or pointer moves) */
interface Shown {
  r: ColourReading;
  x: number;
  y: number;
  n?: number;
  /** extra room below the spot (the cross-hair has a hint line there) */
  below?: number;
}

export function ColourSampler() {
  const { viewer, host, onFrame } = useViewer();
  const a = useSettings((s) => s.s.a11y);
  const eyedropper = useSampler((s) => s.eyedropper);
  const peek = useSampler((s) => s.peek);
  const refA = useSampler((s) => s.refA);
  const [shown, setShown] = useState<Shown | null>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const overlay = useRef<HTMLDivElement>(null);

  useEffect(() => installSamplerReset(), []);

  // leave the eyedropper when a drawing tool is picked
  useEffect(
    () =>
      useStore.subscribe((s, prev) => {
        if (s.annotations.tool !== prev.annotations.tool && s.annotations.tool !== "pan") useSampler.setState({ eyedropper: false });
      }),
    [],
  );

  // the live label (hover, peek, eyedropper): re-read under the pointer as it moves and as the view changes
  const wantsLive = a.samplerHover || peek || eyedropper;
  useEffect(() => {
    if (!viewer || !host) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const p = pointer.current;
      if (!p || !wantsLive) return;
      const r = readColour(viewer, p.x, p.y);
      setShown(r ? { r, x: p.x, y: p.y } : null);
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    const rel = (e: PointerEvent) => {
      const b = host.getBoundingClientRect();
      return { x: e.clientX - b.left, y: e.clientY - b.top };
    };
    const move = (e: PointerEvent) => {
      if (e.pointerType === "touch" && !useSampler.getState().eyedropper) return;
      pointer.current = rel(e);
      if (wantsLive) schedule();
      else setShown((s) => (s && s.n !== undefined ? null : s)); // a taken sample's label goes when the pointer moves
    };
    const leave = () => {
      pointer.current = null;
      setShown(null);
    };
    const wrap = host.parentElement ?? host;
    wrap.addEventListener("pointermove", move);
    wrap.addEventListener("pointerleave", leave);
    const off = onFrame(() => {
      if (wantsLive) schedule();
    });
    if (!wantsLive) setShown(null);
    else schedule();
    return () => {
      wrap.removeEventListener("pointermove", move);
      wrap.removeEventListener("pointerleave", leave);
      off();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [viewer, host, onFrame, wantsLive]);

  // a sample taken at the cross-hair keeps its label until the view moves
  useEffect(() => {
    if (!shown || shown.n === undefined || wantsLive) return;
    let first = true;
    return onFrame(() => {
      if (first) first = false;
      else setShown(null);
    });
  }, [shown, wantsLive, onFrame]);

  // keys: I, K / ⇧K, ⌥ (peek), Esc (leave the eyedropper)
  useEffect(() => {
    if (!viewer || !host) return;
    const centre = () => ({ x: host.clientWidth / 2, y: host.clientHeight / 2 });
    const down = (e: KeyboardEvent) => {
      if (e.key === "Alt") {
        if (!useSampler.getState().peek) useSampler.setState({ peek: true });
        return;
      }
      if (e.defaultPrevented || typing(e.target) || useStore.getState().ui.menu) return;
      if (document.querySelector(".modal-backdrop, .sv-area-pick")) return;
      if (e.key === "Escape" && useSampler.getState().eyedropper) {
        e.preventDefault();
        e.stopPropagation();
        setEyedropper(false);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || characterKeyBlocked(e)) return;
      const k = e.key.toLowerCase();
      if (k === "i" && !e.shiftKey) {
        if (!useStore.getState().slide.info) return;
        e.preventDefault();
        setEyedropper(!useSampler.getState().eyedropper);
      } else if (k === "k") {
        if (!useStore.getState().slide.info) return;
        e.preventDefault();
        // at the cross-hair when it's on, else at the pointer over the slide, else the view centre
        const at = useAnnUi.getState().kbCursor ? centre() : (pointer.current ?? centre());
        const s = takeSample(readColour(viewer, at.x, at.y), e.shiftKey);
        // under the cross-hair's own hint line, so the two don't overlap
        setShown(s ? { r: s, x: at.x, y: at.y, n: s.n, below: useAnnUi.getState().kbCursor ? 34 : 0 } : null);
      }
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === "Alt") useSampler.setState({ peek: false });
    };
    const blur = () => useSampler.setState({ peek: false });
    // capture, so Esc reaches us before keys.ts turns the tool / selection / cross-hair off
    window.addEventListener("keydown", down, { capture: true });
    window.addEventListener("keyup", up);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", down, { capture: true });
      window.removeEventListener("keyup", up);
      window.removeEventListener("blur", blur);
      useSampler.setState({ peek: false });
    };
  }, [viewer, host]);

  // the eyedropper: a layer over the slide. A click (or tap) samples; a drag pans; the wheel zooms
  useEffect(() => {
    const el = overlay.current;
    if (!eyedropper || !el || !viewer || !host) return;
    let start: { x: number; y: number; id: number } | null = null;
    let last: { x: number; y: number } | null = null;
    let dragged = false;
    const rel = (e: { clientX: number; clientY: number }) => {
      const b = host.getBoundingClientRect();
      return { x: e.clientX - b.left, y: e.clientY - b.top };
    };
    const down = (e: PointerEvent) => {
      if (e.button !== 0) return;
      start = { ...rel(e), id: e.pointerId };
      last = rel(e);
      dragged = false;
      el.setPointerCapture(e.pointerId);
    };
    const move = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id || !last) return;
      const p = rel(e);
      if (!dragged && Math.hypot(p.x - start.x, p.y - start.y) < 5) return;
      dragged = true;
      const vp = viewer.viewport;
      const d = vp.getCenter(true); // a Point from OSD itself
      d.x = last.x - p.x;
      d.y = last.y - p.y;
      vp.panBy(vp.deltaPointsFromPixels(d, true), true);
      last = p;
    };
    const up = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      const p = rel(e);
      start = null;
      if (dragged) {
        viewer.viewport.applyConstraints();
        return;
      }
      const s = takeSample(readColour(viewer, p.x, p.y), e.shiftKey);
      if (s && !useSettings.getState().s.a11y.samplerHover) setShown({ r: s, x: p.x, y: p.y, n: s.n });
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const zps = useSettings.getState().s.viewer.zoomPerScroll || 1.2;
      const vp = viewer.viewport;
      const p = rel(e);
      const at = vp.getCenter(true);
      at.x = p.x;
      at.y = p.y;
      vp.zoomBy(e.deltaY < 0 ? zps : 1 / zps, vp.pointFromPixel(at, true));
      vp.applyConstraints();
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", () => (start = null));
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("wheel", wheel);
    };
  }, [eyedropper, viewer, host]);

  const label = shown && host ? <SampleLabel s={shown} refA={refA} w={host.clientWidth} h={host.clientHeight} /> : null;
  return (
    <>
      {eyedropper && <div ref={overlay} className="sv-sampler-layer" aria-hidden="true" />}
      {label}
    </>
  );
}

function SampleLabel({ s, refA, w, h }: { s: Shown; refA: ColourReading | null; w: number; h: number }) {
  const style = useSettings((st) => st.s.a11y.samplerNames) ?? "simple";
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 220, h: 60 });
  useEffect(() => {
    const el = ref.current;
    if (el && (el.offsetWidth !== size.w || el.offsetHeight !== size.h)) setSize({ w: el.offsetWidth, h: el.offsetHeight });
  });
  // beside the pointer, flipped near the right / bottom edges
  const gap = 18;
  const left = s.x + gap + size.w > w ? Math.max(4, s.x - gap - size.w) : s.x + gap;
  const down = gap + (s.below ?? 0);
  const top = s.y + down + size.h > h ? Math.max(4, s.y - gap - size.h) : s.y + down;
  return (
    <div ref={ref} className="sv-sample-label" style={{ left, top }} aria-hidden="true">
      <div className="sv-sample-row">
        <span className="sv-swatch" style={{ background: toHex(s.r.raw) }} />
        <span>
          {s.n !== undefined && <b>#{s.n} </b>}
          {nameWithHex(s.r.raw, style)}
        </span>
      </div>
      {s.r.shown && (
        <div className="sv-sample-row sub">
          <span className="sv-swatch" style={{ background: toHex(s.r.shown) }} />
          <span>shown as {nameWithHex(s.r.shown, style)}</span>
        </div>
      )}
      {refA && <div className="sv-sample-row sub">vs A: {compareColours(refA.raw, s.r.raw)}</div>}
    </div>
  );
}
