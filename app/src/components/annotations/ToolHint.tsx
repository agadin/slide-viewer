/**
 * While a drawing tool is on (P R F C B), a small card at the top of the slide says which one, what a
 * click does, and how to stop: V, Esc, the tool's key again, or the Stop button. Owner: annotations.
 * (Students found the tools easy to start and hard to leave, with the tool bar hidden by default.)
 */
import { useStore } from "../../lib/store";
import { fireMenu } from "../../lib/menu";
import { TOOLS, type Tool } from "../../lib/types";

const WHAT: Record<Exclude<Tool, "pan">, string> = {
  pin: "Click to place a pin",
  ruler: "Drag to measure",
  freehand: "Drag around a structure, or click point by point",
  circle: "Drag out from the centre",
  rectangle: "Drag from corner to corner",
};

export function ToolHint() {
  const tool = useStore((s) => s.annotations.tool);
  const setTool = useStore((s) => s.setTool);
  if (tool === "pan") return null;
  const t = TOOLS.find((x) => x.id === tool);
  return (
    <div className="sv-toolhint sv-glass" role="status">
      <span className="name">{t?.label ?? tool} tool</span>
      <span className="what">{WHAT[tool]}</span>
      <span className="keys">
        <kbd>V</kbd> or <kbd>Esc</kbd> to stop
      </span>
      <button type="button" className="tbtn" onClick={() => setTool("pan")} title="Back to Pan (V)" aria-keyshortcuts="V">
        Stop
      </button>
      <button type="button" className="tbtn" onClick={() => fireMenu("shortcuts")} title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" aria-keyshortcuts="?">
        ?
      </button>
    </div>
  );
}
