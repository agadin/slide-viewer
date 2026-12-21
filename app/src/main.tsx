import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./App.css";
import { PreferencesWindow } from "./components/SettingsDialog";
import { HelpWindow } from "./components/HelpPanel";
import { initA11y } from "./lib/a11y";
import { installLongPress } from "./lib/longpress";
import { installKeepInPlace } from "./lib/keepinplace";
import { isIPhone, isTouchIOS } from "./lib/platform/env";
import { useStore } from "./lib/store";
import { platform } from "./lib/backend";

// Preferences ▸ Accessibility (text size, contrast, motion) applies in every window
initA11y();
// iPad and iPhone: a long press opens the right-click menus (WebKit sends no contextmenu for a finger);
// .touch-ipad sizes controls for fingers (both devices), .touch-phone makes the panels full-screen sheets
if (isTouchIOS) {
  installLongPress();
  // the keyboard scrolls the page and panels to show a field; put them back (lib/keepinplace.ts)
  installKeepInPlace(() => platform.resetPageScroll?.());
  document.documentElement.classList.add("touch-ipad");
}
// the iPad / iPhone app: tapping a text or number box whose text is under 16px makes iOS zoom the whole page in,
// and it never zooms back out (the Image panel stayed magnified and cut off). The app zooms the slide, never
// the page, so cap the page's zoom at 1. (Only the app: the web build in Safari keeps pinch-to-zoom.)
if (platform.target === "ios") {
  const vp = document.querySelector('meta[name="viewport"]');
  if (vp) vp.setAttribute("content", "width=device-width, initial-scale=1.0, maximum-scale=1.0, viewport-fit=cover");
}
if (isIPhone) {
  document.documentElement.classList.add("touch-phone");
  // one sheet at a time on a phone: start on the slide list, with the image panel closed
  useStore.getState().setUi({ sidebarOpen: true, panelOpen: false });
}

const which = new URLSearchParams(location.search).get("window");
// dev-only end-to-end smoke run (tools/smoke.sh); stripped from production builds
if (import.meta.env.DEV && !which && new URLSearchParams(location.search).has("smoke")) void import("./dev/smoke");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>{which === "preferences" ? <PreferencesWindow /> : which === "help" ? <HelpWindow /> : <App />}</React.StrictMode>,
);
