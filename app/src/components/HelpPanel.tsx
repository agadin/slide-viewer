import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../lib/store";
import { HOME, TOPICS, article, helpImage, hitRef, parseRef, searchHelp } from "../lib/help";
import { flash, SearchField } from "./controls";
import { renderMarkdown } from "../lib/markdown";
import { openExternal, platform } from "../lib/backend";
import { useDialogFocus } from "../lib/focus";

/**
 * The help wiki viewer, in the style of macOS Help: a home page with topics, search, one article at a time
 * and a back button. Articles come from docs/help/*.md (see lib/help.ts).
 */


/** the Help home: the iPad and iPhone app has its own short page (docs/help/ipad.md) instead of the desktop's */
const HOME_ID = platform.target === "ios" ? "ipad" : "index";
const homeOf = (ref: string) => (parseRef(ref).id === "index" ? ref.replace(/^index/, HOME_ID) : ref);
const HOME_TOPICS = TOPICS.filter((t) => t.id !== HOME_ID);

function HelpBrowser({ initial, onClose, dragProps }: { initial: string; onClose?: () => void; dragProps?: React.HTMLAttributes<HTMLDivElement> }) {
  const [stack, setStack] = useState<string[]>([homeOf(initial || HOME_ID)]);
  const [q, setQ] = useState("");
  const bodyRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const cur = stack[stack.length - 1];
  const { id, anchor } = parseRef(cur);
  const a = article(id) ?? article(HOME_ID) ?? HOME;
  const hits = useMemo(() => searchHelp(q), [q]);

  // a new request from the app (e.g. the ? on a tooltip) replaces what's shown
  useEffect(() => {
    if (initial) {
      const to = homeOf(initial);
      setStack((s) => (s[s.length - 1] === to ? s : [...s, to]));
      setQ("");
    }
  }, [initial]);

  useLayoutEffect(() => {
    const el = anchor ? bodyRef.current?.querySelector<HTMLElement>(`#${CSS.escape(anchor)}`) : null;
    if (el) {
      bodyRef.current!.scrollTop = el.offsetTop - 12;
      flash(el, "hp-flash");
    } else bodyRef.current?.scrollTo(0, 0);
  }, [cur, anchor]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.metaKey && e.key === "[") {
        setStack((s) => (s.length > 1 ? s.slice(0, -1) : s));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const go = (ref: string) => {
    setQ("");
    setStack((s) => [...s, homeOf(ref)]);
  };
  const onLink = (href: string) => {
    if (/^https?:\/\//.test(href)) void openExternal(href);
    else if (href.startsWith("#")) go(`${a?.id ?? "index"}/${href.slice(1)}`);
    else {
      const r = parseRef(href);
      go(r.anchor ? `${r.id}/${r.anchor}` : r.id);
    }
  };

  return (
    <>
      <div className="hp-bar" {...dragProps}>
        <button className="hp-ic" disabled={stack.length < 2} onClick={() => setStack((s) => s.slice(0, -1))} title="Back (⌘[)" aria-label="Back">
          ‹
        </button>
        <button className="hp-ic hp-home" disabled={id === HOME_ID && !q} onClick={() => go(HOME_ID)} title="Help home" aria-label="Help home">
          ⌂
        </button>
        <SearchField className="hp-search" placeholder="Search help" value={q} onChange={setQ} inputRef={searchRef} onEnter={() => hits[0] && go(hitRef(hits[0]))} />
        {onClose && (
          <button className="hp-ic" onClick={onClose} title="Close (Esc)" aria-label="Close help">
            ×
          </button>
        )}
      </div>
      <div className="hp-body" ref={bodyRef}>
        {q.trim() ? (
          <div className={hits.length ? "hp-results hp-group" : "hp-results"}>
            {hits.length ? (
              hits.map((h, i) => (
                <button key={i} className="hp-hit" onClick={() => go(hitRef(h))}>
                  <span className="hp-row-tx">
                    <b>{h.anchor ? h.label : h.title}</b>
                    <span className="muted small">{h.anchor ? h.title : h.label}</span>
                  </span>
                  <span className="hp-chev" aria-hidden>
                    ›
                  </span>
                </button>
              ))
            ) : (
              <p className="muted">No articles match “{q}”.</p>
            )}
          </div>
        ) : a ? (
          <article className="hp-article" key={a.id}>
            {renderMarkdown(a, { image: helpImage, onLink })}
            {a.id === HOME_ID && (
              <div className="hp-topics hp-group">
                {HOME_TOPICS.map((t) => (
                  <button key={t.id} onClick={() => go(t.id)}>
                    <span className="hp-row-tx">
                      <b>{t.title}</b>
                      <span className="muted small">{t.blurb}</span>
                    </span>
                    <span className="hp-chev" aria-hidden>
                      ›
                    </span>
                  </button>
                ))}
              </div>
            )}
          </article>
        ) : (
          <p className="muted">That help page doesn't exist.</p>
        )}
      </div>
    </>
  );
}

/** The separate Help window (index.html?window=help&topic=…), opened by the open_help command. */
export function HelpWindow() {
  const [initial] = useState(() => new URLSearchParams(location.search).get("topic") ?? "");
  return (
    <div className="help-window">
      <HelpBrowser initial={initial} />
    </div>
  );
}

/** Fallback when there's no native window (UI tests in a browser): a floating panel inside the page. */
export function HelpPanel() {
  const topic = useStore((s) => s.ui.help);
  const setUi = useStore((s) => s.setUi);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const drag = useRef<{ dx: number; dy: number } | null>(null);
  // a11y: focus moves into the panel when it opens and back to where it was when it closes (not modal: no trap)
  const panel = useRef<HTMLElement>(null);
  useDialogFocus(panel, { enabled: topic !== null });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && useStore.getState().ui.help !== null) {
        e.stopPropagation();
        setUi({ help: null });
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [setUi]);

  if (topic === null) return null;

  const dragProps: React.HTMLAttributes<HTMLDivElement> = {
    onPointerDown: (e) => {
      if ((e.target as HTMLElement).closest("button, input")) return;
      const r = e.currentTarget.parentElement!.getBoundingClientRect();
      drag.current = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    onPointerMove: (e) => {
      if (!drag.current) return;
      setPos({
        x: Math.max(8, Math.min(window.innerWidth - 120, e.clientX - drag.current.dx)),
        y: Math.max(8, Math.min(window.innerHeight - 60, e.clientY - drag.current.dy)),
      });
    },
    onPointerUp: () => (drag.current = null),
  };

  return (
    <aside ref={panel} className="help-panel" style={pos ? { left: pos.x, top: pos.y, right: "auto" } : undefined} role="dialog" aria-label="Help">
      <HelpBrowser initial={topic || "index"} onClose={() => setUi({ help: null })} dragProps={dragProps} />
    </aside>
  );
}
