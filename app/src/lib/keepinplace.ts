/**
 * iPad and iPhone: keep the page and its panels where the layout puts them.
 *
 * When a text field or number box gets focus, WebKit on iOS scrolls whatever it can to bring the field into
 * view, and the keyboard pushes the page up. That includes the page itself (even with the web view's
 * scrolling turned off, lib.rs fill_screen) and boxes styled `overflow: hidden`, which hide their scroll
 * bars but can still be scrolled from code. Nothing scrolls them back when the keyboard closes, so the top
 * bar slid up under the status bar and the Image panel stayed shifted sideways with its left part cut off.
 *
 * installKeepInPlace() puts both back: the page whenever it scrolls or the keyboard closes, and a box that
 * hides its overflow whenever it scrolls. The page's move is made by the web view's own (native) scroll
 * view, which the page can't scroll back itself: `resetNative` (platform.resetPageScroll) does that. Boxes
 * meant to scroll (overflow auto / scroll: lists, the panel body) are left alone. Only the iOS build installs it (main.tsx).
 */

/** a box that hides its overflow and so should never be scrolled */
const pinned = (el: Element) => {
  const s = getComputedStyle(el);
  return { x: s.overflowX === "hidden" || s.overflowX === "clip", y: s.overflowY === "hidden" || s.overflowY === "clip" };
};

export function putBack(el: Element): void {
  if (!el.scrollLeft && !el.scrollTop) return;
  const p = pinned(el);
  if (p.x && el.scrollLeft) el.scrollLeft = 0;
  if (p.y && el.scrollTop) el.scrollTop = 0;
}

let resetNative: (() => unknown) | undefined;

const pagePutBack = () => {
  if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
  // a field still has the keyboard: leave the page where iOS put it until the keyboard goes
  const a = document.activeElement;
  if (a && a.matches("input, textarea, [contenteditable]")) return;
  void Promise.resolve(resetNative?.()).catch(() => {});
};

export function installKeepInPlace(reset?: () => unknown): void {
  resetNative = reset;
  // scroll events don't bubble: listen in the capture phase to hear every box
  document.addEventListener(
    "scroll",
    (e) => {
      const t = e.target;
      if (t === document || t === document.documentElement || t === document.body) pagePutBack();
      else if (t instanceof Element) putBack(t);
    },
    { capture: true, passive: true },
  );
  window.addEventListener("scroll", pagePutBack, { passive: true });
  // the keyboard closing (a field losing focus, or the visible area growing back)
  document.addEventListener("focusout", () => setTimeout(pagePutBack, 50));
  window.visualViewport?.addEventListener("resize", () => setTimeout(pagePutBack, 50));
  window.visualViewport?.addEventListener("scroll", () => setTimeout(pagePutBack, 50));
}
