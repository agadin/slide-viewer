/**
 * Where the web build keeps the files the desktop app writes to disk (annotation `.ndpa` text and its
 * `.bak`): a small key-value store in IndexedDB, so autosave and reload work unchanged. Falls back to
 * memory where IndexedDB is missing or refused (tests, some private windows): then nothing survives a reload.
 */
export type StoredValue = string | Uint8Array;

export interface KeyValueStore {
  get(key: string): Promise<StoredValue | undefined>;
  set(key: string, value: StoredValue): Promise<void>;
  delete(key: string): Promise<void>;
  keys(): Promise<string[]>;
  /** false: what is stored is gone when the page closes */
  lasts(): Promise<boolean>;
}

export function memoryStore(): KeyValueStore {
  const m = new Map<string, StoredValue>();
  return {
    get: async (k) => m.get(k),
    set: async (k, v) => void m.set(k, v),
    delete: async (k) => void m.delete(k),
    keys: async () => [...m.keys()],
    lasts: async () => false,
  };
}

const req = <T>(r: IDBRequest<T>) =>
  new Promise<T>((ok, fail) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });

/** IndexedDB database `name`, object store "files" (keys are strings) */
export function indexedDbStore(name = "slide-viewer"): KeyValueStore {
  let db: Promise<IDBDatabase | null> | null = null;
  const unavailable = (why: unknown) => {
    console.warn(`Browser storage (IndexedDB) is unavailable, so annotations are kept only until the page closes: ${why}`);
    return null;
  };
  const fallback = memoryStore();
  const open = () =>
    (db ??= new Promise<IDBDatabase | null>((ok) => {
      try {
        if (typeof indexedDB === "undefined") return ok(unavailable("missing"));
        const r = indexedDB.open(name, 1);
        r.onupgradeneeded = () => r.result.createObjectStore("files");
        r.onsuccess = () => ok(r.result);
        r.onerror = () => ok(unavailable(r.error));
        r.onblocked = () => ok(unavailable("blocked"));
      } catch (e) {
        ok(unavailable(e));
      }
    }));
  const tx = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | null> => {
    const d = await open();
    if (!d) return null;
    const t = d.transaction("files", mode);
    const r = f(t.objectStore("files"));
    if (mode === "readonly") return req(r);
    // written only once the transaction is complete: a full disk can still undo it after the request succeeded
    return new Promise<T>((ok, fail) => {
      t.oncomplete = () => ok(r.result);
      t.onabort = () => fail(t.error ?? r.error ?? new Error("the browser didn't save it"));
    });
  };
  let persisted = false;
  return {
    lasts: async () => (await open()) !== null,
    async get(k) {
      if (!(await open())) return fallback.get(k);
      return ((await tx("readonly", (s) => s.get(k))) ?? undefined) as StoredValue | undefined;
    },
    async set(k, v) {
      if (!(await open())) return fallback.set(k, v);
      if (!persisted) {
        persisted = true; // ask once that the browser keeps the annotations when it is short of space
        void navigator.storage?.persist?.().catch(() => {});
      }
      await tx("readwrite", (s) => s.put(v, k));
    },
    async delete(k) {
      if (!(await open())) return fallback.delete(k);
      await tx("readwrite", (s) => s.delete(k));
    },
    async keys() {
      if (!(await open())) return fallback.keys();
      return ((await tx("readonly", (s) => s.getAllKeys())) ?? []).map(String);
    },
  };
}
