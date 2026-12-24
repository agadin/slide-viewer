// Headless logic tests. Run: npm run test:logic  (tests/run-logic.mjs: bundled with rolldown, run with node + jsdom)
// Each feature's tests live in its own file (owned by that builder); add new files to the list below.
import "./setup-window";
import "./xml-parser";
import { run } from "./harness";
import "./foundation.test";
import "./annotations.test";
import "./annotation-model.test";
import "./store.test";
import "./filters.test";
import "./filter-math.test";
import "./filter-auto.test";
import "./browser.test";
import "./viewer.test";
import "./formats.test";
import "./release.test";
import "./ndpa-oracle.test";
import "./datasafety.test";
import "./autosave.test";
import "./ndpa-edits.test";
import "./pinstyle.test";
import "./adjust-undo.test";
import "./descriptions.test";
import "./a11y-semantics.test";
import "./a11y-keyboard.test";

import "./a11y-visual.test";
import "./a11y-audit.test";
import "./keys.test";
import "./settings.test";
import "./announce.test";
import "./dialogs-focus.test";
import "./colour-sampler.test";
// ==== web-demo: platform seam ====
import "./platform.test";
import "./longpress.test";
import "./web-store.test";
import "./webtiles.test";
import "./web-platform.test";
import "./retention.test";
import "./react-wiring.test";
// ==== end web-demo ====

await run();
