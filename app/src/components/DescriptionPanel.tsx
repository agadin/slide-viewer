/**
 * Right panel ▸ Description: text about the slide, in Markdown, saved in its .ndpa (<svdescription>).
 * Links in it point at the slide's annotations, [the glomerulus](#ann:3) by ndpviewstate id: following one
 * selects the annotation and flies to it. Annotations marked "link only" stay hidden until a link to them
 * is followed (Esc hides them again), so a description can quiz: "Where is the macula densa?".
 *
 * Editing: ✎ Edit shows the Markdown, and shows every link-only annotation so they can be picked and edited.
 * "Link…" turns the selected words into a link: pick the annotation from the list, or click it on the slide.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../lib/store";
import { openExternal, showHelp } from "../lib/backend";
import { parseMarkdown, renderMarkdown } from "../lib/markdown";
import { parseAnnLink } from "../lib/ndpa";
import { linkMarkdown, linkTarget } from "../lib/description";
import { followLink, kindLabel, setDescription, updateAnnotation, useAnnUi } from "../lib/annotations";
import { IconPencil } from "./icons";
import { useSettings } from "../lib/settings";
import type { Annotation } from "../lib/types";
import "./annotations/annotations.css";

export function DescriptionPanel() {
  const info = useStore((s) => s.slide.info);
  const description = useStore((s) => s.annotations.description);
  const items = useStore((s) => s.annotations.items);
  const blocked = useAnnUi((s) => s.loadError);
  const linkColor = useSettings((s) => s.s.annotations.linkColor);
  // opened empty (Annotations ▸ Add description): straight into writing one
  const [editing, setEditing] = useState(() => !description.trim());
  // every keystroke goes to the store (autosave waits for a pause), so switching slides mid-edit loses nothing
  const draft = description;
  const [pick, setPick] = useState<{ start: number; end: number; hide: boolean } | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);

  // while editing, link-only annotations are shown so they can be picked, moved and renamed
  useEffect(() => {
    useAnnUi.setState({ showLinkOnly: editing });
    return () => useAnnUi.setState({ showLinkOnly: false });
  }, [editing]);

  // another slide: back to reading. Only on a change, not on mount, or "Add description" would open the
  // empty panel in read mode instead of straight into writing.
  const shownPath = useRef(info?.path);
  useEffect(() => {
    if (shownPath.current === info?.path) return;
    shownPath.current = info?.path;
    setEditing(false);
    setPick(null);
  }, [info?.path]);

  const insertLink = (a: Annotation, p: { start: number; end: number; hide: boolean }) => {
    const md = linkMarkdown(draft.slice(p.start, p.end), a);
    setPick(null);
    if (!md) return;
    setDescription(draft.slice(0, p.start) + md + draft.slice(p.end));
    if (p.hide && !a.linkOnly) updateAnnotation(a.id, { linkOnly: true });
    requestAnimationFrame(() => {
      const t = area.current;
      if (!t) return;
      t.focus();
      t.setSelectionRange(p.start + md.length, p.start + md.length);
    });
  };

  // picking: a click on an annotation on the slide selects it, and that selection makes the link
  const pickRef = useRef(pick);
  pickRef.current = pick;
  const insertRef = useRef(insertLink);
  insertRef.current = insertLink;
  useEffect(() => {
    if (!pick) return;
    const st = useStore.getState();
    st.setTool("pan");
    const before = st.annotations.selection.join();
    return useStore.subscribe((s, prev) => {
      const sel = s.annotations.selection;
      if (sel === prev.annotations.selection || sel.length !== 1 || sel.join() === before) return;
      const a = s.annotations.items.find((x) => x.id === sel[0]);
      const p = pickRef.current;
      if (a && p) insertRef.current(a, p);
    });
  }, [pick !== null]); // only when picking starts or stops: the refs carry the latest pick and insert

  const doc = useMemo(() => parseMarkdown(description), [description]);

  if (!info) return <div className="ann-panel"><p className="ann-empty">Open a slide to see its description.</p></div>;

  const onLink = (href: string) => {
    const n = parseAnnLink(href);
    if (n !== null) {
      const a = linkTarget(href, useStore.getState().annotations.items);
      if (a) followLink(a.id);
      else useStore.getState().setUi({ toast: { text: `There's no annotation ${n} on this slide (it may have been deleted).`, kind: "info" } });
    } else if (/^https?:\/\//.test(href)) void openExternal(href);
    else useStore.getState().setUi({ toast: { text: `“${href}” isn't a link to an annotation. Use Edit ▸ Link… to make one.`, kind: "info" } });
  };
  const linkProps = (href: string) => {
    if (parseAnnLink(href) === null) return undefined;
    const a = linkTarget(href, items);
    if (!a) return { className: "desc-link missing", title: "This annotation was deleted" };
    return { className: `desc-link${a.linkOnly ? " hidden-target" : ""}`, title: a.linkOnly ? "Show it on the slide" : `Go to ${a.title.trim() || kindLabel(a)}` };
  };

  if (!editing)
    return (
      <div className="ann-panel desc-panel">
        <div className="ann-head">
          <h2 className="sv-h2">
            <b>Description</b>
          </h2>
          <span className="grow" />
          {!blocked && (
            <button className="tbtn" onClick={() => setEditing(true)} title="Edit the description" aria-label="Edit the description">
              <IconPencil /> Edit
            </button>
          )}
        </div>
        {description.trim() ? (
          <div className="desc-body" style={{ ["--desc-link" as string]: linkColor }}>{renderMarkdown(doc, { image: () => undefined, onLink, linkProps })}</div>
        ) : (
          <p className="ann-empty">
            No description yet. <b>Edit</b> to write notes about this slide, with links that take you to its pins and shapes, or to hidden ones that only
            appear when their link is clicked.{" "}
            <a href="#" onClick={(e) => (e.preventDefault(), void showHelp("annotating/slide-descriptions"))}>
              How it works
            </a>
          </p>
        )}
      </div>
    );

  const sel = () => ({ start: area.current?.selectionStart ?? draft.length, end: area.current?.selectionEnd ?? draft.length });
  return (
    <div className="ann-panel desc-panel">
      <div className="ann-head">
        <h2 className="sv-h2">
          <b>Edit description</b>
        </h2>
        <span className="grow" />
        <button
          className="tbtn"
          aria-expanded={!!pick}
          title="Turn the selected words into a link to a pin or shape"
          onClick={() => (pick ? setPick(null) : setPick({ ...sel(), hide: false }))}
        >
          Link…
        </button>
        <button
          className="tbtn"
          onClick={() => {
            setPick(null);
            setEditing(false);
            // nothing written: the tab goes away again
            if (!useStore.getState().annotations.description.trim()) useStore.getState().setUi({ panelTab: "annotations" });
          }}
        >
          Done
        </button>
      </div>
      {pick && (
        <div className="desc-pick" role="group" aria-label="Link to an annotation">
          <p className="ann-note">
            {pick.start === pick.end ? "Pick" : <>Link “{draft.slice(pick.start, pick.end).trim()}” to</>} an annotation below, or click it on the slide.
          </p>
          <label className="desc-hide">
            <input type="checkbox" checked={pick.hide} onChange={(e) => setPick({ ...pick, hide: e.target.checked })} /> Hide it until the link is clicked
          </label>
          {items.length ? (
            <ul className="desc-pick-list">
              {items.map((a) => (
                <li key={a.id}>
                  <button className="tbtn" disabled={a.ndpaId === null} onClick={() => insertLink(a, pick)}>
                    <span className="ann-swatch" style={{ background: a.color }} aria-hidden />
                    {a.title.trim() || "Untitled"} <span className="ann-sub">{kindLabel(a)}{a.linkOnly ? " · link only" : ""}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="ann-empty">This slide has no pins or shapes yet. Place one (P), then link to it.</p>
          )}
          <button className="tbtn" onClick={() => setPick(null)}>
            Cancel
          </button>
        </div>
      )}
      <textarea
        ref={area}
        className="desc-edit"
        aria-label="Description (Markdown)"
        placeholder={"What to look for on this slide.\n\n**bold**, *italic*, - lists, # headings.\nSelect words and press Link… to point them at a pin or shape."}
        value={draft}
        onChange={(e) => setDescription(e.target.value)}
        onKeyDown={(e) => e.stopPropagation()}
      />
      <p className="desc-hint">
        Link-only annotations are shown while you edit. A link reads <code>[words](#ann:3)</code>, where 3 is the annotation's number in the file.
      </p>
    </div>
  );
}
