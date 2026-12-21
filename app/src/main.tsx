import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./App.css";
import { PreferencesWindow } from "./components/SettingsDialog";
import { HelpWindow } from "./components/HelpPanel";
import { initA11y } from "./lib/a11y";
import { installLongPress } from "./lib/longpress";
import { isIPad } from "./lib/platform/env";

// Preferences ▸ Accessibility (text size, contrast, motion) applies in every window
initA11y();
// iPad: a long press opens the right-click menus (WebKit sends no contextmenu for a finger)
if (isIPad) {
  installLongPress();
  document.documentElement.classList.add("touch-ipad");
}

const which = new URLSearchParams(location.search).get("window");
// dev-only end-to-end smoke run (tools/smoke.sh); stripped from production builds
if (import.meta.env.DEV && !which && new URLSearchParams(location.search).has("smoke")) void import("./dev/smoke");

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>{which === "preferences" ? <PreferencesWindow /> : which === "help" ? <HelpWindow /> : <App />}</React.StrictMode>,
);
