/**
 * The web platform (issue #4): the same app in a browser, against a static tile tree (webtiles.ts) at
 * `VITE_TILE_ROOT` (default "/tiles"; hosted on Cloudflare Pages + R2 behind Access, so no auth here).
 *
 *  - the slide library (catalog.json) is the only "folder": `library`, `scanFolder`, `listFiles`,
 *    `pathExists`, `slideThumbnail` work from it, with virtual paths `/Slide Library/<name>`;
 *  - slides: info.json → SlideInfo; tiles, associated images and thumbnails are static files; regions and
 *    overviews (filters, stain estimation, snapshots, the navigator) are composited from tiles here;
 *  - files: annotations autosave to IndexedDB (webstore.ts), keyed by slide slug, through the same
 *    `annotationPaths` / `readText` / `writeText` the desktop uses; export downloads, import uploads;
 *    `storedAnnotations` lists them all (Download All Annotations, one .zip), and they are removed after
 *    RETENTION_DAYS without a visit (`lastVisit` / `recordVisit`, kept in the same store; lib/retention.ts);
 *  - no folders, file pickers, separate windows or updates (`can`); events stay inside the page.
 *
 * Must not import any desktop host package (vite.config.ts fails the web build if it does).
 */
import type { AnnotationPaths, ScanResult, SlideInfo } from "../types";
import { downloadBytes } from "../download";
import type { ImgFormat, Platform, RegionRect, StoredAnnotation } from "./types";
import { indexedDbStore, type KeyValueStore, type StoredValue } from "./webstore";
import {
  LIBRARY,
  defaultImaging,
  fit,
  planRegion,
  scanEntry,
  slidePaths,
  toSlideInfo,
  type Catalog,
  type CatalogSlide,
  type Imaging,
  type WebSlideInfo,
} from "./webtiles";

export interface WebPlatformOptions {
  /** URL of the tile tree, without a trailing slash ("/tiles", "https://tiles.example.edu") */
  root: string;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** where annotation files live (default: IndexedDB) */
  store?: KeyValueStore;
  /** how regions are composited (default: OffscreenCanvas when there is one) */
  imaging?: Imaging;
  /** how files are handed to the user (default: a browser download) */
  download?: (name: string, data: Uint8Array, type: string) => void;
}

/** VITE_TILE_ROOT, without a trailing slash */
export const tileRoot = (): string => {
  // `?.`: the logic tests load this module outside Vite, where import.meta.env is undefined
  return (import.meta.env?.VITE_TILE_ROOT || "/tiles").replace(/\/+$/, "");
};

const ANN = ".ndpa";
const BAK = ".bak";
const enc = new TextEncoder();
const dec = new TextDecoder();
const asText = (v: StoredValue) => (typeof v === "string" ? v : dec.decode(v));
const asBytes = (v: StoredValue) => (typeof v === "string" ? enc.encode(v) : new Uint8Array(v));
const basename = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const parent = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));

/** where the time of the last visit is kept, beside the annotation files (lib/retention.ts) */
export const LAST_VISIT_KEY = "meta:lastVisit";

/**
 * Which stored keys are annotation files (pure): `current` the slides' `.ndpa` files (what "Download All
 * Annotations" zips), `all` those plus their `.bak` copies (what expiry removes). Other keys (the last
 * visit) are neither.
 */
export function annotationKeys(keys: string[]): { current: string[]; all: string[] } {
  const all = keys.filter((k) => k.startsWith("ndpa:") || (k.startsWith("file:") && /\.ndpa(\.bak)?$/i.test(k))).sort();
  return { current: all.filter((k) => !k.endsWith(BAK)), all };
}

interface Library {
  catalog: Catalog;
  /** virtual path → slide */
  byPath: Map<string, CatalogSlide>;
  /** slug → virtual path */
  pathOf: Map<string, string>;
}

interface Open {
  slug: string;
  info: SlideInfo;
  web: WebSlideInfo;
}

export function createWebPlatform(o: WebPlatformOptions): Platform {
  const root = o.root.replace(/\/+$/, "");
  const get = (url: string, init?: RequestInit) => (o.fetch ?? ((u: string, i?: RequestInit) => fetch(u, i)))(url, init);
  let storeInst: KeyValueStore | null = o.store ?? null;
  const store = () => (storeInst ??= indexedDbStore());
  let imagingInst: Imaging | null = o.imaging ?? null;
  const imaging = () => (imagingInst ??= defaultImaging());
  const download = o.download ?? downloadBytes;

  const fetchOk = async (url: string, what: string, init?: RequestInit) => {
    let r: Response;
    try {
      r = await get(url, init);
    } catch (e) {
      throw new Error(`Couldn't load ${what}: ${e instanceof Error ? e.message : e}`);
    }
    if (!r.ok) throw new Error(`Couldn't load ${what} (HTTP ${r.status})`);
    return r;
  };
  const bytesOf = async (url: string, what: string) => new Uint8Array(await (await fetchOk(url, what)).arrayBuffer());

  // ---- the catalog
  let lib: Promise<Library> | null = null;
  const loadLibrary = (refresh = false): Promise<Library> => {
    if (lib && !refresh) return lib;
    const p = (async () => {
      const catalog = (await (await fetchOk(`${root}/catalog.json`, "the slide library", refresh ? { cache: "no-cache" } : undefined)).json()) as Catalog;
      const byPath = slidePaths(catalog.slides ?? []);
      const pathOf = new Map([...byPath].map(([p, s]) => [s.slug, p]));
      return { catalog, byPath, pathOf };
    })();
    lib = p;
    p.catch(() => {
      if (lib === p) lib = null; // try again next time
    });
    return p;
  };
  const slideAt = async (path: string) => {
    const s = (await loadLibrary()).byPath.get(path);
    if (!s) throw new Error(`${path} is not in the slide library`);
    return s;
  };
  const slideUrl = (slug: string) => `${root}/slides/${encodeURIComponent(slug)}`;

  // ---- files: a slide's `<path>.ndpa` (and `.ndpa.bak`) is stored under its slug; anything else by path
  const keyOf = async (path: string): Promise<string> => {
    const l = await loadLibrary();
    for (const suffix of [ANN + BAK, ANN]) {
      if (!path.endsWith(suffix)) continue;
      const s = l.byPath.get(path.slice(0, -suffix.length));
      if (s) return `ndpa:${s.slug}${suffix === ANN ? "" : BAK}`;
    }
    return `file:${path}`;
  };
  const pathOfKey = (l: Library | null, key: string): string | null => {
    if (key.startsWith("file:")) return key.slice(5);
    if (!key.startsWith("ndpa:")) return null;
    const bak = key.endsWith(BAK);
    const p = l?.pathOf.get(key.slice(5, bak ? -BAK.length : undefined));
    return p ? `${p}${ANN}${bak ? BAK : ""}` : null;
  };
  const readStored = async (path: string) => {
    const v = await store().get(await keyOf(path));
    if (v === undefined) throw new Error(`No such file: ${path}`);
    return v;
  };

  // ---- open slides
  const open = new Map<number, Open>();
  const idOfSlug = new Map<string, number>();
  let nextId = 0;
  const opened = (id: number) => {
    const s = open.get(id);
    if (!s) throw new Error("unknown slide");
    return s;
  };

  // ---- events: only inside this page
  const listeners = new Map<string, Set<(payload: unknown) => void>>();

  const region = async (id: number, r: RegionRect, format: ImgFormat) => {
    const s = opened(id);
    const plan = planRegion(s.info, r);
    return imaging().compose(plan, (x, y) => bytesOf(`${slideUrl(s.slug)}/${plan.level}/${x}_${y}.jpg`, "a tile"), format);
  };

  const platform: Platform = {
    target: "web",
    can: {
      openFolder: false,
      openFile: false,
      saveToDisk: false,
      revealFile: false,
      nativeMenu: false,
      preferencesWindow: false,
      helpWindow: false,
      updater: false,
      importNdpa: true,
      downloadAllAnnotations: true,
      annotationExpiry: true,
    },
    library: LIBRARY,

    // ---- slides
    async openSlide(path: string) {
      const s = await slideAt(path);
      const web = (await (await fetchOk(`${slideUrl(s.slug)}/info.json`, `${s.name}`)).json()) as WebSlideInfo;
      const id = idOfSlug.get(s.slug) ?? ++nextId;
      const info = toSlideInfo(id, path, web);
      open.set(id, { slug: s.slug, info, web });
      idOfSlug.set(s.slug, id);
      return info;
    },
    async closeSlide(id) {
      const s = open.get(id);
      if (!s) return false;
      open.delete(id);
      idOfSlug.delete(s.slug);
      return true;
    },
    slideInfo: async (id) => open.get(id)?.info ?? null,
    slideZPlanes: async (id) => opened(id).info.zPlanes,
    supportedExtensions: async () => [],
    async slideAssociated(id, name, maxPx, format = "jpeg") {
      const s = opened(id);
      const f = s.web.associatedFiles?.find((a) => a.name === name);
      if (!f) throw new Error(`no associated image named "${name}"`);
      const bytes = await bytesOf(`${slideUrl(s.slug)}/${f.file}`, `the ${name} image`);
      return imaging().convert(bytes, maxPx, format);
    },
    slideRegion: (id, r, format = "jpeg") => region(id, r, format),
    async slideOverview(id, maxPx, z = 0, format = "rgba") {
      const { width, height } = opened(id).info;
      const f = fit(width, height, maxPx);
      return region(id, { x: 0, y: 0, width, height, outWidth: f.width, outHeight: f.height, z }, format);
    },
    tileUrl: (id, level, x, y) => `${slideUrl(open.get(id)?.slug ?? `unknown-${id}`)}/${level}/${x}_${y}.jpg`,

    // ---- the library as the folder browser
    async scanFolder(dir) {
      if (dir !== LIBRARY) throw new Error(`Only the slide library is available here, not ${dir}`);
      const l = await loadLibrary(true);
      const stored = new Set(await store().keys());
      const entries = await Promise.all(
        [...l.byPath].map(async ([path, s]) => {
          const key = `ndpa:${s.slug}`;
          const v = stored.has(key) ? await store().get(key) : undefined;
          return scanEntry(path, s, v === undefined ? null : { path: path + ANN, text: asText(v) });
        }),
      );
      const progress = { root: dir, folders: 1, found: entries.length };
      for (const cb of listeners.get("scan-progress") ?? []) cb(progress);
      return { root: dir, entries, errors: [] } satisfies ScanResult;
    },
    async slideThumbnail(path) {
      const s = await slideAt(path);
      return bytesOf(`${slideUrl(s.slug)}/thumb.jpg`, `the thumbnail of ${s.name}`);
    },

    // ---- files (IndexedDB)
    async annotationPaths(slidePath): Promise<AnnotationPaths> {
      await slideAt(slidePath);
      const primary = slidePath + ANN;
      const primaryExists = (await store().get(await keyOf(primary))) !== undefined;
      return { primary, primaryExists, primaryWritable: true, fallback: primary, fallbackExists: false };
    },
    // the browser keeps one copy per slide, so there is never a second one to set aside
    setAsideAnnotations: async () => {},
    async listFiles(dir, suffixes = []) {
      const l = await loadLibrary();
      const d = dir.replace(/\/+$/, "");
      const all = [...l.byPath.keys(), ...(await store().keys()).map((k) => pathOfKey(l, k)).filter((p): p is string => !!p)];
      const want = suffixes.map((x) => x.toLowerCase());
      return [...new Set(all)].filter((p) => parent(p) === d && (!want.length || want.some((x) => p.toLowerCase().endsWith(x)))).sort();
    },
    async readText(path, maxBytes) {
      const v = await readStored(path);
      if (maxBytes !== undefined && asBytes(v).length > maxBytes) throw new Error(`${basename(path)} is larger than ${maxBytes} bytes`);
      return asText(v);
    },
    readBytes: async (path) => asBytes(await readStored(path)),
    async writeText(path, contents, keepBackup = false) {
      const key = await keyOf(path);
      if (keepBackup) {
        const prev = await store().get(key);
        if (prev !== undefined) await store().set(await keyOf(path + BAK), prev);
      }
      await store().set(key, contents);
    },
    writeBytes: async (path, data) => store().set(await keyOf(path), new Uint8Array(data)),
    savePng: async (path, data) => download(basename(path), data, "image/png"),
    async pathExists(path) {
      const l = await loadLibrary().catch(() => null);
      if (path === LIBRARY || l?.byPath.has(path)) return true;
      return !!l && (await store().get(await keyOf(path))) !== undefined;
    },

    // ---- annotations kept in this browser (Download All Annotations, expiry)
    async storedAnnotations() {
      const l = await loadLibrary().catch(() => null); // offline: the files still download, named by slug
      const out: StoredAnnotation[] = [];
      for (const key of annotationKeys(await store().keys()).current) {
        const v = await store().get(key);
        if (v === undefined) continue;
        const path = pathOfKey(l, key);
        out.push({ name: path ? basename(path) : `${key.slice(5)}${ANN}`, path, text: asText(v) });
      }
      return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    },
    async removeStoredAnnotations() {
      const { current, all } = annotationKeys(await store().keys());
      for (const key of all) await store().delete(key);
      return current.length;
    },
    async lastVisit() {
      const v = await store().get(LAST_VISIT_KEY);
      const t = v === undefined ? NaN : Number(asText(v));
      return Number.isFinite(t) ? t : null;
    },
    recordVisit: (at) => store().set(LAST_VISIT_KEY, String(Math.round(at))),
    annotationsLast: () => store().lasts(),

    // ---- dialogs and the shell
    pickFolder: async () => null,
    pickFile: () => Promise.reject(new Error("There is no file picker in the web version")),
    pickSavePath: async () => null,
    openExternal: async (url) => void window.open(url, "_blank", "noopener"),
    revealFile: async () => {},

    // ---- windows: Preferences and Help use the in-page modal and panel
    openPreferencesWindow: () => Promise.reject(new Error("no Preferences window in the web version")),
    openHelpWindow: () => Promise.reject(new Error("no Help window in the web version")),
    async setFullscreen(on) {
      const d = document as Document & { fullscreenElement?: Element | null };
      if (on && !d.fullscreenElement) await d.documentElement.requestFullscreen();
      else if (!on && d.fullscreenElement) await d.exitFullscreen();
    },
    closeWindow: async () => window.close(),

    // ---- events
    async listen<T>(event: string, cb: (payload: T) => void) {
      const set = listeners.get(event) ?? new Set();
      listeners.set(event, set);
      const f = cb as (p: unknown) => void;
      set.add(f);
      return () => void set.delete(f);
    },
    async emit(event, payload) {
      for (const cb of [...(listeners.get(event) ?? [])]) cb(payload);
    },

    // ---- the app itself
    appVersion: () => Promise.reject(new Error("the web build reports package.json's version")),
    checkForUpdate: async () => null,
    relaunch: async () => location.reload(),
  };
  return platform;
}

export const platform: Platform = createWebPlatform({ root: tileRoot() });
