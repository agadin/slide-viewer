#!/usr/bin/env bash
# Build the iPad test page into spike/ipad-test/dist: the readers as WebAssembly (with and without
# SIMD), the page, and OpenSeadragon from app/node_modules.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
CRATE="$HERE/../wasm-readers"
OUT="$HERE/dist"
rustup target add wasm32-unknown-unknown >/dev/null
(cd "$CRATE" && cargo build --release --lib --target wasm32-unknown-unknown)
(cd "$CRATE" && RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown --target-dir target/simd)
rm -rf "$OUT" && mkdir -p "$OUT"
cp "$CRATE/target/wasm32-unknown-unknown/release/wasm_readers_spike.wasm" "$OUT/readers.wasm"
cp "$CRATE/target/simd/wasm32-unknown-unknown/release/wasm_readers_spike.wasm" "$OUT/readers-simd.wasm"
cp "$HERE/index.html" "$HERE/app.js" "$HERE/worker.js" "$OUT/"
cp "$HERE/../../app/node_modules/openseadragon/build/openseadragon/openseadragon.min.js" "$OUT/"
ls -la "$OUT"
