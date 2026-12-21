/**
 * Touch screens (the iPad): a long press opens the same menu as a right-click.
 *
 * WebKit on iPadOS never sends `contextmenu` for a finger, so every right-click menu in the app (an
 * annotation's menu, the place / zoom menu on the bare slide, a slide in the browser) would be out of reach.
 * installLongPress() listens on the whole document: one finger held still for LONG_PRESS_MS sends a
 * `contextmenu` event to the element under it, at that point, so the existing right-click handlers run
 * unchanged. Moving the finger (a pan), a second finger (a pinch) or lifting it early cancels. The click that
 * may follow the press is swallowed so it doesn't also act (e.g. close the menu that just opened).
 * A mouse or trackpad keeps its own right-click; only touch and pen presses count.
 */

export const LONG_PRESS_MS = 500;
/** how far the finger may drift (px) and still count as held still */
export const LONG_PRESS_SLOP = 10;

type PointerLike = Event & { pointerType?: string; pointerId?: number; clientX: number; clientY: number; isPrimary?: boolean };

export function installLongPress(doc: Document = document, ms = LONG_PRESS_MS): () => void {
  const win = doc.defaultView ?? window;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let start: { id: number; x: number; y: number; target: EventTarget | null } | null = null;
  let down = 0; // fingers on the screen
  let swallowUntil = 0;

  const cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    start = null;
  };

  const onDown = (ev: Event) => {
    const e = ev as PointerLike;
    if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
    down++;
    cancel();
    if (down > 1 || e.isPrimary === false) return; // a pinch, not a press
    start = { id: e.pointerId ?? 0, x: e.clientX, y: e.clientY, target: e.target };
    timer = setTimeout(() => {
      const s = start;
      cancel();
      if (!s?.target) return;
      // prefer what's under the finger now (the press may have started on something that re-rendered)
      const el = (doc.elementFromPoint?.(s.x, s.y) as Element | null) ?? (s.target as Element);
      const menu = new win.MouseEvent("contextmenu", { bubbles: true, cancelable: true, composed: true, clientX: s.x, clientY: s.y, screenX: s.x, screenY: s.y, button: 2, buttons: 0 });
      el.dispatchEvent(menu);
      swallowUntil = Date.now() + 800;
      win.navigator?.vibrate?.(10);
    }, ms);
  };
  const onMove = (ev: Event) => {
    const e = ev as PointerLike;
    if (!start || e.pointerId !== start.id) return;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > LONG_PRESS_SLOP) cancel();
  };
  const onUp = (ev: Event) => {
    const e = ev as PointerLike;
    if (e.pointerType !== "touch" && e.pointerType !== "pen") return;
    down = Math.max(0, down - 1);
    if (start && e.pointerId === start.id) cancel();
  };
  // the click a touch sends after the press: don't let it act on the menu that just opened
  const onClick = (e: Event) => {
    if (Date.now() < swallowUntil) {
      swallowUntil = 0;
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const opts = { capture: true, passive: true } as const;
  doc.addEventListener("pointerdown", onDown, opts);
  doc.addEventListener("pointermove", onMove, opts);
  doc.addEventListener("pointerup", onUp, opts);
  doc.addEventListener("pointercancel", onUp, opts);
  doc.addEventListener("click", onClick, true);
  return () => {
    cancel();
    doc.removeEventListener("pointerdown", onDown, opts);
    doc.removeEventListener("pointermove", onMove, opts);
    doc.removeEventListener("pointerup", onUp, opts);
    doc.removeEventListener("pointercancel", onUp, opts);
    doc.removeEventListener("click", onClick, true);
  };
}
