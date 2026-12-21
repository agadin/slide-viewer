// iPad: a long press opens the right-click menus (src/lib/longpress.ts)
import { eq, ok, test } from "./harness";
import { JSDOM } from "jsdom";
import { installLongPress } from "../src/lib/longpress";

const { window: w } = new JSDOM("<!doctype html><body></body>");
const document = w.document;
const MouseEvent = w.MouseEvent;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
function ptr(type: string, x: number, y: number, pointerType = "touch", pointerId = 1) {
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperty(e, "pointerType", { value: pointerType });
  Object.defineProperty(e, "pointerId", { value: pointerId });
  Object.defineProperty(e, "isPrimary", { value: pointerId === 1 });
  return e;
}

test("long press: a finger held still opens the right-click menu where it pressed", async () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const got: { x: number; y: number; button: number }[] = [];
  el.addEventListener("contextmenu", (e) => got.push({ x: e.clientX, y: e.clientY, button: e.button }));
  const off = installLongPress(document, 30);
  try {
    el.dispatchEvent(ptr("pointerdown", 40, 50));
    el.dispatchEvent(ptr("pointermove", 43, 52)); // a little drift is fine
    await wait(60);
    eq(got, [{ x: 40, y: 50, button: 2 }], "held still: contextmenu at the press point");
    el.dispatchEvent(ptr("pointerup", 43, 52));
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    let clicked = false;
    el.addEventListener("click", () => (clicked = true));
    el.dispatchEvent(click);
    ok(!clicked, "the click after the press is swallowed");

    got.length = 0;
    el.dispatchEvent(ptr("pointerdown", 40, 50));
    el.dispatchEvent(ptr("pointermove", 80, 50)); // a pan
    await wait(60);
    el.dispatchEvent(ptr("pointerup", 80, 50));
    eq(got.length, 0, "moving the finger cancels");

    el.dispatchEvent(ptr("pointerdown", 40, 50));
    el.dispatchEvent(ptr("pointerdown", 90, 50, "touch", 2)); // a pinch
    await wait(60);
    el.dispatchEvent(ptr("pointerup", 90, 50, "touch", 2));
    el.dispatchEvent(ptr("pointerup", 40, 50));
    eq(got.length, 0, "a second finger cancels");

    el.dispatchEvent(ptr("pointerdown", 40, 50));
    await wait(10);
    el.dispatchEvent(ptr("pointerup", 40, 50));
    await wait(60);
    eq(got.length, 0, "a short tap doesn't open the menu");

    el.dispatchEvent(ptr("pointerdown", 40, 50, "mouse"));
    await wait(60);
    el.dispatchEvent(ptr("pointerup", 40, 50, "mouse"));
    eq(got.length, 0, "a mouse keeps its own right-click (no long press)");
  } finally {
    off();
    el.remove();
  }
});
