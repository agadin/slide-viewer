// The React side of saving (docs/test-gaps.md, O5): the hooks App.tsx mounts, which decide when annotations
// are loaded and saved (`useAnnotationFile`) and when a visit is recorded (`useAnnotationRetention`), and the
// two dialogs that ask the student something. They run in React on a fake clock (render.ts) with the fake
// hosts of autosave.test.ts and retention.test.ts.
import { createElement } from "react";
import { eq, ok, test } from "./harness";
import { render, type Page } from "./render";
import { A, ann, appDataOf, gate, inFile, ndpa, pin, primaryOf, shown, withHost, type Host } from "./autosave.test";
import { inWebApp, pin as webPin } from "./retention.test";
import { useAnnotationFile } from "../src/lib/autosave";
import { TEMPORARY_TOAST, useAnnotationRetention, useExpiry, useTemporary, DAY_MS } from "../src/lib/retention";
import { setDescription, useAnnUi } from "../src/lib/annotations";
import { answerCopies, askWhichCopy, type CopiesQuestion } from "../src/lib/copies";
import { fireMenu } from "../src/lib/menu";
import { platform } from "../src/lib/backend";
import { useSettings } from "../src/lib/settings";
import { useStore } from "../src/lib/store";
import { CopiesDialog } from "../src/components/CopiesDialog";
import { ExpiryDialog } from "../src/components/ExpiryDialog";
import { AnnotationPanel } from "../src/components/AnnotationPanel";

const B = "/s/B.ndpi";
const st = () => useStore.getState();
const open = (path: string, series?: number) => st().openSlide(path, series);

// ---------------------------------------------------------------- useAnnotationFile

function SavingApp() {
  useAnnotationFile();
  return null;
}
const setDelay = (autosaveMs: number | undefined) =>
  useSettings.setState((s) => ({ s: { ...s.s, annotations: { ...s.s.annotations, autosaveMs: autosaveMs as number } } }));

/** the app with the fake host; only the hook itself registers anything to save */
async function savingApp(fn: (h: Host, page: Page) => Promise<void>, o: { delay?: number; before?: (h: Host) => unknown } = {}) {
  const settings = useSettings.getState();
  try {
    await withHost(async (h) => {
      st().registerFlush("annotations", null);
      await st().closeSlide(); // whatever earlier tests left on screen
      setDelay("delay" in o ? o.delay : 1000);
      await o.before?.(h);
      await render(SavingApp, (page) => fn(h, page));
    });
  } finally {
    useSettings.setState(settings, true);
  }
}

test("wiring: opening a slide shows its annotations, also after switching, closing and reopening", async () => {
  await savingApp(async (h, page) => {
    h.files.set(primaryOf(A), ndpa(["on A"], "about A"));
    h.files.set(primaryOf(B), ndpa(["on B"]));
    eq([shown(), ann().filePath], [[], null], "no slide open: nothing");
    await page.do(() => open(A));
    eq([shown(), ann().description, ann().filePath], [["on A"], "about A", primaryOf(A)], "A opens with its own");
    await page.do(() => open(B));
    eq([shown(), ann().description, ann().filePath], [["on B"], "", primaryOf(B)], "B with its own");
    await page.do(() => st().closeSlide());
    eq([shown(), ann().filePath, ann().saveError, useAnnUi.getState().loadError], [[], null, null, null], "closed: nothing, and no complaint about a file");
    await page.do(() => open(A));
    eq(shown(), ["on A"], "opened again after closing");
    h.files.set(primaryOf(A), ndpa(["on A", "added elsewhere"]));
    await page.do(() => open(A));
    eq(shown(), ["on A", "added elsewhere"], "opening the slide that is already open reads its file again");
    h.files.set(primaryOf(A), ndpa(["replaced"]));
    // the same, when openSlide is done before React looks: then only openNonce says "opened again"
    await page.do(() =>
      useStore.setState((s) => ({
        slide: { ...s.slide, openNonce: s.slide.openNonce + 1 },
        annotations: { ...s.annotations, items: [], description: "", doc: null, filePath: null },
      })),
    );
    eq(shown(), ["replaced"], "also when it opens in no time");
    await page.tick(60_000);
    eq(h.writes, [], "looking at slides writes nothing");
  });
});

test("wiring: a slide that is already open when the app's window starts is read too", async () => {
  await savingApp(async () => eq(shown(), ["on A"], "its annotations are there"), {
    before: (h) => (h.files.set(primaryOf(A), ndpa(["on A"])), open(A)),
  });
});

test("wiring: another image of the same file keeps the annotations and their undo history", async () => {
  await savingApp(async (h, page) => {
    await page.do(() => open(A));
    await page.do(() => pin("mine"));
    await page.do(() => open(A, 1));
    eq([st().slide.info?.seriesIndex, shown(), ann().undo.length], [1, ["mine"], 1], "nothing was read again");
    await page.do(() => pin("on the second image"));
    await page.tick(1000);
    eq(inFile(h, primaryOf(A)), [["mine", "on the second image"], ""], "and saving goes on");
  });
});

test("wiring: an edit is saved once the delay has passed without another one", async () => {
  await savingApp(
    async (h, page) => {
      await page.do(() => open(A));
      await page.do(() => pin("1"));
      await page.tick(2999);
      eq([h.writes, ann().save], [[], "dirty"], "3 s delay: not yet after 2.999 s");
      await page.tick(1);
      eq([h.writes, inFile(h, primaryOf(A)), ann().save], [[primaryOf(A)], [["1"], ""], "saved"], "saved at 3 s");

      await page.do(() => pin("2"));
      await page.tick(2000);
      await page.do(() => pin("3"));
      await page.tick(2000);
      await page.do(() => setDescription("draft"));
      await page.tick(2000);
      await page.do(() => setDescription("final"));
      await page.tick(2999);
      eq(h.writes.length, 1, "each edit, of a pin or the description, starts the wait again");
      await page.tick(1);
      eq([h.writes.length, inFile(h, primaryOf(A))], [2, [["1", "2", "3"], "final"]], "four quick edits: one save, with the last state");
      await page.do(() => setDescription("only text"));
      await page.tick(3000);
      eq([h.writes.length, inFile(h, primaryOf(A))], [3, [["1", "2", "3"], "only text"]], "a change of the description alone is saved too");
      await page.tick(60_000);
      eq([h.writes.length, page.timers()], [3, 0], "then it rests");
    },
    { delay: 3000 },
  );
});

test("wiring: the delay is never under 200 ms, and 1 s when the setting is missing", async () => {
  for (const [delay, wait] of [[50, 200], [-5, 200], [201, 201], [undefined, 1000], [NaN, 1000]] as const)
    await savingApp(
      async (h, page) => {
        await page.do(() => open(A));
        await page.do(() => pin("1"));
        await page.tick(wait - 1);
        eq(h.writes.length, 0, `autosaveMs ${delay}: not before ${wait} ms`);
        await page.tick(1);
        eq(h.writes.length, 1, `autosaveMs ${delay}: saved at ${wait} ms`);
      },
      { delay },
    );
});

test("wiring: a new delay chosen in Preferences counts for the edit that is waiting", async () => {
  await savingApp(
    async (h, page) => {
      await page.do(() => open(A));
      await page.do(() => pin("1"));
      await page.do(() => setDelay(500));
      await page.tick(500);
      eq(h.writes.length, 1, "saved after the new, shorter delay");
      await page.tick(10_000);
      eq(h.writes.length, 1, "and only once");
    },
    { delay: 10_000 },
  );
});

test("wiring: an edit made while a save is running is saved as well", async () => {
  // the running save ends before the next one is due, or after
  for (const late of [false, true])
    await savingApp(async (h, page) => {
      await page.do(() => open(A));
      const disk = gate();
      h.beforeWrite = () => disk.wait();
      await page.do(() => pin("1"));
      await page.tick(1000);
      eq([ann().save, h.writes], ["saving", []], "a slow disk: still saving");
      await page.do(() => pin("2"));
      if (late) await page.tick(1000);
      await page.do(disk.release);
      if (!late) {
        eq([inFile(h, primaryOf(A)), ann().save], [[["1"], ""], "dirty"], "the first save is done, the second edit still waits");
        await page.tick(1000);
      }
      eq([inFile(h, primaryOf(A)), h.writes.length, ann().save], [[["1", "2"], ""], 2, "saved"], late ? "due during the save: written right after it" : "written after its own delay");
    });
});

test("wiring: after a failed save nothing is lost: the next edit, or leaving the slide, saves everything", async () => {
  for (const next of ["edit", "leave"])
    await savingApp(async (h, page) => {
      h.files.set(primaryOf(A), ndpa(["teacher"]));
      await page.do(() => open(A));
      h.beforeWrite = () => Promise.reject(new Error("the disk is full"));
      await page.do(() => pin("1"));
      await page.tick(1000);
      eq([ann().save, ann().saveError?.includes("the disk is full"), shown()], ["error", true, ["teacher", "1"]], "the failure is shown and the edit is still on screen");
      eq(inFile(h, primaryOf(A)), [["teacher"], ""], "the file is as it was");
      h.beforeWrite = () => {};
      if (next === "edit") {
        await page.do(() => pin("2"));
        await page.tick(1000);
      } else await page.do(() => open(B));
      const saved = [primaryOf(A), appDataOf(A)].map((f) => inFile(h, f)).filter((f) => f && f[0]!.includes("1"));
      eq(saved, [[next === "edit" ? ["teacher", "1", "2"] : ["teacher", "1"], ""]], `then ${next}: saved, in one place`);
      eq(ann().saveError, null, "and the error is gone");
    });
});

test("wiring: switching slides or quitting saves at once, without waiting for the delay", async () => {
  await savingApp(async (h, page) => {
    await page.do(() => open(A));
    await page.do(() => pin("on A"));
    await page.do(() => open(B));
    eq([inFile(h, primaryOf(A)), shown()], [[["on A"], ""], []], "switching: A is saved, and B is shown");
    await page.do(() => pin("on B"));
    await page.do(() => st().flushAll());
    eq(inFile(h, primaryOf(B)), [["on B"], ""], "quitting (flushAll): B is saved");
    eq(page.timers(), 0, "the delayed save is no longer needed");
    await page.tick(60_000);
    eq(h.writes, [primaryOf(A), primaryOf(B)], "each was written once");
  });
});

test("wiring: once unmounted, the hook saves nothing and answers to nothing", async () => {
  await savingApp(async (h, page) => {
    h.picked = "/out/copy.ndpa";
    await page.do(() => open(A));
    await page.do(() => pin("1"));
    eq([Object.keys(st().flushers).includes("annotations"), page.timers()], [true, 1], "mounted: registered, and a save is waiting");
    await page.unmount();
    eq([Object.keys(st().flushers).includes("annotations"), page.timers()], [false, 0], "unmounted: neither");
    await page.do(() => fireMenu("export_ndpa"));
    await page.do(() => pin("2"));
    await page.tick(60_000);
    eq([h.writes, h.asked], [[], []], "no save, no export");
  });
});

test("wiring: File ▸ Export .ndpa exports what is on screen", async () => {
  await savingApp(async (h, page) => {
    h.picked = "/out/copy.ndpa";
    await page.do(() => fireMenu("export_ndpa"));
    eq(h.asked.length, 0, "no slide open: nothing to export");
    await page.do(() => open(A));
    await page.do(() => pin("just drawn"));
    await page.do(() => fireMenu("snapshot"));
    eq(h.asked.length, 0, "another menu item doesn't export");
    await page.do(() => fireMenu("export_ndpa"));
    eq([h.asked.length, h.writes, inFile(h, "/out/copy.ndpa")], [1, ["/out/copy.ndpa"], [["just drawn"], ""]], "one question where to, and the file with the unsaved edit");
  });
});

// ---------------------------------------------------------------- useAnnotationRetention

function TemporaryApp() {
  useAnnotationRetention();
  return createElement(AnnotationPanel);
}
function VisitingApp() {
  useAnnotationRetention();
  return null;
}
const MIN = 60_000;
const autosaved = async (page: Page) => {
  await page.do(() => st().setAnnotations({ save: "saving" }));
  await page.do(() => st().setAnnotations({ save: "saved" }));
};

test("wiring: at start, annotations older than 7 days bring up the question; younger ones count as a visit", async () => {
  await inWebApp(async ({ web, clock }) => {
    const last = await web.lastVisit();
    useExpiry.setState({ pending: null });
    await render(VisitingApp, async () => {
      eq(useExpiry.getState().pending, { lastVisit: last!, count: 2 }, "8 days: the question, for two slides");
      eq(await web.lastVisit(), last, "not a visit until it is answered");
    }, clock);
    useExpiry.setState({ pending: null });
    await web.recordVisit(clock.t - 6 * DAY_MS);
    await render(VisitingApp, async () => {
      eq([useExpiry.getState().pending, await web.lastVisit()], [null, clock.t], "6 days: no question, and the visit is recorded");
    }, clock);
  });
});

test("wiring: a start check that ends after the app has gone asks nothing", async () => {
  await inWebApp(async ({ clock }) => {
    useExpiry.setState({ pending: null });
    const check = gate();
    const lastVisit = platform.lastVisit;
    platform.lastVisit = async () => (await check.wait(), lastVisit());
    await render(VisitingApp, async (page) => {
      await page.unmount();
      await page.do(check.release);
      eq(useExpiry.getState().pending, null, "no question");
    }, clock);
  });
});

test("wiring: a start check that fails is harmless", async () => {
  await inWebApp(async ({ web, clock }) => {
    useExpiry.setState({ pending: null });
    const lastVisit = platform.lastVisit;
    platform.lastVisit = () => Promise.reject(new Error("storage is locked"));
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (m: string) => void warnings.push(m);
    try {
      await render(VisitingApp, async (page) => {
        eq([warnings.length, warnings[0]?.includes("storage is locked"), useExpiry.getState().pending], [1, true, null], "it is logged, and nothing is asked");
        platform.lastVisit = lastVisit;
        await page.tick(30 * MIN);
        eq(await web.lastVisit(), clock.t, "later visits are recorded");
      }, clock);
    } finally {
      console.warn = warn;
    }
  });
});

test("wiring: autosaves, returning to the tab and every half hour count as visits, at most one a minute", async () => {
  await inWebApp(async ({ web, clock }) => {
    useExpiry.setState({ pending: null });
    await web.recordVisit(clock.t);
    const start = clock.t;
    const visit = async () => ((await web.lastVisit())! - start) / MIN;
    await render(VisitingApp, async (page) => {
      await page.tick(MIN / 2);
      await autosaved(page);
      await page.setVisible(true);
      eq(await visit(), 0, "within a minute of the start: no new visit");
      await page.tick(MIN / 2);
      await autosaved(page);
      eq(await visit(), 1, "an autosave after a minute");
      await page.tick(2 * MIN);
      await page.do(() => st().setUi({ sidebarOpen: false }));
      await page.do(() => st().setAnnotations({ save: "dirty" }));
      await page.do(() => st().setAnnotations({ description: "typing" }));
      eq(await visit(), 1, "other changes, or an edit that isn't saved yet, are none");
      await page.setVisible(false);
      eq(await visit(), 1, "nor is leaving the tab");
      await page.tick(MIN);
      await page.setVisible(true);
      eq(await visit(), 4, "coming back is");
      await page.tick(25 * MIN);
      eq(await visit(), 4, "29 minutes after the start");
      await page.tick(MIN);
      eq(await visit(), 30, "half an hour: a visit, without touching anything");
      await page.tick(30 * MIN);
      eq(await visit(), 60, "and the next half hour");
      await page.setVisible(false);
      await page.tick(60 * MIN);
      eq(await visit(), 60, "a tab in the background isn't being used");
    }, clock);
  });
});

test("wiring: no visit is recorded while the expiry question waits, nor after the app has gone", async () => {
  await inWebApp(async ({ web, clock }) => {
    useExpiry.setState({ pending: null });
    const last = await web.lastVisit();
    await render(VisitingApp, async (page) => {
      ok(!!useExpiry.getState().pending, "the question is up");
      await page.tick(2 * MIN);
      await autosaved(page);
      await page.setVisible(true);
      await page.tick(60 * MIN);
      eq(await web.lastVisit(), last, "autosave, the tab and the timer record nothing");
    }, clock);

    useExpiry.setState({ pending: null });
    await web.recordVisit(clock.t);
    const start = clock.t;
    await render(VisitingApp, async (page) => {
      eq(page.timers(), 1, "the half-hour timer runs");
      await page.unmount();
      eq(page.timers(), 0, "until the app goes");
      await page.tick(60 * MIN);
      await autosaved(page);
      await page.setVisible(true);
      eq(await web.lastVisit(), start, "then an autosave or the tab is no visit any more");
    }, clock);
  });
});

/** would the browser ask before the page closes? */
const asksBeforeLeaving = () => !window.dispatchEvent(new window.Event("beforeunload", { cancelable: true }));

test("wiring: a browser that stores nothing: the student is told, and asked before losing work", async () => {
  await inWebApp(async ({ clock }) => {
    const before = useStore.getState();
    platform.annotationsLast = async () => false;
    try {
      st().setSlide({ path: "/Slide Library/a.svs", info: { id: 1, calibrated: true } as never });
      st().setAnnotations({ items: [], description: "", save: "idle" });
      st().setUi({ toast: null });
      await render(TemporaryApp, async (page) => {
        const text = () => page.document.body.textContent ?? "";
        eq(st().ui.toast?.text, TEMPORARY_TOAST, "a message at start");
        ok(text().includes("gone when you close or reload this page"), "the Annotations tab says so");
        ok(!/saves automatically|removed after/.test(text()), "and promises nothing else");
        ok(!asksBeforeLeaving(), "nothing to lose yet: no question");
        await page.do(() => st().setAnnotations({ items: [webPin("Q1")], save: "saved" }));
        ok(!/Saved/.test(text()) && text().includes("Not kept after this page closes"), "a save isn't shown as one");
        ok(asksBeforeLeaving(), "with a pin on the slide the browser asks");
        await page.do(() => st().setSlide({ path: "/Slide Library/b.svs" }));
        await page.do(() => st().setAnnotations({ items: [], save: "idle" }));
        ok(asksBeforeLeaving(), "also from another slide");
        await page.do(() => st().setSlide({ path: "/Slide Library/a.svs" }));
        await page.do(() => st().setAnnotations({ items: [], save: "idle" }));
        ok(asksBeforeLeaving(), "a slide that is still loading counts as it was");
        await page.do(() => st().setAnnotations({ save: "saved" }));
        ok(!asksBeforeLeaving(), "the last pin was deleted: nothing to lose");
        await page.do(() => st().setAnnotations({ description: "a note", save: "dirty" }));
        ok(asksBeforeLeaving(), "a description counts too");
        await page.unmount();
        ok(!asksBeforeLeaving() && !useTemporary.getState().temporary, "gone with the app");
      }, clock);
    } finally {
      useStore.setState(before, true);
    }
  });
});

test("wiring: a browser that stores annotations: no warning", async () => {
  await inWebApp(async ({ clock }) => {
    const before = useStore.getState();
    try {
      st().setSlide({ path: "/Slide Library/a.svs", info: { id: 1, calibrated: true } as never });
      st().setAnnotations({ items: [], description: "", save: "idle" });
      st().setUi({ toast: null });
      await render(TemporaryApp, async (page) => {
        const text = page.document.body.textContent ?? "";
        ok(st().ui.toast === null && !text.includes("gone when you close"), "nothing is said");
        ok(/draw shapes\. Everything saves automatically in this browser and is removed after 7 days without a visit\./.test(text), "the usual text");
        await page.do(() => st().setAnnotations({ items: [webPin("Q1")], save: "saved" }));
        ok((page.document.querySelector(".ann-status")?.textContent ?? "") === "Saved" && !asksBeforeLeaving(), "saved, and no question on leaving");
      }, clock);
    } finally {
      useStore.setState(before, true);
    }
  });
});

test("wiring: where annotations don't expire (the desktop), nothing is checked or recorded", async () => {
  await inWebApp(async ({ web, clock }) => {
    useExpiry.setState({ pending: null });
    const last = await web.lastVisit();
    (platform as { can: typeof platform.can }).can = { ...platform.can, annotationExpiry: false };
    await render(VisitingApp, async (page) => {
      eq([useExpiry.getState().pending, page.timers()], [null, 0], "no question, no timer");
      await page.tick(60 * MIN);
      await autosaved(page);
      await page.setVisible(true);
      eq(await web.lastVisit(), last, "no visit");
    }, clock);
  });
});

// ---------------------------------------------------------------- the dialogs

const labels = (page: Page) => page.buttons().map((b) => b.textContent);
const focused = (page: Page) => page.document.activeElement?.textContent;

test("copies dialog: two buttons, the newer copy first in line, and each sends its own answer", async () => {
  await withHost(async () => {
    st().setSlide({ path: A });
    const q = (slideMs: number, appMs: number): CopiesQuestion => ({
      slidePath: A,
      slide: { count: 1, hasDescription: false, modifiedMs: slideMs },
      app: { count: 3, hasDescription: true, modifiedMs: appMs },
    });
    await render(CopiesDialog, async (page) => {
      eq(labels(page), [], "no question: no dialog");
      for (const [label, want, times] of [["Use the slide's file", "slide", [2, 1]], ["Use the app's copy", "app", [1, 2]]] as const) {
        let got: unknown = "nothing";
        await page.do(() => void askWhichCopy(q(times[0], times[1])).then((c) => (got = c)));
        eq(labels(page), ["Use the slide's file", "Use the app's copy"], "both can be chosen");
        eq(focused(page), label, "the focus is on the one saved last");
        const rows = [...page.document.querySelectorAll("li")].map((li) => li.textContent!);
        ok(/\b1 annotation\b/.test(rows[0]) && /\b3 annotations and a description\b/.test(rows[1]), "each says what it holds");
        eq(rows.map((r) => r.includes("(newer)")), [want === "slide", want === "app"], "and the newer one is marked");
        await page.click(label);
        eq([got, labels(page)], [want, []], `"${label}" answers ${want} and closes the dialog`);
      }
    });
  });
});

test("copies dialog: only shown for the slide that is open", async () => {
  await withHost(async () => {
    st().setSlide({ path: B });
    await render(CopiesDialog, async (page) => {
      const info = { count: 1, hasDescription: false, modifiedMs: 1 };
      await page.do(() => void askWhichCopy({ slidePath: A, slide: info, app: info }));
      eq(labels(page), [], "a question about A while B is open: no dialog");
      await page.do(() => st().setSlide({ path: A }));
      eq(labels(page).length, 2, "A is open: the dialog");
      await page.do(() => answerCopies(null));
    });
  });
});

test("expiry dialog: Remove removes, Download all first downloads and then removes", async () => {
  for (const [label, files] of [["Remove", 0], ["Download all first", 1]] as const)
    await inWebApp(async ({ web, clock }) => {
      await render(ExpiryDialog, async (page) => {
        eq([labels(page), focused(page)], [["Remove", "Download all first"], "Download all first"], "two buttons, the focus on the safe one");
        ok(page.document.body.textContent!.includes("2 slides"), "it says how many slides");
        const removing = gate();
        const remove = platform.removeStoredAnnotations;
        platform.removeStoredAnnotations = async () => (await removing.wait(), remove());
        await page.click(label);
        eq([page.buttons().map((b) => b.disabled), page.downloads.length], [[true, true], files], `${label}: ${files} download(s), and no second click while it works`);
        await page.do(removing.release);
        eq([labels(page), await web.storedAnnotations()], [[], []], "then everything is removed and the dialog closes");
        await page.tick(5000); // the download's link is released
      }, clock);
    });
});

test("expiry dialog: says so when the latest edit isn't in the download, and removes nothing yet", async () => {
  await inWebApp(async ({ web, clock }) => {
    await render(ExpiryDialog, async (page) => {
      const alert = () => page.document.querySelector('[role="alert"]')?.textContent ?? null;
      eq(alert(), null, "no problem to begin with");
      platform.writeText = () => Promise.reject(new Error("storage is full"));
      await page.do(() => st().commit([...ann().items, webPin("unsaved")]));
      await page.click("Download all first");
      ok(alert()?.includes("storage is full") && alert()!.includes("Nothing has been removed"), "it says what went wrong and that nothing is gone");
      eq([(await web.storedAnnotations()).length, page.buttons().map((b) => b.disabled)], [2, [false, false]], "which is true, and both buttons work again");
      await page.click("Remove");
      eq([labels(page), await web.storedAnnotations()], [[], []], "Remove goes on without it");
      await page.tick(5000);
    }, clock);
  });
});
