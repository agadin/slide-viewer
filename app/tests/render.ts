/**
 * Runs React hooks and components inside the logic tests, on a page and a clock of their own:
 *   await render(App, async (page) => { await page.do(() => store.commit(…)); await page.tick(1000); });
 * setTimeout, setInterval and requestAnimationFrame only move with `page.tick`, so nothing waits for real
 * and a busy machine changes nothing. Afterwards the component is unmounted, every global is put back, and
 * two checks run: it left no timer behind, and React had nothing to complain about.
 */
import { act, createElement, type FunctionComponent } from "react";
import { JSDOM } from "jsdom";
import { eq } from "./harness";

const realImmediate = setImmediate;
/** let everything that is ready to go on do so (the fake hosts only use promises, never real I/O) */
const settle = async () => {
  for (let i = 0; i < 3; i++) await new Promise<void>((r) => realImmediate(r));
};

export interface Page {
  document: Document;
  /** do something as the app would, then let React and any saving or loading it starts finish */
  do: (fn: () => unknown) => Promise<void>;
  /** let `ms` pass */
  tick: (ms: number) => Promise<void>;
  /** hide the tab, or come back to it */
  setVisible: (on: boolean) => Promise<void>;
  /** click the button with this text */
  click: (label: string) => Promise<void>;
  buttons: () => HTMLButtonElement[];
  /** how many timers are waiting */
  timers: () => number;
  unmount: () => Promise<void>;
  /** names of the files downloaded */
  downloads: string[];
}

/** `clock` is shared with the caller when the code under test also reads the time */
export async function render(component: FunctionComponent, fn: (page: Page) => Promise<void>, clock = { t: 0 }) {
  const dom = new JSDOM("<!doctype html><body><div></div></body>");
  const document = dom.window.document;
  let visible = true;
  Object.defineProperty(document, "visibilityState", { get: () => (visible ? "visible" : "hidden") });
  const downloads: string[] = [];
  document.addEventListener("click", (e) => {
    const a = (e.target as Element).closest("a");
    if (!a?.download) return;
    e.preventDefault();
    downloads.push(a.download);
  });

  // ---- the clock
  const waiting = new Map<number, { at: number; every: number | null; fn: () => void }>();
  let nextTimer = 1;
  const start = (f: () => void, ms = 0, every: number | null = null) => {
    waiting.set(nextTimer, { at: clock.t + ms, every, fn: f });
    return nextTimer++;
  };
  const stop = (id: number) => void waiting.delete(id);
  const advance = async (ms: number) => {
    const end = clock.t + ms;
    for (;;) {
      const next = [...waiting].filter(([, w]) => w.at <= end).sort(([, a], [, b]) => a.at - b.at)[0];
      if (!next) break;
      const [id, w] = next;
      clock.t = w.at;
      if (w.every === null) waiting.delete(id);
      else w.at += w.every;
      await act(async () => {
        w.fn();
        await settle();
      });
    }
    clock.t = end;
  };

  // ---- globals
  const g = globalThis as Record<string, unknown>;
  const undo: (() => void)[] = [];
  const swap = (k: string, value: unknown) => {
    const d = Object.getOwnPropertyDescriptor(g, k);
    Object.defineProperty(g, k, { value, configurable: true, writable: true, enumerable: true });
    undo.push(() => (d ? Object.defineProperty(g, k, d) : delete g[k]));
  };
  /** act() goes on through a MessageChannel, and Node keeps the ports of a real one open */
  class Channel {
    port1: { onmessage: (() => void) | null } = { onmessage: null };
    port2 = { postMessage: () => void realImmediate(() => this.port1.onmessage?.()) };
  }
  const complaints: string[] = [];
  const consoleError = console.error;

  let root: { unmount: () => void } | null = null;
  const page: Page = {
    document,
    downloads,
    do: async (f) => {
      await act(async () => {
        await f();
        await settle();
      });
      await act(settle); // what the effects started
      await advance(0); // timers due at once (jsdom sets one when the focus moves)
    },
    tick: async (ms) => {
      await advance(ms);
      await act(settle);
    },
    setVisible: (on) =>
      page.do(() => {
        visible = on;
        document.dispatchEvent(new dom.window.Event("visibilitychange"));
      }),
    buttons: () => [...document.querySelectorAll("button")],
    click: async (label) => {
      const b = page.buttons().find((x) => x.textContent === label);
      if (!b) throw new Error(`no button "${label}"`);
      await page.do(() => b.click());
    },
    timers: () => waiting.size,
    unmount: async () => {
      const r = root;
      root = null;
      if (r) await page.do(() => r.unmount());
    },
  };
  try {
    swap("document", document);
    swap("HTMLElement", dom.window.HTMLElement);
    swap("CustomEvent", (window as unknown as { CustomEvent: unknown }).CustomEvent); // the shared window only takes its own events
    swap("MessageChannel", Channel);
    swap("IS_REACT_ACT_ENVIRONMENT", true);
    // react-dom looks at `document` when it loads, and its scheduler keeps the timers it finds then: the real ones
    const { createRoot } = await import("react-dom/client");
    swap("setTimeout", start);
    swap("clearTimeout", stop);
    swap("setInterval", (f: () => void, ms: number) => start(f, ms, ms));
    swap("clearInterval", stop);
    swap("requestAnimationFrame", (f: () => void) => start(f, 16));
    swap("cancelAnimationFrame", stop);
    console.error = (...a: unknown[]) => void complaints.push(a.join(" "));

    const r = createRoot(document.querySelector("div")!);
    root = r;
    await page.do(() => r.render(createElement(component)));
    await fn(page);
    await page.unmount();
    eq([waiting.size, complaints], [0, []], "(no timer is left behind, and React has no complaints)");
  } finally {
    try {
      await page.unmount(); // when `fn` threw
    } finally {
      console.error = consoleError;
      for (const f of undo.reverse()) f();
      dom.window.close();
    }
  }
}
