import { Modal } from "./Modal";
import { RETENTION_DAYS, answerExpiry, useExpiry } from "../lib/retention";

/**
 * Annotations kept in the browser expired (lib/retention.ts, platform.can.annotationExpiry): they are removed
 * either way, after an optional download. A choice is needed, so Esc and the backdrop don't dismiss it; Tab
 * moves between the two buttons, and the focus starts on the safe one (download first).
 */
export function ExpiryDialog() {
  const { pending, busy, problem } = useExpiry();
  if (!pending) return null;
  const when = new Date(pending.lastVisit).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const files = `${pending.count} slide${pending.count === 1 ? "" : "s"}`;
  return (
    <Modal className="sv-expiry" onClose={() => {}} escape={false} help="annotating/kept-for-7-days">
      <h2>Your saved annotations have expired</h2>
      <p>
        You last used Slide Viewer in this browser on <b>{when}</b>. Annotations are kept in the browser for {RETENTION_DAYS} days
        without a visit, so the annotations saved here (on {files}) have expired and will now be removed.
      </p>
      <p className="muted small">Download them first to keep a copy: one .zip with an .ndpa file per slide, which you can import again or open in NDP.view2.</p>
      {problem && (
        <p className="warn" role="alert">
          {problem}
        </p>
      )}
      <div className="modal-actions">
        <div className="grow" />
        <button className="btn ghost" onClick={() => void answerExpiry(false)} disabled={busy}>
          Remove
        </button>
        <button className="btn light" onClick={() => void answerExpiry(true)} disabled={busy} autoFocus>
          Download all first
        </button>
      </div>
    </Modal>
  );
}
