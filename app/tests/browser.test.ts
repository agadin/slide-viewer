// Tests for the folder browser (lib/browser.ts, lib/thumbs.ts). Owner: browser builder (CONTRACTS.md).
import { eq, ok, test } from "./harness";
import {
  allDirs,
  ancestors,
  buildRows,
  dirCompare,
  displayName,
  fmtSize,
  matchesQuery,
  naturalCompare,
  neighbour,
  noteAnnotationsSaved,
  openEntry,
  openFolder,
  rescan,
  revealDir,
  setCollapsed,
  stepSlide,
  summarize,
  toggleDir,
  visibleSlides,
} from "../src/lib/browser";
import { TaskQueue, thumbKey } from "../src/lib/thumbs";
import { useStore } from "../src/lib/store";
import { useSettings } from "../src/lib/settings";
import { platform } from "../src/lib/backend";
import type { ScanEntry, ScanResult } from "../src/lib/types";

const E = (dir: string, name: string, extra: Partial<ScanEntry> = {}): ScanEntry => ({
  path: `/root/${dir ? `${dir}/` : ""}${name}`,
  name,
  dir,
  ext: name.slice(name.lastIndexOf(".")).toLowerCase(),
  size: 1000,
  modifiedMs: 1,
  annotationPath: null,
  ...extra,
});

const sample = (): ScanEntry[] => [
  E("Week 10", "b.svs"),
  E("Week 2/sub", "c.png"),
  E("", "VMS110.ndpi"),
  E("", "VMS104.ndpi", { annotationPath: "/root/VMS104.ndpi.ndpa", annotationCount: 3 }),
  E("Week 2", "a.tif"),
  E("Only/Deeper", "d.czi"),
];

test("browser: natural order", () => {
  ok(naturalCompare("Slide 2", "slide 10") < 0, "Slide 2 < slide 10");
  ok(naturalCompare("VMS104", "VMS110") < 0, "VMS104 < VMS110");
  ok(naturalCompare("a", "A") !== 0, "ties broken (stable order)");
  ok(dirCompare("", "a") < 0 && dirCompare("a", "a/b") < 0, "root, then a folder, then its subfolders");
  ok(dirCompare("a/b", "a b") < 0, "component-wise, like scan.rs");
  ok(dirCompare("Week 2", "Week 10") < 0, "Week 2 < Week 10");
  eq(ancestors("a/b/c"), ["a", "a/b", "a/b/c"], "ancestors");
  eq(ancestors(""), [], "no ancestors for the root");
});

test("browser: search", () => {
  const e = E("Week 2", "VMS104.ndpi");
  ok(matchesQuery(e, ""), "empty query matches");
  ok(matchesQuery(e, "vms104"), "case-insensitive name");
  ok(matchesQuery(e, "week 104"), "words may match folder and name");
  ok(!matchesQuery(e, "week 105"), "every word must match");
  eq(displayName(e), "VMS104", "extension hidden");
  eq(displayName(E("", ".ndpi")), ".ndpi", "a bare extension stays");
  eq(visibleSlides(sample(), "week").map((x) => x.name), ["a.tif", "c.png", "b.svs"], "filtered, in tree order");
});

test("browser: tree rows", () => {
  const rows = buildRows(sample(), []);
  eq(
    rows.map((r) => (r.kind === "dir" ? `${"  ".repeat(r.depth)}[${r.name}] ${r.count}` : `${"  ".repeat(r.depth)}${r.entry.name}`)),
    ["VMS104.ndpi", "VMS110.ndpi", "[Only] 1", "  [Deeper] 1", "    d.czi", "[Week 2] 2", "  a.tif", "  [sub] 1", "    c.png", "[Week 10] 1", "  b.svs"],
    "slides first, then subfolders; intermediate folders appear",
  );
  const col = buildRows(sample(), ["Week 2", "Only/Deeper"]);
  ok(!col.some((r) => r.kind === "slide" && r.entry.dir.startsWith("Week 2")), "collapsed folder hides its slides");
  ok(col.some((r) => r.kind === "dir" && r.dir === "Week 2" && !r.open), "collapsed folder row stays");
  ok(!col.some((r) => r.kind === "dir" && r.dir === "Week 2/sub"), "and hides its subfolders");
  const q = buildRows(sample(), ["Week 2"], "c.png");
  eq(
    q.map((r) => r.key),
    ["d:Week 2", "d:Week 2/sub", "s:/root/Week 2/sub/c.png"],
    "search shows only matching folders, expanded",
  );
  const root = buildRows([E("", "x.ndpi", { annotationCount: 2, annotationPath: "p" }), E("A", "y.ndpi", { annotationCount: 1, annotationPath: "q" })], []);
  const a = root.find((r) => r.kind === "dir");
  ok(a?.kind === "dir" && a.annotated === 1 && a.count === 1, "folder counts annotated slides");
  eq(allDirs(sample()), ["Only", "Only/Deeper", "Week 2", "Week 2/sub", "Week 10"], "allDirs");
  eq(buildRows([], []), [], "nothing scanned, no rows");
});

test("browser: stepping", () => {
  const list = visibleSlides(sample());
  eq(neighbour(list, null, 1)?.name, "VMS104.ndpi", "from nowhere, next is the first");
  eq(neighbour(list, null, -1)?.name, "b.svs", "from nowhere, previous is the last");
  eq(neighbour(list, "/root/VMS110.ndpi", 1)?.name, "d.czi", "next crosses into a folder");
  eq(neighbour(list, "/root/Week 10/b.svs", 1), null, "no wrap at the end");
  eq(neighbour(list, "/root/VMS104.ndpi", -1), null, "no wrap at the start");
  eq(neighbour([], null, 1), null, "empty list");
});

test("browser: summary and sizes", () => {
  eq(summarize(sample()), { slides: 6, annotated: 1, annotations: 3 }, "summary");
  eq(fmtSize(0), "", "zero");
  eq(fmtSize(999), "999 B", "bytes");
  eq(fmtSize(1_450_000_000), "1.4 GB", "GB");
  eq(fmtSize(250_000_000), "250 MB", "MB");
});

test("browser: store actions (collapse, step, badge)", async () => {
  const st = useStore.getState();
  const realOpen = st.openSlide;
  const opened: string[] = [];
  useStore.setState({
    openSlide: async (p: string) => {
      opened.push(p);
      useStore.getState().setSlide({ path: p });
    },
  });
  try {
    const scan: ScanResult = { root: "/root", entries: visibleSlides(sample()), errors: [] };
    useStore.getState().setBrowser({ root: "/root", scan, query: "", collapsedDirs: [] });
    useStore.getState().setSlide({ path: null });

    toggleDir("Week 2");
    eq(useStore.getState().browser.collapsedDirs, ["Week 2"], "toggle collapses");
    eq(useSettings.getState().s.browser.collapsed["/root"], ["Week 2"], "collapsed folders remembered per root");
    toggleDir("Week 2", false);
    eq(useStore.getState().browser.collapsedDirs, ["Week 2"], "toggle(false) on a collapsed folder is a no-op");
    setCollapsed(["Week 2", "Week 2/sub", "Only"]);
    revealDir("Week 2/sub");
    eq(useStore.getState().browser.collapsedDirs, ["Only"], "revealDir expands the ancestors");

    stepSlide(1);
    eq(opened, ["/root/VMS104.ndpi"], "] with nothing open opens the first slide");
    stepSlide(1);
    stepSlide(1);
    eq(opened.at(-1), "/root/Only/Deeper/d.czi", "steps into folders in tree order");
    eq(useStore.getState().browser.collapsedDirs, [], "the folder of the opened slide is expanded");
    useStore.getState().setSlide({ path: "/root/Week 10/b.svs" });
    const n = opened.length;
    stepSlide(1);
    ok(opened.length === n && useStore.getState().ui.toast?.text.includes("last"), "] on the last slide shows a toast and stays");
    useStore.getState().setBrowser({ query: "week 2" });
    useStore.getState().setSlide({ path: null });
    stepSlide(-1);
    eq(opened.at(-1), "/root/Week 2/sub/c.png", "[ respects the search filter");
    useStore.getState().setBrowser({ query: "" });

    noteAnnotationsSaved("/root/VMS110.ndpi", "/root/VMS110.ndpi.ndpa", 2);
    const e = useStore.getState().browser.scan!.entries.find((x) => x.name === "VMS110.ndpi")!;
    ok(e.annotationPath === "/root/VMS110.ndpi.ndpa" && e.annotationCount === 2, "a save updates the badge");
    const before = useStore.getState().browser.scan;
    noteAnnotationsSaved("/root/VMS110.ndpi", "/root/VMS110.ndpi.ndpa", 2);
    ok(useStore.getState().browser.scan === before, "no change, no new scan object");
    noteAnnotationsSaved("/elsewhere/x.ndpi", "/elsewhere/x.ndpi.ndpa", 1);
    ok(useStore.getState().browser.scan === before, "slides outside the folder are ignored");
  } finally {
    useStore.setState({ openSlide: realOpen });
  }
});

test("browser: openFolder scans and remembers", async () => {
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
  const calls: string[] = [];
  w.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args: { dir?: string }) => {
      calls.push(cmd);
      if (cmd === "scan_folder") {
        if (args.dir === "/bad") throw "no such folder";
        return { root: args.dir, entries: [E("B", "z.svs"), E("", "a.ndpi")], errors: [] } satisfies ScanResult;
      }
      throw new Error(`unexpected ${cmd}`);
    },
    transformCallback: () => 0,
  };
  try {
    useSettings.getState().setSection("browser", { collapsed: { "/course": ["B", "Gone"] } });
    await openFolder("/course");
    const b = useStore.getState().browser;
    ok(calls.includes("scan_folder"), "scan_folder invoked");
    eq(b.scan?.entries.map((x) => x.name), ["a.ndpi", "z.svs"], "entries in tree order");
    ok(!b.scanning && !b.error, "scan finished");
    eq(useSettings.getState().s.browser.lastFolder, "/course", "last folder remembered");
    eq(b.collapsedDirs, ["B"], "collapsed folders restored, vanished ones dropped");
    await openFolder("/bad");
    const b2 = useStore.getState().browser;
    ok(b2.root === "/bad" && b2.error?.includes("no such folder") && !b2.scanning, "scan errors are shown");
  } finally {
    delete w.__TAURI_INTERNALS__;
    useStore.getState().setBrowser({ root: null, scan: null, error: null, collapsedDirs: [] });
  }
});

test("browser: names, badges and sizes at their limits", () => {
  eq(displayName({ name: "Skin.NDPI", ext: ".ndpi" }), "Skin", "the extension's case doesn't matter");
  eq(displayName({ name: "Skin.ndpi", ext: "" }), "Skin.ndpi", "no known extension: the whole name");
  eq(displayName({ name: "Skin.ndpi.zip", ext: ".ndpi" }), "Skin.ndpi.zip", "only at the end");
  ok(matchesQuery({ dir: "Week 2", name: "a.tif" }, "  A.TIF   week "), "extra spaces and the order don't matter");
  eq([naturalCompare("b", "a") > 0, naturalCompare("x", "x"), naturalCompare("A", "a") < 0, naturalCompare("a", "A") > 0], [true, 0, true, true], "a fixed order, also for names that differ only in case");
  eq([fmtSize(1), fmtSize(1000), fmtSize(99_900), fmtSize(100_000), fmtSize(1e6), fmtSize(2.5e12), fmtSize(5e15)], ["1 B", "1.0 KB", "99.9 KB", "100 KB", "1.0 MB", "2.5 TB", "5000 TB"], "sizes");
  // an annotation file that wasn't counted (too large) still makes the slide an annotated one; an empty one doesn't
  const list = [E("A", "1.ndpi", { annotationPath: "x" }), E("A", "2.ndpi", { annotationPath: "y", annotationCount: 0 }), E("A", "3.ndpi", { annotationPath: "z", annotationCount: 4 })];
  eq(summarize(list), { slides: 3, annotated: 2, annotations: 4 }, "footer");
  const dir = buildRows(list, [])[0];
  ok(dir.kind === "dir" && dir.count === 3 && dir.annotated === 2, "folder row");
  ok(buildRows(sample(), ["Week 2"], "   ").some((r) => r.kind === "dir" && r.dir === "Week 2" && !r.open), "spaces aren't a search: folders stay closed");
  eq([neighbour(list, "/root/A/2.ndpi", 0), neighbour(list, "/root/A/2.ndpi", -1)?.name, neighbour(list, "/gone.ndpi", 1)?.name], [null, "1.ndpi", "1.ndpi"], "steps");
});

/** the store, settings and platform as a test wants them, put back afterwards */
async function atDesk(host: Partial<typeof platform>, fn: (opened: string[]) => unknown) {
  const store = useStore.getState(), settings = useSettings.getState();
  const real = Object.fromEntries(Object.keys(host).map((k) => [k, platform[k as keyof typeof platform]]));
  const opened: string[] = [];
  Object.assign(platform, host);
  try {
    useSettings.getState().setSection("browser", { collapsed: {}, lastFolder: null, hideOnPick: false });
    useStore.getState().setBrowser({ root: null, scan: null, scanning: false, progress: null, error: null, query: "", collapsedDirs: [] });
    useStore.getState().setSlide({ path: null, error: null });
    useStore.getState().setUi({ sidebarOpen: true, toast: null });
    useStore.setState({ openSlide: async (path) => (opened.push(path), useStore.getState().setSlide({ path, error: null })) });
    await fn(opened);
  } finally {
    Object.assign(platform, real);
    useStore.setState(store, true);
    useSettings.setState(settings, true);
  }
}
const b = () => useStore.getState().browser;
const remembered = () => useSettings.getState().s.browser.collapsed;
const result = (root: string, ...entries: ScanEntry[]): ScanResult => ({ root, entries, errors: [] });

test("browser: choosing a folder, or cancelling", async () => {
  let pick: string | null = null;
  const scanned: string[] = [];
  await atDesk({ pickFolder: async () => pick, scanFolder: async (d) => (scanned.push(d), result(d)) }, async () => {
    await openFolder();
    eq([b().root, scanned, useSettings.getState().s.browser.lastFolder], [null, [], null], "cancelled: nothing changes");
    await rescan();
    eq([scanned, b().scanning], [[], false], "no folder: nothing to rescan");
    pick = "/course";
    await openFolder();
    eq([b().root, scanned], ["/course", ["/course"]], "the chosen folder is scanned");
  });
});

test("browser: at launch a missing last folder is reported, not scanned", async () => {
  const scanned: string[] = [];
  let there: () => Promise<boolean> = async () => false;
  const can = { ...platform.can, openFolder: true };
  await atDesk({ can, pathExists: () => there(), scanFolder: async (d) => (scanned.push(d), result(d)) }, async () => {
    useSettings.getState().setSection("browser", { lastFolder: "/usb" });
    await openFolder("/usb", { restoring: true });
    eq([scanned, b().root, b().scanning, b().error], [[], "/usb", false, "The last folder isn't available: /usb"], "unplugged");
    there = async () => {
      throw new Error("denied");
    };
    await openFolder("/usb", { restoring: true });
    eq(scanned, [], "can't be checked: the same");
    eq(useSettings.getState().s.browser.lastFolder, "/usb", "still remembered for next time");
    there = async () => true;
    await openFolder("/usb", { restoring: true });
    eq([scanned, b().error], [["/usb"], null], "plugged in: opens, and the message goes");
    there = async () => false;
    await openFolder("/other");
    eq(scanned, ["/usb", "/other"], "a folder the student picks is always tried, so the real error shows");
    can.openFolder = false;
    await openFolder("/Slide Library", { restoring: true });
    eq(scanned.at(-1), "/Slide Library", "the web version's library isn't a folder on disk: no check");
  });
});

test("browser: a scan shows its progress, and a late one never replaces a newer folder", async () => {
  type P = { root: string; folders: number; found: number };
  const listeners = new Set<(p: P) => void>();
  const events: string[] = [];
  const tell = (p: P) => listeners.forEach((f) => f(p));
  let there = true;
  const done = new Map<string, { ok: (r: ScanResult) => void; fail: (e: unknown) => void }>();
  const settle = () => new Promise((r) => setTimeout(r, 0));
  await atDesk(
    {
      can: { ...platform.can, openFolder: true },
      pathExists: async () => there,
      listen: (async (name: string, cb: (p: P) => void) => (events.push(name), listeners.add(cb), () => void listeners.delete(cb))) as unknown as typeof platform.listen,
      scanFolder: (dir) => new Promise((ok, fail) => done.set(dir, { ok, fail })),
    },
    async () => {
      const a = openFolder("/a");
      await settle();
      eq([b().scanning, b().progress, b().scan], [true, { root: "/a", folders: 0, found: 0 }, null], "scanning");
      tell({ root: "/a", folders: 3, found: 20 });
      eq(b().progress?.found, 20, "progress");
      tell({ root: "/elsewhere", folders: 9, found: 99 });
      eq(b().progress?.found, 20, "of this folder only");
      const c = openFolder("/c");
      await settle();
      done.get("/a")!.ok(result("/a", E("", "old.ndpi")));
      await a;
      eq([b().root, b().scan, b().scanning], ["/c", null, true], "the first folder's result comes too late");
      tell({ root: "/a", folders: 4, found: 30 });
      eq(b().progress?.found, 0, "and so does its progress");
      done.get("/c")!.ok(result("/c", E("X", "2.ndpi"), E("", "1.ndpi")));
      await c;
      eq([b().scan?.entries.map((x) => x.name), b().scanning, b().progress], [["1.ndpi", "2.ndpi"], false, null], "the second one shows");

      const again = rescan();
      await settle();
      const slow = done.get("/c")!;
      eq([b().scan?.entries.length, b().scanning], [2, true], "a rescan keeps the list on screen");
      const newer = rescan();
      await settle();
      const last = done.get("/c")!;
      last.ok(result("/c", E("", "3.ndpi")));
      await newer;
      eq(b().scan?.entries.map((x) => x.name), ["3.ndpi"], "the newest scan counts");
      slow.ok(result("/c", E("", "2.ndpi")));
      await again;
      eq(b().scan?.entries.map((x) => x.name), ["3.ndpi"], "also when an older one of the same folder ends after it");
      const d = openFolder("/d");
      await settle();
      const e = openFolder("/e");
      await settle();
      done.get("/d")!.fail("no such folder");
      await d;
      eq([b().error, b().scanning], [null, true], "nor does a late error show up in another folder");
      done.get("/e")!.fail("no such folder");
      await e;
      eq([b().error, b().scanning, b().progress], ["no such folder", false, null], "its own does");
      ok(events.every((x) => x === "scan-progress"), "the event scan.rs sends");
      const f = openFolder("/f");
      await settle();
      there = false;
      await openFolder("/usb", { restoring: true });
      done.get("/f")!.ok(result("/f", E("", "f.ndpi")));
      await f;
      eq([b().root, b().scan], ["/usb", null], "nor under the name of a folder that isn't there");
      eq(listeners.size, 0, "every finished scan stopped listening");
    },
  );
});

test("browser: no progress events (or none allowed): the scan still works", async () => {
  await atDesk({ listen: () => Promise.reject(new Error("not allowed")), scanFolder: async (d) => result(d, E("", "1.ndpi")) }, async () => {
    await openFolder("/a");
    eq([b().scan?.entries.length, b().scanning, b().error], [1, false, null], "listed");
  });
});

test("browser: closed folders are remembered for the last 20 folders opened", async () => {
  await atDesk({ scanFolder: async (d) => result(d, E("B", "z.ndpi"), E("A/In", "y.ndpi")) }, async () => {
    for (let i = 1; i <= 20; i++) {
      await openFolder(`/${i}`);
      setCollapsed(["B", "A", "B"]);
    }
    eq([b().collapsedDirs, Object.keys(remembered()).length, remembered()["/1"]], [["A", "B"], 20, ["A", "B"]], "sorted, no doubles, 20 kept");
    await openFolder("/1"); // seen again: now the newest
    toggleDir("B", true);
    await openFolder("/21");
    toggleDir("A");
    eq([Object.keys(remembered()).length, "/2" in remembered(), remembered()["/1"], remembered()["/21"]], [20, false, ["A"], ["A"]], "the 21st pushes out the one not used for longest");
    toggleDir("A");
    ok(!("/21" in remembered()) && !b().collapsedDirs.length, "all open again: nothing to remember");
    toggleDir("A", false);
    toggleDir("A", false);
    eq(b().collapsedDirs, ["A"], "closing a closed folder changes nothing");
    revealDir("B");
    eq(b().collapsedDirs, ["A"], "showing another folder leaves it closed");
    revealDir("A/In");
    eq(b().collapsedDirs, [], "showing something inside opens it");
  });
});

test("browser: picking a slide opens it, shows its folder, and can hide the list", async () => {
  await atDesk({}, async (opened) => {
    const slide = E("Week 2/sub", "c.png");
    const { setBrowser, setSlide } = useStore.getState();
    setBrowser({ root: "/root", scan: result("/root", slide), collapsedDirs: ["Week 2"] });
    openEntry(slide, { picked: true });
    eq([opened, b().collapsedDirs, useStore.getState().ui.sidebarOpen], [[slide.path], [], true], "opened; the list stays by default");
    openEntry(slide);
    eq(opened.length, 1, "already open: not loaded again");
    setSlide({ error: "damaged" });
    openEntry(slide);
    eq(opened.length, 2, "unless it failed: try again");
    useSettings.getState().setSection("browser", { hideOnPick: true });
    openEntry(slide);
    ok(useStore.getState().ui.sidebarOpen, "reopened at launch: the list stays");
    openEntry(slide, { picked: true });
    ok(!useStore.getState().ui.sidebarOpen, "picked, with 'hide after picking' on: hidden");
  });
});

test("browser: stepping at the ends says where you are", async () => {
  await atDesk({}, async (opened) => {
    stepSlide(1);
    eq([opened, useStore.getState().ui.toast], [[], null], "no folder open: silence");
    useStore.getState().setBrowser({ scan: result("/root", E("", "1.ndpi"), E("", "2.ndpi")) });
    useStore.getState().setSlide({ path: "/root/1.ndpi" });
    stepSlide(-1);
    eq([opened, useStore.getState().ui.toast], [[], { text: "That was the first slide in the folder.", kind: "info" }], "at the first");
    stepSlide(1);
    stepSlide(1);
    eq([opened, useStore.getState().ui.toast?.text], [["/root/2.ndpi"], "That was the last slide in the folder."], "at the last");
  });
});

test("browser: a save updates only its own slide's badge", async () => {
  await atDesk({}, async () => {
    noteAnnotationsSaved("/root/1.ndpi", "/root/1.ndpi.ndpa", 1); // no folder open: nothing to update, no crash
    useStore.getState().setBrowser({ scan: { ...result("/root", E("", "1.ndpi"), E("", "2.ndpi")), errors: ["x"] } });
    const before = b().scan!.entries;
    noteAnnotationsSaved("/root/1.ndpi", "/root/1.ndpi.ndpa", 1);
    noteAnnotationsSaved("/root/1.ndpi", null, 2);
    eq([before === b().scan!.entries, before[0].annotationPath], [false, null], "a new list, so the sidebar draws it again");
    const [one, two] = b().scan!.entries;
    eq([one.annotationPath, one.annotationCount, one.size], ["/root/1.ndpi.ndpa", 2, 1000], "the count changes; where the file is stays known");
    eq([two.annotationPath, two.annotationCount ?? null, b().scan!.errors], [null, null, ["x"]], "the rest is untouched");
    noteAnnotationsSaved("/root/1.ndpi", "/appdata/1.ndpa", 2);
    eq(b().scan!.entries[0].annotationPath, "/appdata/1.ndpa", "saved somewhere else: noted");
  });
});

test("thumbs: queue limits, shares and cancels", async () => {
  const q = new TaskQueue<string>(2);
  const started: string[] = [];
  const gates = new Map<string, () => void>();
  const job = (k: string) => () =>
    new Promise<string>((res) => {
      started.push(k);
      gates.set(k, () => res(`img:${k}`));
    });
  const a = q.push("a", job("a"));
  const a2 = q.push("a", job("a"));
  const b = q.push("b", job("b"));
  const c = q.push("c", job("c"));
  const d = q.push("d", job("d"));
  await Promise.resolve();
  await Promise.resolve();
  eq(started, ["a", "b"], "two at a time, duplicates share a job");
  let cancelled = false;
  c.promise.catch(() => (cancelled = true));
  c.cancel();
  gates.get("a")!();
  eq(await a.promise, "img:a", "result");
  eq(await a2.promise, "img:a", "shared result");
  await new Promise((r) => setTimeout(r, 0));
  ok(cancelled, "a waiting job can be cancelled");
  eq(started, ["a", "b", "d"], "the cancelled job never runs");
  gates.get("b")!();
  gates.get("d")!();
  eq([await b.promise, await d.promise], ["img:b", "img:d"], "the rest finish");
  ok(q.inFlight === 0 && q.pending === 0, "queue drained");
  ok(thumbKey(E("", "x.ndpi")) !== thumbKey(E("", "x.ndpi", { modifiedMs: 2 })), "a changed file gets a new thumbnail key");
});
