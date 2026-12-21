// iPad test page: open an .ndpi or .svs from Files, decode it here with the desktop app's Rust readers
// compiled to WebAssembly (several workers in parallel), show it in OpenSeadragon, and write a report.
"use strict";

const $ = (id) => document.getElementById(id);
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
const simd = WebAssembly.validate(SIMD_PROBE);
const WORKERS = Math.max(1, Math.min(4, navigator.hardwareConcurrency || 2));
const CACHE_MB = 48; // decoded tiles kept per worker

const state = {
  initMs: [], file: null, info: null, openMs: [], pickToOpenMs: null, overviewMs: null,
  tileMs: [], tileErrors: [], errors: [], bench: null, workerStats: [], viewer: null,
};

// ---------------------------------------------------------------- worker pool
let nextId = 1;
const pool = Array.from({ length: WORKERS }, (_, i) => {
  const w = new Worker("worker.js");
  const pending = new Map();
  w.onmessage = ({ data }) => {
    state.workerStats[i] = data.stats;
    const p = pending.get(data.id);
    pending.delete(data.id);
    p && p(data);
  };
  w.onerror = (e) => { state.errors.push(`worker ${i}: ${e.message}`); render(); };
  return {
    busy: 0,
    send(msg, transfer = []) {
      const id = nextId++;
      this.busy++;
      return new Promise((resolve) => {
        pending.set(id, (d) => { this.busy--; resolve(d); });
        w.postMessage({ ...msg, id }, transfer);
      });
    },
  };
});
const leastBusy = () => pool.reduce((a, b) => (b.busy < a.busy ? b : a));

const requested = new Set(); // "level/x/y" ever asked for (the speed test skips cached tiles)
async function tile(level, x, y, worker = leastBusy()) {
  requested.add(`${level}/${x}/${y}`);
  const d = await worker.send({ type: "tile", level, x, y });
  if (d.error) {
    state.tileErrors.push(`${level}/${x}/${y}: ${d.error}`);
    throw new Error(d.error);
  }
  state.tileMs.push(d.ms);
  return d;
}

// ---------------------------------------------------------------- start
(async () => {
  const t = performance.now();
  const r = await Promise.all(pool.map((p) => p.send({ type: "init", simd })));
  const bad = r.find((d) => d.error);
  state.initMs = r.map((d) => d.ms);
  setStatus(bad ? `Couldn't load the decoders: ${bad.error}` : `Ready (${WORKERS} decoders, ${simd ? "SIMD" : "no SIMD"}, ${Math.round(performance.now() - t)} ms). Open a slide.`, !!bad);
  if (bad) state.errors.push(bad.error);
  render();
})();

$("file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const picked = performance.now();
  state.file = file;
  Object.assign(state, { info: null, openMs: [], overviewMs: null, tileMs: [], tileErrors: [], bench: null });
  requested.clear();
  $("bench").disabled = true;
  $("overview").style.display = "none";
  setStatus(`Opening ${file.name}…`);
  render();
  const ext = file.name.toLowerCase().split(".").pop();
  const kind = ext === "ndpi" ? 1 : ext === "svs" ? 2 : 0;
  const r = await Promise.all(pool.map((p) => p.send({ type: "open", file, kind, cacheMB: CACHE_MB })));
  state.pickToOpenMs = performance.now() - picked;
  const bad = r.find((d) => d.error);
  if (bad) {
    state.errors.push(`open ${file.name}: ${bad.error}`);
    setStatus(`Couldn't open ${file.name}: ${bad.error}`, true);
    render();
    return;
  }
  state.openMs = r.map((d) => d.ms);
  state.info = r[0].info;
  render();
  await showOverview();
  showViewer();
  $("bench").disabled = false;
  setStatus(`${file.name} open. Pan and pinch to zoom, then run the speed test.`);
  render();
});

// ---------------------------------------------------------------- overview + viewer
let overviewCanvas = null;

async function showOverview() {
  const { width: w, height: h } = state.info;
  const k = 1024 / Math.max(w, h);
  const ow = Math.max(1, Math.round(w * k)), oh = Math.max(1, Math.round(h * k));
  const d = await pool[0].send({ type: "region", x: 0, y: 0, w, h, ow, oh });
  if (d.error) {
    state.errors.push(`overview: ${d.error}`);
    return;
  }
  state.overviewMs = d.ms;
  overviewCanvas = toCanvas(d);
  $("overview").src = overviewCanvas.toDataURL();
  $("overview").style.display = "block";
}

function toCanvas(d) {
  const c = document.createElement("canvas");
  c.width = d.w;
  c.height = d.h;
  c.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(d.rgba), d.w, d.h), 0, 0);
  return c;
}

function showViewer() {
  const { width, height, maxLevel } = state.info;
  state.viewer?.destroy();
  $("empty").style.display = "none";
  const ts = new OpenSeadragon.TileSource({ width, height, tileSize: 256, tileOverlap: 0, minLevel: 0, maxLevel });
  ts.getTileUrl = (l, x, y) => `sv:${state.file.name}/${l}/${x}/${y}`;
  ts.downloadTileStart = (job) => {
    const [l, x, y] = job.src.split("/").slice(-3).map(Number);
    tile(l, x, y).then(
      (d) => { job.finish(toCanvas(d).getContext("2d"), null, "context2d"); render(); },
      (e) => job.fail(String(e), null),
    );
  };
  ts.downloadTileAbort = () => {};
  state.viewer = OpenSeadragon({
    element: $("viewer"),
    tileSources: ts,
    drawer: "canvas",
    showNavigationControl: false,
    maxZoomPixelRatio: 2,
    imageLoaderLimit: WORKERS * 2,
    gestureSettingsTouch: { pinchRotate: false, flickEnabled: true },
  });
}

// ---------------------------------------------------------------- speed test
$("bench").addEventListener("click", async () => {
  $("bench").disabled = true;
  const { width, height, maxLevel } = state.info;
  const across = Math.ceil(width / 256), down = Math.ceil(height / 256);
  // full-resolution tiles over tissue (dark in the overview), so it measures real decoding
  const tissue = [];
  if (overviewCanvas) {
    const { width: cw, height: ch } = overviewCanvas;
    const px = overviewCanvas.getContext("2d").getImageData(0, 0, cw, ch).data;
    for (let i = 0; i < 4000 && tissue.length < 400; i++) {
      const tx = Math.floor(Math.random() * across), ty = Math.floor(Math.random() * down);
      const cx = Math.min(cw - 1, Math.floor(((tx + 0.5) / across) * cw)), cy = Math.min(ch - 1, Math.floor(((ty + 0.5) / down) * ch));
      const o = (cy * cw + cx) * 4;
      if (0.299 * px[o] + 0.587 * px[o + 1] + 0.114 * px[o + 2] < 215) tissue.push([tx, ty]);
    }
  }
  // tiles not decoded before, so every one is read and decoded (not served from the cache)
  const pick = () => {
    for (let i = 0; i < 2000; i++) {
      const [x, y] = tissue.length ? tissue[Math.floor(Math.random() * tissue.length)] : [Math.floor(Math.random() * across), Math.floor(Math.random() * down)];
      if (!requested.has(`${maxLevel}/${x}/${y}`)) return [x, y];
    }
    return null;
  };
  setStatus("Speed test: one decoder…");
  const one = [];
  for (let i = 0; i < 16; i++) {
    const p = pick();
    if (!p) break;
    try { one.push((await tile(maxLevel, p[0], p[1], pool[0])).ms); } catch {}
  }
  setStatus(`Speed test: ${WORKERS} decoders together…`);
  const batch = [];
  for (let i = 0; i < 64; i++) {
    const p = pick();
    if (!p) break;
    requested.add(`${maxLevel}/${p[0]}/${p[1]}`);
    batch.push(p);
  }
  const n = batch.length, t = performance.now();
  await Promise.allSettled(batch.map(([x, y]) => tile(maxLevel, x, y)));
  const wall = performance.now() - t;
  state.bench = { singleMs: summary(one), parallel: n ? { tiles: n, wallMs: Math.round(wall), tilesPerSec: +(n / (wall / 1000)).toFixed(1) } : null, tissueTiles: tissue.length > 0 };
  setStatus("Speed test done. Copy the report and paste it back into the chat.");
  $("bench").disabled = false;
  render();
});

// ---------------------------------------------------------------- report
function summary(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  return { n: s.length, mean: +(s.reduce((x, y) => x + y, 0) / s.length).toFixed(1), p50: +q(0.5).toFixed(1), p95: +q(0.95).toFixed(1), max: +s[s.length - 1].toFixed(1) };
}

function report() {
  const ws = state.workerStats.filter(Boolean);
  const reads = ws.reduce((a, s) => a + s.reads, 0), bytes = ws.reduce((a, s) => a + s.bytes, 0), readMs = ws.reduce((a, s) => a + s.readMs, 0);
  return {
    when: new Date().toISOString(),
    device: { userAgent: navigator.userAgent, platform: navigator.platform, touchPoints: navigator.maxTouchPoints, cores: navigator.hardwareConcurrency, screen: `${screen.width}x${screen.height}@${devicePixelRatio}`, secureContext: isSecureContext },
    decoders: { workers: WORKERS, simd, initMs: state.initMs.map(Math.round), cacheMBEach: CACHE_MB, wasmMemoryMB: ws.map((s) => Math.round(s.memMB)) },
    file: state.file && { name: state.file.name, sizeMB: +(state.file.size / 1048576).toFixed(1), type: state.file.type || null },
    slide: state.info,
    openMs: state.openMs.map((m) => +m.toFixed(1)),
    pickToOpenMs: state.pickToOpenMs && Math.round(state.pickToOpenMs),
    overviewMs: state.overviewMs && Math.round(state.overviewMs),
    tiles: summary(state.tileMs),
    fileReads: { count: reads, MB: +(bytes / 1048576).toFixed(1), avgMs: reads ? +(readMs / reads).toFixed(2) : null },
    bench: state.bench,
    tileErrors: state.tileErrors.slice(0, 10),
    errors: state.errors.slice(0, 10),
  };
}

let renderQueued = false;
function render() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    const r = report();
    const i = state.info;
    dl($("info"), [
      ["File", r.file ? `${r.file.name} (${r.file.sizeMB} MB)` : "—"],
      ...(i ? [["Format", i.format], ["Size", `${i.width.toLocaleString()} × ${i.height.toLocaleString()} px`], ...Object.entries(i.extra).map(([k, v]) => [k, Array.isArray(v) ? v.join(", ") : v ?? "—"])] : []),
      ...(r.openMs.length ? [["Open", `${Math.max(...r.openMs)} ms (pick → open ${r.pickToOpenMs} ms)`]] : []),
      ...(r.overviewMs != null ? [["Overview", `${r.overviewMs} ms`]] : []),
    ]);
    dl($("speed"), [
      ["Decoders", `${WORKERS} × ${simd ? "SIMD" : "plain"} wasm`],
      ["Tiles", r.tiles ? `${r.tiles.n} · mean ${r.tiles.mean} ms · p95 ${r.tiles.p95} ms` : "—"],
      ["File reads", r.fileReads.count ? `${r.fileReads.count} · ${r.fileReads.MB} MB · ${r.fileReads.avgMs} ms each` : "—"],
      ["Memory", r.decoders.wasmMemoryMB.length ? r.decoders.wasmMemoryMB.map((m) => `${m} MB`).join(" · ") : "—"],
      ...(r.bench ? [["One decoder", `mean ${r.bench.singleMs?.mean} ms · p95 ${r.bench.singleMs?.p95} ms per full-res tile`], ["All together", r.bench.parallel ? `${r.bench.parallel.tilesPerSec} tiles/s` : "too few new tiles"]] : []),
      ...(r.tileErrors.length ? [["Tile errors", r.tileErrors.length]] : []),
    ]);
    $("report").value = JSON.stringify(r, null, 1);
  });
}

function dl(el, rows) {
  el.replaceChildren(...rows.flatMap(([k, v]) => {
    const dt = document.createElement("dt"), dd = document.createElement("dd");
    dt.textContent = k;
    dd.textContent = String(v);
    return [dt, dd];
  }));
}

function setStatus(s, err = false) {
  $("status").textContent = s;
  $("status").classList.toggle("err", err);
}

$("copy").addEventListener("click", async () => {
  const t = $("report");
  try {
    await navigator.clipboard.writeText(t.value);
    setStatus("Report copied.");
  } catch {
    t.focus();
    t.select();
    t.setSelectionRange(0, t.value.length);
    document.execCommand?.("copy");
    setStatus("Report selected: press and hold in the box and choose Copy if it didn't copy.");
  }
});
window.addEventListener("error", (e) => { state.errors.push(String(e.message)); render(); });
window.addEventListener("unhandledrejection", (e) => { state.errors.push(String(e.reason)); render(); });
