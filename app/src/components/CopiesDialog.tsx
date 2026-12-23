import { Modal } from "./Modal";
import { basename } from "../lib/backend";
import { answerCopies, newerCopy, useCopies, type CopyChoice, type CopyInfo } from "../lib/copies";
import { useStore } from "../lib/store";

const describe = (c: CopyInfo) => {
  const what = `${c.count} annotation${c.count === 1 ? "" : "s"}${c.hasDescription ? " and a description" : ""}`;
  return c.modifiedMs ? `${what}, saved ${new Date(c.modifiedMs).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}` : what;
};

/**
 * The slide has two different .ndpa files (lib/copies.ts). A choice is needed before anything can be saved, so
 * Esc and the backdrop don't dismiss it; the focus starts on the copy saved last.
 */
export function CopiesDialog() {
  const pending = useCopies((s) => s.pending);
  const path = useStore((s) => s.slide.path);
  if (!pending || pending.slidePath !== path) return null;
  const newer = newerCopy(pending);
  const row = (c: CopyChoice, name: string) => (
    <li>
      <b>{name}</b>: {describe(pending[c])}
      {c === newer && pending[c].modifiedMs ? " (newer)" : ""}
    </li>
  );
  const button = (c: CopyChoice, label: string) => (
    <button className={`btn ${c === newer ? "light" : "ghost"}`} onClick={() => answerCopies(c)} autoFocus={c === newer}>
      {label}
    </button>
  );
  return (
    <Modal className="sv-expiry" onClose={() => {}} escape={false} help="annotating/two-copies-of-your-annotations">
      <h2>Which annotations do you want to use?</h2>
      <p>
        There are two different sets for <b>{basename(path)}</b>. This happens when the file next to the slide couldn't be saved, so some
        work went to the app's data folder.
      </p>
      <ul>
        {row("slide", "Next to the slide")}
        {row("app", "In the app's data folder")}
      </ul>
      <p className="muted small">The other set isn't deleted: it is kept in the app's data folder.</p>
      <div className="modal-actions">
        <div className="grow" />
        {button("slide", "Use the slide's file")}
        {button("app", "Use the app's copy")}
      </div>
    </Modal>
  );
}
