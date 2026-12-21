# Handoff: starting a native iPad (iOS) Slide Viewer

Written 2026-12-20 for a new Claude Code session. Read this, then `CLAUDE.md` and `SPEC.md` (the rules there
still apply: NDPA compatibility first, PRs into `main` only, never modify `../micro-speed-grader`, never commit
`test-data/` or course slides, never run releases, make keys or push tags unless asked).

## Status (branch `ios/start`, 2026-12-20)

Steps 1–3 below are done, step 4 in part (one slide at a time, no folders yet):

- `source/ndpi_source.rs` and `source/svs.rs` are real backends, registered **only on iOS** (`backends_for`); the
  desktop keeps OpenSlide first. `compare_tests.rs` (ignored) checks them against OpenSlide: same size, mpp,
  Hamamatsu offsets and focal planes, tile mean difference < 1 at every level (95 course NDPIs, 2 SVS).
  `BACKEND=ndpi|svs|openslide cargo run --example inspect` + `examples/diff.rs` compare by eye.
- OpenSlide, libCZI and `libloading` are off for `target_os = "ios"`; menu, window sizing, updater and
  process plugins are `cfg(desktop)`; the updater permissions moved to `capabilities/desktop.json`.
- `src/lib/platform/ios.ts` (VITE_TARGET=ios, `npm run dev:ios` on port 1438, `tauri.ios.conf.json`): no folders,
  Finder, menu, separate windows or updater. The Files picker opens without type filters (with them the dialog
  plugin shows the Photos picker). Picked files are **copies** in the app's tmp Inbox, so annotations go to the
  app data folder (`annotation_paths` on iOS) until folder access exists.
- Running it: `npx tauri ios init` made `app/src-tauri/gen/apple` (committed), then
  `cd app && npx tauri ios dev "iPad Pro 13-inch (M5)"`. The Tauri CLI needs a simulator runtime matching the Xcode
  SDK (Xcode 27.2 → `xcodebuild -downloadPlatform iOS`, 8.3 GB); without it, it stops at "Simulator SDK 27.2 is not
  installed" and opens Xcode. Several runtimes give simulators with the same name; it takes the first. The Simulator
  app is "Device Hub" in Xcode 27.

- Signing: team 8644223FJ6 (`bundle.iOS.developmentTeam` in `tauri.ios.conf.json`, and in the Xcode project),
  automatic signing, iPad only, iPadOS 16 or later (Vite's default build target is Safari 16). On a real iPad:
  Developer Mode on, plug it in, `cd app && npx tauri ios dev --host` (or `npx tauri ios build`), with Xcode signed
  in to the Apple account. A dev build loads its code from the Mac's Vite server, so stopping `tauri ios dev`
  breaks things like the file picker (loaded on demand) in an app that is still open.
- The iOS app icon (`gen/apple/Assets.xcassets/AppIcon.appiconset`) is made from
  `src-tauri/icons/ios-source/icon-ios.svg` (the desktop icon without its rounded corners and margin, since iOS
  rounds the icon itself): `rsvg-convert -w 1024 -h 1024 … -o ios.png && npx tauri icon ios.png -o <tmp>`, then
  copy only `<tmp>/ios/*`. Running `tauri icon` without `-o` would overwrite the desktop icons.
  App Store icons must have no alpha channel: flatten them afterwards (e.g. ffmpeg overlay on `#121214`,
  `format=rgb24`).
- TestFlight: the iPad app is `edu.utsouthwestern.slideviewer` (set only in `tauri.ios.conf.json` and
  `gen/apple`; the desktop app stays `edu.rice.slideviewer`), App Store Connect record "Histology Slide Viewer"
  (SKU `slideviewer-ipad`). Upload: `npx tauri ios build --archive-only --build-number <n> --ci`, then
  `xcodebuild -exportArchive -archivePath gen/apple/build/app_iOS.xcarchive -exportOptionsPlist <plist>
  -exportPath <dir> -allowProvisioningUpdates` with `method` app-store-connect, `destination` upload,
  `teamID` 8644223FJ6. Raise `--build-number` for every upload; the version (0.1.4) follows the desktop
  release and is never bumped for iOS alone. `PrivacyInfo.xcprivacy` and `ITSAppUsesNonExemptEncryption`
  are in `gen/apple`.

Next: folder access with security-scoped bookmarks (a small Swift plugin; the dialog plugin's `fileAccessMode:
'scoped'` returns the original URL but never calls `startAccessingSecurityScopedResource`), so `.ndpa` files save
next to the slides and picked files aren't copied; then the touch pass (the page scrolls a little when zooming
with a double-tap, hover/right-click/keyboard-only features).

## Where things stand

- **The app:** Tauri 2 + React 19 + TypeScript + OpenSeadragon 6, with a Rust backend (`app/src-tauri`).
  0.1.4 is released for macOS and Windows. There's also a web build (Cloudflare, course slides as static tiles).
- **The seam:** everything the UI needs from its host goes through `app/src/lib/platform/`
  (`types.ts` holds the `Platform` interface and `can.*` capabilities; `desktop.ts` = Tauri commands;
  `web.ts` = static tiles). Components ask `platform.can.*`, never which target they're on. A new host
  should be a new platform file plus capability flags, not changes all over the UI.
- **The desktop backend:** 20 Tauri commands in `app/src-tauri/src/lib.rs` (open_slide, slide_region,
  scan_folder, annotation_paths, read_text/write_text, save_png, …). Tiles are served over a custom URI
  scheme, `slide://` (`register_asynchronous_uri_scheme_protocol`, lib.rs ~477).
- **The readers:** `app/src-tauri/src/source/`. OpenSlide (loaded with `libloading`/dlopen, `slide.rs`)
  reads NDPI, SVS, MRXS, generic TIFF and others; libCZI (dlopen) reads CZI. These are pure Rust: BIF, SCN,
  VSI, ZVI, LIF, OIR, ND2, plain images, and `ndpi.rs` (NDPI focal planes).
- `Cargo.toml` already leaves `tauri-plugin-updater` / `-process` out for `target_os = "ios"`.

## What the spike on branch `spike/wasm-readers` proved

See `spike/wasm-readers/README.md` and `spike/ipad-test/`.

1. **No OpenSlide is needed for the two formats that matter (NDPI and SVS).**
   - NDPI: `NdpiZStack` (ndpi.rs) reads whole single-plane NDPI once three checks are relaxed
     (`spike/wasm-readers/build.rs` shows the exact changes).
   - SVS: `spike/wasm-readers/src/svs.rs` (~200 lines, on `bif.rs`'s TIFF parser) reads Aperio JPEG
     (YCbCr and RGB) and JPEG 2000 (33003 and 33005).
   - Both match OpenSlide pixel for pixel on the same regions: VMS104.ndpi and CMU-1-Small-Region.svs are
     identical, 33005 is within 1 level, and 33003 differs by 0.4 on average (colour-transform rounding).
2. **The readers run as WebAssembly** in WebKit and Chromium (4 workers, FileReaderSync on the picked file).
   WebKit with iPad emulation, on a Mac: VMS104 opened in 21 ms, overview 0.4 s, about 14 ms per
   full-resolution tile on one worker and about 170 tiles/s on four.
3. **Real-iPad results are pending.** The user is running `spike/ipad-test` on their iPad and will paste a
   JSON report (device, SIMD, open/overview/tile timings, memory, errors). Ask them for it. It settles
   whether the browser route alone is good enough on iPad hardware.

## Options for "native"

**A. Tauri 2 iOS app (recommended to start).** Same React UI and the same Rust backend, compiled for iOS.
This keeps the "source mostly the same" goal.
- On iOS, ship only the pure-Rust readers: no dlopen of OpenSlide or libCZI (iOS won't load unbundled
  dylibs, and there's no iOS build of OpenSlide). Gate `slide.rs` / `openslide.rs` / CZI with
  `cfg(not(target_os = "ios"))`.
- Move the spike's NDPI and SVS readers into `app/src-tauri/src/source/` as real backends (`NdpiSource`,
  `SvsSource` implementing `SlideSource`) and register them in `backends_for` for iOS. They could later be
  desktop fallbacks too.
- **Files are the real work.** iOS gives no arbitrary folder access. Use the document picker: pick a file,
  or pick a folder and keep a security-scoped bookmark so the app can list it and write `.ndpa` files next to
  the slides (NDPA compatibility with NDP.view2 and MSG is the top requirement). This probably needs a small
  Swift Tauri plugin (start/stop security-scoped access, store bookmarks). Check what `tauri-plugin-dialog`
  does on iOS first.
  - `scan_folder`, `annotation_paths`, `read_text` and `write_text` then work inside the granted folder.
  - Set `can.revealFile`, `nativeMenu`, `preferencesWindow`, `helpWindow` and `updater` to false.
- Touch: hover, right-click menus and keyboard shortcuts (V, Esc, ⇧A, ?) need touch versions: long-press
  menus, a visible tool bar, Apple Pencil for freehand. Mouse and keyboard on iPad should still work.
- The tooling is on this Mac: Xcode 27.2 and an iOS 26 simulator. Start with
  `rustup target add aarch64-apple-ios aarch64-apple-ios-sim`, then `npx tauri ios init` and
  `npx tauri ios dev`. `tauri ios init` creates `app/src-tauri/gen/apple`; decide with the user whether to
  commit it.
- Distribution: TestFlight / App Store (same Apple team as the Developer ID signing, but App Store
  provisioning and a review). This is separate from `tools/release.sh`; don't change the desktop release.

**B. Swift app wrapping the web build** (WKWebView + the WebAssembly readers from the spike). Less Rust
plumbing, but every native feature (files, bookmarks) becomes a JS↔Swift bridge. Pick this only if A hits a
wall.

**C. Browser only:** the spike's route grown into the web build (`can.openFile`). It may be enough. Let the
iPad report decide; it isn't exclusive with A.

## Suggested first steps (one PR each, branch off `main`)

1. Port `svs.rs` and the NDPI changes into `app/src-tauri/src/source/` as backends with tests. Compare
   against OpenSlide on the samples in `test-data/formats` (local only, never committed), using
   `examples/inspect.rs` and the spike's `examples/diff.rs` approach.
2. `cfg`-gate the OpenSlide/libCZI loading for iOS; `cargo check --target aarch64-apple-ios`.
3. `tauri ios init` and get the existing UI running in the simulator, opening one file from the picker.
4. An iOS platform file / capability flags, and folder access with security-scoped bookmarks.
5. A touch pass over the annotation tools.

## Useful paths

- `app/src/lib/platform/{types,desktop,web,index}.ts`: the host seam
- `app/src-tauri/src/lib.rs`: commands and the `slide://` tile protocol
- `app/src-tauri/src/source/{mod,ndpi,bif}.rs`: backend registry, NDPI and the TIFF parser
- `spike/wasm-readers/{build.rs,src/svs.rs,src/vfs.rs,src/lib.rs}`: the spike readers
- `spike/ipad-test/`: browser test page (`build.sh`, then `serve.sh`, which serves on the LAN)
- `docs/help/*.md`: help pages; update them when a feature changes (tests check the links)
