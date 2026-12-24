// Where the web version keeps annotations (lib/platform/webstore.ts, web.ts): the browser's IndexedDB,
// replaced here by a small one that follows its rules (a request can succeed and its transaction still fail).
import { eq, ok, test } from "./harness";
import { indexedDbStore, memoryStore } from "../src/lib/platform/webstore";
import { annotationKeys, createWebPlatform, LAST_VISIT_KEY } from "../src/lib/platform/web";
import { LIBRARY } from "../src/lib/platform/webtiles";

type Fn = (() => void) | null;
/** an IndexedDB with one database; `fail`: what goes wrong next */
function fakeIndexedDb() {
  const data = new Map<string, unknown>();
  const s = { data, opened: 0, stores: [] as string[], fail: null as null | "request" | "commit" | "open" | "blocked" };
  const later = (f: () => void) => void setTimeout(f, 0);
  const db = {
    createObjectStore: (n: string) => void s.stores.push(n),
    transaction(store: string, mode: string) {
      if (!s.stores.includes(store)) throw new Error("NotFoundError");
      const t = { oncomplete: null as Fn, onabort: null as Fn, error: null as Error | null, objectStore: () => os };
      const pending = new Map(data);
      const request = (write: boolean, f: () => unknown) => {
        if (write && mode !== "readwrite") throw new Error("ReadOnlyError");
        const r = { result: undefined as unknown, error: null as Error | null, onsuccess: null as Fn, onerror: null as Fn };
        later(() => {
          const abort = (e: Error) => ((t.error = e), t.onabort?.());
          if (s.fail === "request") {
            r.error = new Error("read failed");
            r.onerror?.();
            return abort(r.error);
          }
          r.result = f();
          r.onsuccess?.();
          later(() => {
            if (write && s.fail === "commit") return abort(new Error("QuotaExceededError"));
            data.clear();
            pending.forEach((v, k) => data.set(k, v));
            t.oncomplete?.();
          });
        });
        return r;
      };
      const os = {
        get: (k: string) => request(false, () => pending.get(k)),
        getAllKeys: () => request(false, () => [...pending.keys()]),
        put: (v: unknown, k: string) => request(true, () => (pending.set(k, v), k)),
        delete: (k: string) => request(true, () => void pending.delete(k)),
      };
      return t;
    },
  };
  const indexedDB = {
    open() {
      s.opened++;
      const r = { result: db, error: new Error("refused"), onupgradeneeded: null as Fn, onsuccess: null as Fn, onerror: null as Fn, onblocked: null as Fn };
      later(() => {
        if (s.fail === "open") return r.onerror?.();
        if (s.fail === "blocked") return r.onblocked?.();
        if (!s.stores.length) r.onupgradeneeded?.();
        r.onsuccess?.();
      });
      return r;
    },
  };
  return { ...s, state: s, indexedDB };
}
async function withIdb(indexedDB: unknown, fn: () => Promise<void>) {
  const g = globalThis as { indexedDB?: unknown };
  const had = Object.getOwnPropertyDescriptor(globalThis, "indexedDB"), warn = console.warn;
  const nav = Object.getOwnPropertyDescriptor(navigator, "storage");
  g.indexedDB = indexedDB;
  console.warn = () => {};
  try {
    await fn();
  } finally {
    console.warn = warn;
    if (had) Object.defineProperty(globalThis, "indexedDB", had);
    else delete g.indexedDB;
    if (nav) Object.defineProperty(navigator, "storage", nav);
    else delete (navigator as { storage?: unknown }).storage;
  }
}
const failure = (p: Promise<unknown>) => p.then(() => "", (e) => String(e));

test("browser storage: annotations are kept in IndexedDB and are there after a reload", async () => {
  const f = fakeIndexedDb();
  await withIdb(f.indexedDB, async () => {
    let asked = 0;
    Object.defineProperty(navigator, "storage", { configurable: true, value: { persist: async () => void asked++ } });
    const a = indexedDbStore();
    eq(await a.get("ndpa:x"), undefined, "nothing yet");
    eq(asked, 0, "looking doesn't ask the browser for anything");
    await a.set("ndpa:x", "<annotations/>");
    await a.set("ndpa:y", new Uint8Array([1, 2]));
    eq(asked, 1, "the first save asks the browser, once, not to clear it when space is short");
    eq(f.state.opened, 1, "the database is opened once");
    const b = indexedDbStore(); // a new page
    eq([await b.keys(), await b.get("ndpa:x")], [["ndpa:x", "ndpa:y"], "<annotations/>"], "a new page finds both");
    await b.delete("ndpa:x");
    eq([await b.keys(), await b.get("ndpa:x")], [["ndpa:y"], undefined], "deleted");
  });
});

test("browser storage: a save the browser didn't keep is a failed save", async () => {
  const f = fakeIndexedDb();
  await withIdb(f.indexedDB, async () => {
    const s = indexedDbStore();
    await s.set("ndpa:x", "old");
    f.state.fail = "commit";
    ok(/QuotaExceeded/.test(await failure(s.set("ndpa:x", "new"))), "no space left when it is written: the save fails");
    ok(/QuotaExceeded/.test(await failure(s.delete("ndpa:x"))), "a removal too");
    f.state.fail = "request";
    ok(/read failed/.test(await failure(s.set("ndpa:x", "new"))), "refused straight away");
    ok(/read failed/.test(await failure(s.get("ndpa:x"))), "a read that fails says so (it isn't an empty slide)");
    ok(/read failed/.test(await failure(s.keys())), "the list too");
    f.state.fail = null;
    eq(await s.get("ndpa:x"), "old", "the earlier version is still there");
  });
});

test("browser storage: without IndexedDB the app works until the page closes", async () => {
  const throws = { open: () => { throw new Error("SecurityError"); } };
  const refused = fakeIndexedDb(), blocked = fakeIndexedDb();
  refused.state.fail = "open";
  blocked.state.fail = "blocked";
  for (const [name, idb] of [["missing", undefined], ["forbidden", throws], ["refused", refused.indexedDB], ["blocked", blocked.indexedDB]] as const)
    await withIdb(idb, async () => {
      const s = indexedDbStore();
      await s.set("a", "1");
      await s.set("b", "2");
      await s.delete("a");
      eq([await s.keys(), await s.get("a"), await s.get("b")], [["b"], undefined, "2"], `${name}: kept in memory`);
      eq(await s.lasts(), false, `${name}: and says that it won't last`);
    });
});

test("browser storage: a browser without persistent storage can still save", async () => {
  const f = fakeIndexedDb();
  await withIdb(f.indexedDB, async () => eq(await indexedDbStore().lasts(), true, "what IndexedDB keeps lasts"));
  await withIdb(f.indexedDB, async () => {
    Object.defineProperty(navigator, "storage", { configurable: true, value: undefined });
    await indexedDbStore().set("a", "1");
    eq(f.state.data.get("a"), "1", "no navigator.storage");
    Object.defineProperty(navigator, "storage", { configurable: true, value: { persist: () => Promise.reject(new Error("no")) } });
    await indexedDbStore().set("a", "2");
    eq(f.state.data.get("a"), "2", "refused");
  });
});

// ---------------------------------------------------------------- the library

const slide = (slug: string, name: string, dir?: string) => ({ slug, name, width: 10, height: 10, mppX: 1, mppY: 1, calibrated: true, vendor: null, tiles: 1, bytes: 5, dir });
function world(slides = [slide("a b", "A.ndpi"), slide("sub", "S.svs", "Week 1")]) {
  const net = { status: 200, down: false, asked: [] as [string, RequestInit | undefined][] };
  const store = memoryStore();
  const web = createWebPlatform({
    root: "/t//",
    store,
    fetch: async (url, init) => {
      net.asked.push([url, init]);
      if (net.down) throw new Error("offline");
      if (net.status !== 200) return new Response("", { status: net.status });
      return new Response(url.endsWith("catalog.json") ? JSON.stringify({ tileSize: 512, bytes: 1, slides }) : JSON.stringify({ width: 10, height: 10, tileSize: 512, maxLevel: 4, mppX: 1, mppY: 1 }));
    },
  });
  return { web, store, net };
}

test("web files: which stored entries are annotations", () => {
  eq(
    annotationKeys(["ndpa:b", LAST_VISIT_KEY, "ndpa:a.bak", "file:/x/n.NDPA", "file:/x/n.ndpa.bak", "file:/x/shot.png", "file:/x/ndpa:odd", "x-ndpa:c"]),
    { current: ["file:/x/n.NDPA", "ndpa:b"], all: ["file:/x/n.NDPA", "file:/x/n.ndpa.bak", "ndpa:a.bak", "ndpa:b"] },
    "the slides' files and other .ndpa files; the visit time and pictures are not, so removing annotations leaves them",
  );
});

test("web files: a folder of the library lists its own slides and annotation files", async () => {
  const { web, store } = world();
  await web.writeText(`${LIBRARY}/A.ndpi.ndpa`, "<a/>");
  await web.writeText(`${LIBRARY}/A.ndpi.ndpa`, "<b/>", true);
  await web.writeText(`${LIBRARY}/Week 1/S.svs.ndpa`, "<c/>");
  await web.writeText(`${LIBRARY}/notes.txt`, "hello");
  await store.set("ndpa:gone", "x");
  await store.set(LAST_VISIT_KEY, "1");
  eq((await store.keys()).sort(), ["file:/Slide Library/notes.txt", LAST_VISIT_KEY, "ndpa:a b", "ndpa:a b.bak", "ndpa:gone", "ndpa:sub"].sort(), "a slide's files are kept under its slug, others under their path");
  eq(await web.listFiles(`${LIBRARY}/`), ["A.ndpi", "A.ndpi.ndpa", "A.ndpi.ndpa.bak", "notes.txt"].map((x) => `${LIBRARY}/${x}`), "everything in the top folder");
  eq(await web.listFiles(`${LIBRARY}/Week 1`, [".NDPA", ".txt"]), [`${LIBRARY}/Week 1/S.svs.ndpa`], "one kind in a subfolder");
  eq(await web.readText(`${LIBRARY}/A.ndpi.ndpa.bak`), "<a/>", "the version before the last save");
  ok(await web.pathExists(`${LIBRARY}/notes.txt`), "a stored file exists");
});

test("web files: sizes are counted in bytes, and bytes come back as they were", async () => {
  const { web } = world();
  const p = `${LIBRARY}/n.ndpa`;
  await web.writeText(p, "éé"); // 4 bytes in UTF-8
  eq(await web.readText(p, 4), "éé", "exactly at the limit");
  ok(/n\.ndpa is larger than 3 bytes/.test(await failure(web.readText(p, 3))), "over it, with the file's name");
  const bytes = new Uint8Array([60, 97, 47, 62]);
  await web.writeBytes(p, bytes);
  bytes[0] = 0;
  eq([...(await web.readBytes(p))], [60, 97, 47, 62], "a stored copy doesn't change with the caller's");
  eq(await web.readText(p), "<a/>", "and reads as text");
});

test("web library: a failed download of the catalog says why and is tried again", async () => {
  const { web, net } = world();
  net.down = true;
  ok(/Couldn't load the slide library: offline/.test(await failure(web.scanFolder(LIBRARY))), "offline");
  eq(await web.pathExists(`${LIBRARY}/A.ndpi`), false, "offline: a slide can't be found, without an error");
  net.down = false;
  net.status = 503;
  ok(/Couldn't load the slide library \(HTTP 503\)/.test(await failure(web.openSlide(`${LIBRARY}/A.ndpi`))), "a server error");
  net.status = 200;
  const info = await web.openSlide(`${LIBRARY}/A.ndpi`);
  eq(info.path, `${LIBRARY}/A.ndpi`, "back online: it works without a reload");
  eq(net.asked.at(-1)![0], "/t/slides/a%20b/info.json", "names are escaped in addresses");
  const catalogs = () => net.asked.filter(([u]) => u === "/t/catalog.json");
  const n = catalogs().length;
  await web.openSlide(`${LIBRARY}/Week 1/S.svs`);
  eq(catalogs().length, n, "opening slides doesn't fetch the catalog again");
  await web.scanFolder(LIBRARY);
  eq([catalogs().length, catalogs().at(-1)![1]?.cache], [n + 1, "no-cache"], "Refresh does, past the browser's cache");
});

test("web library: offline, the annotations can still be downloaded", async () => {
  const { web, store, net } = world();
  await store.set("ndpa:sub", "<s/>");
  await store.set("ndpa:a b", "<a/>");
  net.down = true;
  eq((await web.storedAnnotations()).map((f) => [f.name, f.path, f.text]), [["a b.ndpa", null, "<a/>"], ["sub.ndpa", null, "<s/>"]], "named by their short names");
});

test("web slides: each open slide has its own id, and a closed one is gone", async () => {
  const { web } = world();
  const a = await web.openSlide(`${LIBRARY}/A.ndpi`), s = await web.openSlide(`${LIBRARY}/Week 1/S.svs`);
  ok(a.id !== s.id, "two slides, two ids");
  ok(web.tileUrl(a.id, 1, 0, 0) !== web.tileUrl(s.id, 1, 0, 0), "and their own tiles");
  ok(await web.closeSlide(a.id), "closed");
  eq(await web.closeSlide(a.id), false, "closing it again does nothing");
  ok(/unknown slide/.test(await failure(web.slideZPlanes(a.id))), "its planes are gone");
  const again = await web.openSlide(`${LIBRARY}/A.ndpi`);
  ok(again.id !== a.id && again.id !== s.id, "opened again: a new id, so nothing of the old one is reused");
});

test("web visits: an unreadable time counts as no visit", async () => {
  const { web, store } = world();
  await web.recordVisit(1234.6);
  eq([await web.lastVisit(), await store.get(LAST_VISIT_KEY)], [1235, "1235"], "kept to the millisecond");
  await store.set(LAST_VISIT_KEY, "soon");
  eq(await web.lastVisit(), null, "unreadable");
});

test("web page: full screen on and off, and links open in a new tab without a hold on this one", async () => {
  const g = globalThis as unknown as Record<string, unknown>, doc = g.document, { open } = window;
  const log: string[] = [];
  const d = { fullscreenElement: null as unknown, documentElement: { requestFullscreen: async () => void (log.push("on"), (d.fullscreenElement = {})) }, exitFullscreen: async () => void (log.push("off"), (d.fullscreenElement = null)) };
  g.document = d;
  window.open = ((...a: string[]) => (log.push(a.join(" ")), null)) as typeof window.open;
  try {
    const { web } = world();
    for (const on of [false, true, true, false, false]) await web.setFullscreen(on);
    eq(log.splice(0), ["on", "off"], "asked only when it changes something");
    await web.openExternal("https://x.org");
    eq(log, ["https://x.org _blank noopener"], "a link");
  } finally {
    window.open = open;
    if (doc) g.document = doc;
    else delete g.document;
  }
});
