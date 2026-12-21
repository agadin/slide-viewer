import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./App.css";
import { PreferencesWindow } from "./components/SettingsDialog";
import { HelpWindow } from "./components/HelpPanel";
import { initA11y } from "./lib/a11y";
import { installLongPress } from "./lib/longpress";
import { isIPhone, isTouchIOS } from "./lib/platform/env";
import { useStore } from "./lib/store";

// Preferences ▸ Accessibility (text size, contrast, motion) applies in every window
initA11y();
// iPad and iPhone: a long press opens the right-click menus (WebKit sends no contextmenu for a finger);
// .touch-ipad sizes controls for fingers (both devices), .touch-phone makes the panels full-screen sheets
if (isTouchIOS) {
  installLongPress();
  document.documentElement.classList.add("touch-ipad");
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
