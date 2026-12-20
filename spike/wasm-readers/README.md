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

## iPad test page (step 2 of the spike)

`build.rs` now copies `app/src-tauri/src/source` + `slide.rs` into `gen/` with the changes applied, so `app/`
never changes. `src/vfs.rs` reads the picked browser file through the page's `js_read` import (an ordinary
file natively). `src/svs.rs` is a pure-Rust Aperio SVS reader (JPEG YCbCr/RGB, JPEG 2000 33003/33005) on
`bif.rs`'s TIFF parser, and `ndpi.rs` is patched to read whole single-plane NDPI. `src/abi.rs` is the plain C
interface the page's workers call. Against OpenSlide on the same 512 px regions (`examples/render.rs`,
`examples/diff.rs`, and the app's `examples/inspect.rs`):

| file | mean / max difference |
|---|---|
| VMS104.ndpi (course slide) | 0 / 0 |
| CMU-1-Small-Region.svs (JPEG RGB) | 0 / 0 |
| CMU-1-JP2K-33005.svs (JPEG 2000 RGB) | 0 / 1 |
| JP2K-33003-1.svs (JPEG 2000 YCbCr) | 0.4 / 19 (colour-transform rounding) |

`spike/ipad-test`: `./build.sh`, then `./serve.sh` (serves on the LAN; open the printed URL on the iPad). The
page opens an .ndpi or .svs from Files and decodes it in 4 workers (SIMD build when the browser supports it).
It shows the slide in OpenSeadragon, runs a speed test on new full-resolution tissue tiles, and gives a JSON
report to copy. In WebKit with iPad emulation (on a Mac) VMS104 opened in 21 ms, overview 0.4 s, 14 ms per
tile on one worker and about 170 tiles/s on four, with no errors on any of the four test files.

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

The first step (every format under Node's WASI, with `readers-wasm.patch`) is in commit e2183e0; build.rs
replaced the patch. Now:

```sh
cd spike/wasm-readers
cargo run --release --example render -- <out dir> <slide.ndpi|slide.svs>…   # natively, overview + crop
cd ../ipad-test && ./build.sh && ./serve.sh
```

Never commit slides or the PNGs made from them.
