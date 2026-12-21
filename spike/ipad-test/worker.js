// One decoder: its own WebAssembly instance reading the picked file with FileReaderSync (synchronous,
// only the bytes asked for). The page runs several of these in parallel.
let ex, mem, file, reader;
const stats = { reads: 0, bytes: 0, readMs: 0 };

async function load(simd) {
  const bytes = await (await fetch(simd ? "readers-simd.wasm" : "readers.wasm", { cache: "no-store" })).arrayBuffer();
  const module = await WebAssembly.compile(bytes);
  const imports = {};
  for (const imp of WebAssembly.Module.imports(module)) {
    imports[imp.module] ??= {};
    // only env.js_read is real; the rest (wasm-bindgen, pulled in by a reader the test never uses) throw
    imports[imp.module][imp.name] = () => { throw new Error(`unexpected call to ${imp.module}.${imp.name}`); };
  }
  imports.env.js_read = (ptr, len, off) => {
    const t = performance.now();
    try {
      const buf = reader.readAsArrayBuffer(file.slice(off, off + len));
      new Uint8Array(mem.buffer, ptr, buf.byteLength).set(new Uint8Array(buf));
      stats.reads++; stats.bytes += buf.byteLength; stats.readMs += performance.now() - t;
      return buf.byteLength;
    } catch (e) {
      return -1;
    }
  };
  const inst = await WebAssembly.instantiate(module, imports);
  ex = inst.exports;
  mem = ex.memory;
  ex.sv_init();
}

const result = () => new Uint8Array(mem.buffer, ex.sv_result_ptr(), ex.sv_result_len()).slice();
const text = () => new TextDecoder().decode(result());

function call(f) {
  const t = performance.now();
  let r;
  try {
    r = f();
  } catch (e) {
    // a Rust panic leaves its message in the result buffer before trapping
    let msg = String(e);
    try { msg += " — " + text(); } catch {}
    return { error: msg, ms: performance.now() - t };
  }
  const ms = performance.now() - t;
  if (r < 0) return { error: text(), ms };
  return { r, ms };
}

function pixels(c) {
  if (c.error) return c;
  const w = c.r >>> 16, h = c.r & 0xffff;
  return { w, h, rgba: result().buffer, ms: c.ms };
}

onmessage = async ({ data: m }) => {
  const reply = (o, transfer = []) => postMessage({ id: m.id, ...o, stats: { ...stats, memMB: mem ? mem.buffer.byteLength / 1048576 : 0 } }, transfer);
  try {
    if (m.type === "init") {
      const t = performance.now();
      await load(m.simd);
      reply({ ms: performance.now() - t });
    } else if (m.type === "open") {
      file = m.file;
      reader = new FileReaderSync();
      Object.assign(stats, { reads: 0, bytes: 0, readMs: 0 });
      const c = call(() => ex.sv_open(file.size, m.kind, m.cacheMB));
      reply(c.error ? c : { info: JSON.parse(text()), ms: c.ms });
    } else if (m.type === "tile") {
      const p = pixels(call(() => ex.sv_tile(m.level, m.x, m.y)));
      reply(p, p.rgba ? [p.rgba] : []);
    } else if (m.type === "region") {
      const p = pixels(call(() => ex.sv_region(m.x, m.y, m.w, m.h, m.ow, m.oh)));
      reply(p, p.rgba ? [p.rgba] : []);
    }
  } catch (e) {
    reply({ error: String(e) });
  }
};
