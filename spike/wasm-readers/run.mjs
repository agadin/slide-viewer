import { WASI } from "node:wasi";
import { readFileSync } from "node:fs";
const [wasmPath, dataDir, cache, out, ...files] = process.argv.slice(2);
const wasi = new WASI({ version: "preview1", args: ["probe", ...files.map(f => "/data/" + f)],
  preopens: { "/data": dataDir, "/cache": cache, "/out": out }, returnOnExit: true });
const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), wasi.getImportObject());
wasi.start(instance);
