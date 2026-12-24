// Where the keyboard focus goes when dialogs open and close (lib/focus.ts, WCAG 2.4.3 and 2.1.2), the page's
// accessibility classes and the OS settings (lib/a11y.ts), and long presses in detail (lib/longpress.ts).
// `wrapIndex` is in a11y-audit.test.ts, the real browser run is tests/ui/a11y-audit.mjs.
import { createElement as h, useRef, useState } from "react";
import { eq, ok, near, test } from "./harness";
import { render, type Page } from "./render";
import { fallbackFocus, focusables, restoreFocus, useDialogFocus } from "../src/lib/focus";
import { annotationStyle, applyA11y, a11yRootState, annotationStyleFor, colorName, composite, contrast, initA11y, luminance, parseColor, useOsPrefs, useViewerSettings } from "../src/lib/a11y";
import { installLongPress, LONG_PRESS_MS } from "../src/lib/longpress";
import { a11yDefaults, defaultSettings, useSettings, type A11ySettings, type ViewerSettings } from "../src/lib/settings";

// ---------------------------------------------------------------- focus

/** jsdom lays nothing out: everything counts as visible except elements with class "unseen" */
const layOut = (page: Page) => {
  (page.document.defaultView as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement.prototype.getClientRects = function (this: HTMLElement) {
    return (this.closest(".unseen") ? [] : [{}]) as unknown as DOMRectList;
  };
};
const put = (page: Page, html: string) => {
  const el = page.document.createElement("section");
  el.innerHTML = html;
  page.document.body.append(el);
  return el;
};
const focused = (page: Page) => page.document.activeElement?.id || page.document.activeElement?.tagName;

test("focus: what Tab visits: usable, visible elements in order", async () => {
  await render(() => null, async (page) => {
    layOut(page);
    const root = put(page, `
      <a id="link" href="#x">a</a><a id="no-href">a</a>
      <button id="button"></button><button disabled></button>
      <input id="input"><input disabled><input type="hidden">
      <select id="select"></select><select disabled></select><textarea id="text"></textarea><textarea disabled></textarea>
      <div id="tab" tabindex="0"></div><div tabindex="-1"></div><div id="edit" contenteditable="true"></div>
      <div inert><button></button></div><div hidden><button></button></div><button class="unseen"></button>`);
    eq(focusables(root).map((e) => e.id), ["link", "button", "input", "select", "text", "tab", "edit"], "in page order");
  });
});

test("focus: when an element is gone the focus goes to the slide, else the list, else a button", async () => {
  await render(() => null, async (page) => {
    const root = put(page, `<header><button id="top"></button></header><div role="treeitem" tabindex="-1"></div>
      <div role="treeitem" tabindex="0" id="row"></div><div class="openseadragon-canvas" tabindex="0" id="slide"></div><button id="mine"></button>`);
    const el = (id: string) => root.querySelector<HTMLElement>(`#${id}`)!;
    const mine = el("mine");
    restoreFocus(mine);
    eq(focused(page), "mine", "it's still there");
    mine.remove();
    for (const id of ["slide", "row", "top"]) {
      restoreFocus(mine);
      eq([focused(page), fallbackFocus()?.id], [id, id], id);
      el(id).remove();
    }
    eq(fallbackFocus(), null, "an empty window");
    restoreFocus(null);
    eq(focused(page), "BODY", "no crash");
    root.append(mine);
    restoreFocus(page.document.body);
    eq(focused(page), "BODY", "<body> isn't a place to go back to");
  });
});

let setOpen: (o: { html: string; trap?: boolean; enabled?: boolean } | null) => void;
function Dialog({ html, trap, enabled }: { html: string; trap?: boolean; enabled?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useDialogFocus(ref, { trap, enabled });
  return h("div", { ref, id: "dialog", dangerouslySetInnerHTML: { __html: html } });
}
function Window() {
  const [o, set] = useState<Parameters<typeof setOpen>[0]>(null);
  setOpen = set;
  return h("div", null, h("button", { id: "opener" }), h("button", { id: "other" }), o && h(Dialog, o));
}
const el = (page: Page, id: string) => page.document.getElementById(id)!;
/** Tab or ⇧Tab: "stays" when the page moved the focus itself, "browser" when it lets the browser do it */
const tab = (page: Page, shiftKey = false, o: { key?: string; handled?: boolean } = {}) => {
  const e = new (page.document.defaultView as unknown as { KeyboardEvent: typeof KeyboardEvent }).KeyboardEvent("keydown", { key: o.key ?? "Tab", shiftKey, bubbles: true, cancelable: true });
  if (o.handled) e.preventDefault();
  page.document.activeElement!.dispatchEvent(e);
  return e.defaultPrevented ? "stays" : "browser";
};
const inWindow = (fn: (page: Page) => Promise<void>) =>
  render(Window, async (page) => {
    layOut(page);
    el(page, "opener").focus();
    await fn(page);
  });
const show = async (page: Page, o: Parameters<typeof setOpen>[0]) => {
  await page.do(() => setOpen(o));
  await page.tick(20);
};

test("focus: a dialog takes the focus and gives it back", async () => {
  await inWindow(async (page) => {
    await show(page, { html: '<button id="a"></button><button id="b"></button>' });
    eq([focused(page), el(page, "dialog").hasAttribute("tabindex")], ["a", false], "the first control");
    await show(page, null);
    eq(focused(page), "opener", "back to the button that opened it");
    await show(page, { html: '<button id="a"></button><button id="b" data-autofocus></button>' });
    eq(focused(page), "b", "or the one the dialog names");
    el(page, "opener").remove();
    await show(page, null);
    eq(focused(page), "BODY", "the opener has gone, and there is no slide or list");
    el(page, "other").focus();
    await show(page, { html: "Only text" });
    eq([focused(page), el(page, "dialog").tabIndex], ["dialog", -1], "nothing to press: the dialog itself, so it's read out");
    await show(page, null);
    eq(focused(page), "other", "back");
  });
});

test("focus: a dialog that has the focus already keeps it; one that is switched off takes nothing", async () => {
  await inWindow(async (page) => {
    await page.do(() => setOpen({ html: '<button id="a"></button><button id="b"></button>' }));
    el(page, "b").focus(); // e.g. React's autoFocus
    await page.tick(20);
    eq(focused(page), "b", "not moved");
    el(page, "other").focus();
    await show(page, null);
    eq(focused(page), "other", "closing doesn't pull it back from where the student went");
    await show(page, { html: '<button id="a"></button>', enabled: false });
    eq([focused(page), page.timers()], ["other", 0], "enabled: false");
    await page.do(() => setOpen({ html: '<button id="a"></button>' }));
    await page.do(() => setOpen(null));
    eq(page.timers(), 0, "opened and closed at once: nothing still waits to move the focus");
    // the help panel is always there, and only switched on while it shows a page
    await show(page, { html: '<button id="a"></button>', enabled: false });
    await show(page, { html: '<button id="a"></button>', enabled: true });
    eq(focused(page), "a", "switched on: takes the focus");
    await show(page, { html: '<button id="a"></button>', enabled: false });
    eq(focused(page), "other", "switched off: gives it back");
  });
});

test("focus: Tab goes round inside a modal dialog, and leaves any other", async () => {
  await inWindow(async (page) => {
    const html = '<button id="a"></button><button id="b"></button><button id="c"></button>';
    await show(page, { html, trap: true });
    eq([tab(page, true), focused(page)], ["stays", "c"], "⇧Tab on the first: the last");
    eq([tab(page), focused(page)], ["stays", "a"], "Tab on the last: the first");
    el(page, "b").focus();
    eq([tab(page), tab(page, true), focused(page)], ["browser", "browser", "b"], "in between the browser moves it");
    el(page, "c").focus();
    eq(tab(page, true), "browser", "⇧Tab on the last");
    eq([tab(page, false, { key: "Enter" }), focused(page)], ["browser", "c"], "other keys are left alone");
    tab(page, false, { handled: true });
    eq(focused(page), "c", "a Tab that was used already (completing a word) moves nothing");
    el(page, "opener").focus();
    eq([tab(page), focused(page)], ["stays", "a"], "from outside: into the dialog");
    await show(page, null);
    el(page, "other").focus();
    eq(tab(page), "browser", "closed: Tab is normal again");
    await show(page, { html: "Only text", trap: true });
    eq([tab(page), focused(page)], ["stays", "dialog"], "nothing to go to: it stays");
    await show(page, null);
    await show(page, { html });
    el(page, "c").focus();
    eq(tab(page), "browser", "a panel (no trap): Tab goes on to the rest of the window");
  });
});

// ---------------------------------------------------------------- colours

test("a11y: colours as CSS writes them", () => {
  eq(["#1a2B3c", " #FFF ", "#0f08", "#ff000080", "rgb(1, 2, 3)", "rgb(1 2 3 / 50%)", "rgba(10,20,30,.25)", "rgb( 1.5 , 2 , 3 )"].map(parseColor),
    [[26, 43, 60, 1], [255, 255, 255, 1], [0, 255, 0, 136 / 255], [255, 0, 0, 128 / 255], [1, 2, 3, 1], [1, 2, 3, 0.5], [10, 20, 30, 0.25], [1.5, 2, 3, 1]], "known");
  eq(["#12345", "#1234567", "#ggg", "red", "x#fff", "#ffff00zz", "rgb(1,2)", "xrgb(1,2,3)", "rgb(1,2,3)x", ""].map(parseColor), Array(10).fill(null), "unknown: null, not a wrong colour");
});

test("a11y: contrast as WCAG defines it", () => {
  // published values: #767676 is the lightest grey that passes 4.5:1 on white; the primaries' luminances are the weights
  near(contrast("#767676", "#fff"), 4.54, 0.005, "#767676 on white");
  near(contrast("#ff0000", "#ffffff"), 3.998, 0.002, "red on white");
  near(contrast("#fff", "#0000ff"), 8.59, 0.005, "white on blue, whichever is lighter");
  near(luminance([0, 255, 0, 1]), 0.7152, 1e-9, "green");
  near(luminance([5, 5, 5, 1]), 5 / 255 / 12.92, 1e-12, "very dark: the linear part");
  eq(composite([200, 100, 0, 0.25], [0, 100, 200, 1]), [50, 100, 150, 1], "a quarter over the background");
  near(contrast("rgba(0,0,0,0.5)", "#fff"), contrast("rgb(127.5,127.5,127.5)", "#fff"), 1e-9, "see-through text");
  near(contrast("#fff", "rgba(0,0,0,0.5)", "#fff"), contrast("#fff", "rgb(127.5,127.5,127.5)"), 1e-9, "on see-through glass over white");
  near(contrast("#fff", "rgba(0,0,0,0.5)", "rgba(255,255,255,0)", "#fff"), contrast("#fff", "rgb(127.5,127.5,127.5)"), 1e-9, "a layer you can't see changes nothing");
  // from the top: half black, half red, white: red over white is (255, 127.5, 127.5), black over that halves it
  near(contrast("#fff", "rgba(0,0,0,0.5)", "rgba(255,0,0,0.5)", "#fff"), contrast("#fff", "rgb(127.5,63.75,63.75)"), 1e-9, "layers are given top first");
  near(contrast("nonsense", "#fff"), 21, 1e-9, "an unknown colour counts as black");
});

test("a11y: colour names on both sides of their limits", () => {
  const hsl = (H: number, S: number, L: number) => {
    const a = S * Math.min(L, 1 - L);
    const f = (n: number) => 255 * (L - a * Math.max(-1, Math.min((n + H / 30) % 12 - 3, 9 - ((n + H / 30) % 12), 1)));
    return `rgb(${f(0)}, ${f(8)}, ${f(4)})`;
  };
  const names = (...list: [number, number, number][]) => list.map((c) => colorName(hsl(...c)));
  eq(names([10, 1, 0.5], [350, 1, 0.5], [340, 1, 0.5], [20, 1, 0.5], [35, 1, 0.5], [45, 1, 0.5]), ["red", "red", "magenta", "orange", "orange", "yellow"], "warm hues");
  eq(names([65, 1, 0.5], [75, 1, 0.5], [155, 1, 0.5], [165, 1, 0.5], [195, 1, 0.5], [205, 1, 0.5], [250, 1, 0.5], [260, 1, 0.5], [285, 1, 0.5], [295, 1, 0.5]), ["yellow", "green", "green", "cyan", "cyan", "blue", "blue", "purple", "purple", "magenta"], "cool hues");
  eq(names([0, 1, 0.25], [30, 1, 0.25], [55, 1, 0.25], [120, 1, 0.25], [230, 1, 0.25]), ["dark red", "brown", "olive", "dark green", "navy"], "dark");
  eq(names([0, 1, 0.8], [0, 1, 0.7], [320, 1, 0.75], [320, 1, 0.65], [25, 0.6, 0.35], [25, 0.8, 0.35], [25, 0.6, 0.45]), ["pink", "red", "pink", "magenta", "brown", "orange", "orange"], "light, and brown");
  eq(names([200, 0.1, 0.1], [200, 0.1, 0.2], [200, 0.1, 0.8], [200, 0.1, 0.9], [200, 0.15, 0.5], [200, 0.25, 0.5], [200, 1, 0.97]), ["black", "grey", "grey", "white", "grey", "blue", "white"], "hardly any colour");
  eq(names([165, 0.4, 0.5], [260, 0.4, 0.5], [350, 0.4, 0.5]), ["cyan", "purple", "red"], "a dull colour has the same hue");
});

// ---------------------------------------------------------------- settings → page

const a11y = (p: Partial<A11ySettings>): A11ySettings => ({ ...a11yDefaults, ...p });
const calm = { reducedMotion: false, moreContrast: false };

test("a11y: classes and sizes for the page and the annotations", () => {
  const cls = (p: Partial<A11ySettings>, os = calm) => Object.entries(a11yRootState(a11y(p), os).classes).filter(([, on]) => on).map(([k]) => k);
  eq(cls({ textScale: 1.15 }), ["a11y-ts"], "larger text");
  eq([cls({ highContrast: "off" }, { ...calm, moreContrast: true }), cls({}, { ...calm, moreContrast: true })], [["a11y-hc-off"], ["a11y-hc"]], "contrast turned off here although the computer asks for it, or followed");
  eq(cls({}, { ...calm, reducedMotion: true }), ["a11y-rm"], "less motion, from the computer");
  const vars = (p: object) => Object.values(a11yRootState(a11y(p), calm).vars);
  eq([vars({ textScale: 0.2, annotationScale: 9 }), vars({ textScale: "2", annotationScale: NaN }), vars({ textScale: 1.75, annotationScale: 2 })], [["1", "3"], ["1", "1"], ["1.75", "2"]], "sizes kept within reason, also from a damaged settings file");
  const hc = annotationStyleFor(a11y({ highContrast: "on", annotationScale: 2 }), calm);
  eq([hc.pinScale, hc.labelScale, hc.colorNames], [2, 2.3, false], "high contrast: labels 15 % larger, pins not, no colour names");
});

/** `window.matchMedia` as a computer with these preferences answers it; `set` changes one while the app runs */
function withOs(fn: (set: (query: string, on: boolean) => void) => Promise<void>) {
  const w = window as unknown as { matchMedia?: unknown };
  const on = new Map<string, boolean>(), listeners = new Map<string, (() => void)[]>();
  const os = useOsPrefs.getState(), settings = useSettings.getState();
  w.matchMedia = (q: string) => ({
    get matches() {
      return !!on.get(q);
    },
    addEventListener: (type: string, f: () => void) => type === "change" && listeners.set(q, [...(listeners.get(q) ?? []), f]),
  });
  return fn((q, v) => {
    on.set(q, v);
    listeners.get(q)?.forEach((f) => f());
  }).finally(() => {
    delete w.matchMedia;
    useOsPrefs.setState(os, true);
    useSettings.setState(settings, true);
  });
}

test("a11y: the page follows Preferences and the computer's settings while the app runs", async () => {
  let vs: ViewerSettings | null = null;
  const View = () => ((vs = useViewerSettings()), null);
  initA11y(); // no page yet: must not count as started
  await withOs((set) =>
    render(View, async (page) => {
      const html = page.document.documentElement;
      const change = (p: Partial<A11ySettings>) => page.do(() => useSettings.getState().setSection("a11y", p));
      await page.do(() => useSettings.setState({ s: { ...defaultSettings, a11y: a11y({ textScale: 1.3 }) } }));
      initA11y();
      eq([html.style.getPropertyValue("--ts"), html.className], ["1.3", "a11y-ts"], "at the start");
      await change({ textScale: 1, colorBlindSafe: true });
      eq([html.style.getPropertyValue("--ts"), html.className, annotationStyle().colorNames], ["1", "a11y-cb", true], "changed in Preferences");
      await change({ colorBlindSafe: false });
      eq([html.className, annotationStyle().colorNames], ["", false], "and back");
      eq(vs?.animate, true, "smooth zoom");
      await page.do(() => set("(prefers-reduced-motion: reduce)", true));
      eq([html.className, vs?.animate], ["a11y-rm", false], "'reduce motion' switched on in the system: no smooth zoom");
      eq(vs, { ...defaultSettings.viewer, animate: false }, "the other viewer settings stay");
      await change({ reduceMotion: "off" });
      eq([html.className, vs?.animate], ["", true], "unless Preferences says otherwise");
      await page.do(() => set("(prefers-contrast: more)", true));
      eq([html.className, annotationStyle().solidLabels], ["a11y-hc", true], "'increase contrast' too");
      await change({ highContrast: "off", reduceMotion: "on" });
      eq(html.className.split(" ").sort(), ["a11y-hc-off", "a11y-rm"], "both set by hand");
      const other = page.document.createElement("p");
      other.className = "mine a11y-hc";
      applyA11y(a11y({}), other, calm);
      eq(other.className, "mine", "other classes on the element are kept");
    }),
  );
});

// ---------------------------------------------------------------- long press

/** a touch screen on a fake clock; `menus` are the right-click menus asked for, `clicks` the clicks that got through */
async function touching(
  fn: (t: { page: Page; send: (type: string, p?: object, target?: Element) => boolean; menus: string[]; clicks: number[]; a: Element; b: Element; under: (e: Element | null) => void; off: () => void }) => Promise<void>,
) {
  const clock = { t: 1_000_000 };
  const now = Date.now;
  await render(() => null, async (page) => {
    const root = put(page, '<div id="a"></div><div id="b"></div>');
    const [a, b] = [...root.children];
    const W = page.document.defaultView as unknown as { MouseEvent: typeof MouseEvent };
    let top: Element | null = null;
    (page.document as unknown as { elementFromPoint: unknown }).elementFromPoint = () => top;
    const menus: string[] = [], clicks: number[] = [];
    root.addEventListener("contextmenu", (e) => void ok(e.cancelable, "(the app can keep the browser's own menu away)"));
    root.addEventListener("contextmenu", (e) => void menus.push(`${(e.target as Element).id} ${e.clientX},${e.clientY}`));
    root.addEventListener("click", () => void clicks.push(clock.t));
    const send = (type: string, p: object = {}, target = a) => {
      const { clientX = 40, clientY = 50, ...rest } = p as { clientX?: number; clientY?: number };
      const e = new W.MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
      for (const [k, value] of Object.entries({ pointerType: "touch", pointerId: 1, isPrimary: true, ...rest })) Object.defineProperty(e, k, { value });
      target.dispatchEvent(e);
      return e.defaultPrevented;
    };
    Date.now = () => clock.t;
    const off = installLongPress(page.document);
    try {
      await fn({ page, send, menus, clicks, a, b, under: (e) => (top = e), off });
    } finally {
      Date.now = now;
      off();
    }
  }, clock);
}

test("long press: half a second, on what is under the finger", async () => {
  await touching(async ({ page, send, menus, b, under }) => {
    send("pointerdown");
    await page.tick(LONG_PRESS_MS - 1);
    eq([menus, LONG_PRESS_MS], [[], 500], "not yet");
    await page.tick(1);
    eq(menus, ["a 40,50"], "the menu, where it pressed");
    await page.tick(5000);
    eq(menus.length, 1, "once");
    send("pointerup");
    under(b);
    send("pointerdown", { pointerType: "pen" });
    await page.tick(500);
    eq(menus[1], "b 40,50", "a pen too; the element that is there by then (the list was drawn again)");
  });
});

test("long press: every press is timed on its own", async () => {
  await touching(async ({ page, send, menus }) => {
    for (const pointerType of ["touch", "pen"]) {
      send("pointerdown", { pointerType });
      await page.tick(300);
      send("pointerup", { pointerType });
      await page.tick(100);
      send("pointerdown", { pointerType });
      await page.tick(200);
      eq(menus, [], `${pointerType}: a tap, then a press: the tap's time doesn't count`);
      send("pointerup", { pointerType });
      await page.tick(1000);
      eq(menus, [], `${pointerType}: two taps are no press`);
    }
  });
});

test("long press: a finger may drift 10 px, whichever way", async () => {
  await touching(async ({ page, send, menus }) => {
    const drift = async (dx: number, dy: number, pointerId = 1) => {
      menus.length = 0;
      send("pointerdown");
      send("pointermove", { clientX: 40 + dx, clientY: 50 + dy, pointerId });
      await page.tick(1000);
      send("pointerup");
      return menus.length;
    };
    eq([await drift(6, 8), await drift(-6, -8)], [1, 1], "10 px: held still");
    eq([await drift(7, 8), await drift(0, 11), await drift(-11, 0)], [0, 0, 0], "more: a pan");
    eq(await drift(99, 0, 2), 1, "another pointer's move doesn't count");
  });
});

test("long press: two fingers are a pinch, and one afterwards works again", async () => {
  await touching(async ({ page, send, menus }) => {
    const second = { pointerId: 2, isPrimary: false };
    send("pointerdown");
    send("pointerdown", second);
    send("pointerup", second);
    await page.tick(1000);
    eq(menus, [], "one finger lifted: still no press");
    send("pointerup");
    send("pointerdown", second);
    await page.tick(1000);
    eq(menus, [], "a finger that isn't the first one");
    send("pointercancel", second);
    send("pointerdown", { isPrimary: undefined });
    send("pointerdown", { pointerId: 2, isPrimary: undefined });
    await page.tick(1000);
    eq(menus, [], "a pinch, from a browser that doesn't say which finger was first");
    send("pointerup");
    send("pointerup", second);
    send("pointerdown");
    send("pointerup", { pointerType: "mouse" });
    send("pointerup", { pointerId: 7 });
    await page.tick(500);
    eq(menus.length, 1, "all lifted (or taken over by scrolling): a new press works; a mouse or another finger doesn't end it");
  });
});

test("long press: only the click right after it is swallowed", async () => {
  await touching(async ({ page, send, clicks, menus, off }) => {
    send("click");
    eq(clicks.length, 1, "a normal tap");
    send("pointerdown");
    await page.tick(500);
    send("pointerup");
    await page.tick(100);
    ok(send("click"), "nor does it follow a link");
    eq(clicks.length, 1, "the click that ends the press doesn't close the menu");
    send("click");
    eq(clicks.length, 2, "the next tap picks from it");
    send("pointerup");
    send("pointerdown");
    await page.tick(500);
    send("pointerup");
    await page.tick(900);
    send("click");
    eq(clicks.length, 3, "no click came with it: a later tap isn't lost");
    menus.length = 0;
    send("pointerdown");
    off();
    await page.tick(1000);
    eq([menus.length, page.timers()], [0, 0], "switched off during a press");
  });
  await touching(async ({ page, send, menus, off }) => {
    off();
    send("pointerdown");
    await page.tick(1000);
    eq([menus.length, page.timers()], [0, 0], "nothing listens any more");
  });
});
