# Spike: the slide readers as WebAssembly (2026-12-20)

Question: could the web version (and so an iPad, through Safari and the Files app) open a student's own
slide file in the browser, by running the desktop's Rust readers as WebAssembly? Not shipped; nothing in
`app/` changes on this branch.

## Result

- `app/src-tauri/src/source` and `slide.rs` build for `wasm32-unknown-unknown` with only 8 errors, in two
  places:
  - the `read_at` / `write_at` helpers in bif, ndpi, oir, pyramid and vsi only have Unix and Windows branches;
  - `libloading` (OpenSlide in `slide.rs`, libCZI in `czi.rs`) doesn't exist there.
  `readers-wasm.patch` handles both (a WASI branch with seek + read, and a stub `Library` that always fails).
  With it, every module type-checks for the browser target.
- Built for `wasm32-wasip1` and run in Node's WASI (`run.mjs`), all readers fit in one 4 MB `.wasm`.
  They decoded real samples correctly (overview + a full-resolution tile, checked by eye):
  plain JPEG and TIFF, Ventana BIF, Leica SCN, Olympus VSI, Zeiss ZVI, Leica LIF, Olympus OIR, Nikon ND2.
  Open, overview and tile took milliseconds, except a flat 8880×11868 TIFF, which took 1.4 s to open.
- OpenSlide formats (SVS, generic TIFF, MRXS, …) and CZI fail cleanly ("no dynamic libraries in the browser").
- **NDPI without OpenSlide**: `ndpi.rs` (the focal-plane reader) already parses NDPI and decodes its JPEG
  restart blocks. The patch lets it accept single-plane files and take the size from the file. It then read
  a course slide (VMS104, 43648×22016) and CMU-1 whole: overview 43–125 ms, a 512 px full-resolution region
  11–20 ms, both correct.

## What a real version needs

1. A file layer for the readers: `read_at` backed by the browser `File` (`File.slice` + `FileReaderSync` in a
   Web Worker gives synchronous reads, which is how the readers already work), replacing the 22
   `File::open` / seek / read sites.
2. Disk caches (`cache.rs`, `pyramid.rs`, the LIF and ND2 pyramid caches) need an in-memory or OPFS home in
   the browser.
3. `NdpiSource`: grow `NdpiZStack` into a full NDPI backend (levels, associated images such as the macro,
   metadata such as the µm per pixel that OpenSlide gives today), and test it against OpenSlide on the course
   slides. Files over 4 GiB (NDPI's 64-bit offsets) aren't handled yet.
4. `platform/web.ts`: `can.openFile`, and `openSlide` / `slideRegion` going to the worker.
   Annotations would autosave in IndexedDB as they do now, and "Export .ndpa" saves a copy to Files.
5. A wasm build in CI (`wasm-pack` or `wasm-bindgen`), with `rust-toolchain.toml` listing the wasm target.

## Reproduce

```sh
rustup target add wasm32-unknown-unknown wasm32-wasip1 --toolchain 1.92
cd spike/wasm-readers
cargo check --target wasm32-unknown-unknown          # the 8 errors, against app/ as it is
# then, in a scratch copy of app/src-tauri/src with readers-wasm.patch applied:
cargo build --release --target wasm32-wasip1 --bin probe --bin ndpi
node --no-warnings run.mjs target/wasm32-wasip1/release/probe.wasm <slide dir> <cache dir> <out dir> <files…>
```

`run.mjs` maps `<slide dir>` to `/data`, and the probes write overview PNGs to `<out dir>`. Never point
`<out dir>` at course material, and never commit slides or their PNGs.
