/**
 * The keyboard shortcut legend (? key, the ? on the tool card, the slide menu): every key on one sheet.
 * It shows the Help page docs/help/shortcuts.md itself, so the legend and the page never disagree.
 */
import { useState } from "react";
import { Modal } from "./Modal";
import { useMenuEvent } from "../lib/menu";
import { article, helpImage, parseRef } from "../lib/help";
import { renderMarkdown } from "../lib/markdown";
import { openExternal, showHelp } from "../lib/backend";

export function ShortcutsDialog() {
  const [open, setOpen] = useState(false);
  useMenuEvent("shortcuts", () => setOpen((o) => !o));
  const a = article("shortcuts");
  if (!open || !a) return null;
  const close = () => setOpen(false);
  const onLink = (href: string) => {
    if (/^https?:\/\//.test(href)) return void openExternal(href);
    const r = parseRef(href.startsWith("#") ? `shortcuts/${href.slice(1)}` : href);
    close();
    void showHelp(r.anchor ? `${r.id}/${r.anchor}` : r.id);
  };
  return (
    <Modal className="sv-keys" onClose={close} help="shortcuts">
      <div className="sv-keys-head">
        <h2>Keyboard shortcuts</h2>
        <div className="grow" />
        <button className="btn ghost" onClick={close} autoFocus>
          Close
        </button>
      </div>
      <div className="hp-body sv-keys-body">
        <article className="hp-article">{renderMarkdown({ ...a, blocks: a.blocks.filter((b) => !(b.t === "h" && b.depth === 1)) }, { image: helpImage, onLink })}</article>
      </div>
    </Modal>
  );
}
