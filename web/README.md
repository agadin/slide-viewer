# Slide Viewer on the web (demo, issue #4)

The same app as the desktop one, built for the browser against a folder of static tiles. One codebase:
everything that differs lives in `app/src/lib/platform/web.ts` (plus `webtiles.ts`, `webstore.ts`), and the
UI asks `platform.can.*` what the host can do. The desktop app stays the tool for students' own files and exams.

## 1. Convert slides

```sh
cd app/src-tauri
cargo run --release --example webexport -- ../../web-tiles [--budget-gb 33] [--threads N] /path/to/VMS104.ndpi /path/to/VMS292.ndpi …
```

Any format the desktop app opens works (OpenSlide formats need `tools/fetch-openslide.sh mac` first; plain
images need nothing). Only series 0, focal plane 0 and time point 0 are exported. A rerun skips slides that are
already complete; `--budget-gb` stops adding slides when the total would pass it. `web-tiles/` is gitignored:
course slides and their tiles are never committed.

## 2. Run it locally

```sh
cd app
npm run dev:web     # http://localhost:1425, serves ../web-tiles at /tiles
```

`WEB_TILES_DIR=/other/folder npm run dev:web` serves another tile folder. `npm run build:web` writes the static
site to `app/dist-web/`; `vite preview --mode web` serves it with the same `/tiles` folder.

## 3. Tile layout

```
<root>/catalog.json                          { tileSize: 512, bytes, slides: [{ slug, name, width, height, mppX, mppY, calibrated, vendor, tiles, bytes }] }
<root>/slides/<slug>/info.json               the desktop's SlideInfo fields (minus id/path) + name, tileSize 512, maxLevel, tileFormat "jpg", tiles, bytes, associatedFiles [{ name, file }]
<root>/slides/<slug>/<level>/<x>_<y>.jpg     Deep-Zoom levels: 0 = 1×1 … maxLevel = full resolution; 512 px, JPEG quality 85
<root>/slides/<slug>/thumb.jpg               256 px, for the slide list
<root>/slides/<slug>/assoc/<name>.jpg        associated images (macro, label, …)
```

`<root>` is `VITE_TILE_ROOT` at build time (default `/tiles`). Each 512 px tile equals the desktop app's four
256 px tiles of the same level (`cargo test` checks it, `src-tauri/src/web.rs`).

## What the web platform does

| Desktop | Web |
|---|---|
| choose a folder, scan it | the catalog is the one "folder" (`platform.library`, `/Slide Library`), opened at start |
| tiles from `slide://` | static files under `<root>/slides/<slug>/` |
| regions, overviews (filters, stain estimation, snapshots, navigator) | composited from tiles in the browser (OffscreenCanvas), same level choice as the Rust `region_from_tiles` |
| `<slide>.ndpa` next to the slide, autosaved with `.bak` | the same paths, stored in IndexedDB per slide slug; **Download .ndpa** and **Import .ndpa…** in the Annotations tab |
| snapshots: save dialog | download |
| Preferences / Help windows, native menu, updater | the in-page modal and help panel; no menu; no updates |

Annotations are written by the app's own NDPA writer, so a downloaded file is byte-for-byte what the desktop app
would save, unknown XML included.

## Hosting (Cloudflare)

Pages serves `app/dist-web/`; the tiles go to a private R2 bucket on a custom domain, both behind Cloudflare
Access (the app does no auth). Serve the tiles from the same origin as the site (for example a route on the
Pages domain), or the browser won't send the Access cookie with tile requests: OpenSeadragon loads tiles as
anonymous cross-origin images.

## Tests

- `npm run test:logic` includes `tests/web-platform.test.ts`: the web platform against a generated tile tree
  (catalog → slide list, SlideInfo keys equal to the desktop's Rust structs, tile URLs, pixel-exact regions,
  `.ndpa` round trip in browser storage, import).
- `npm run test:web-e2e`: converts a generated PNG with `webexport`, builds the web target, and in Chromium opens
  it, places a pin, reloads, downloads the `.ndpa` and parses it with `parseNdpa` (and xmllint).
- `npm run test:a11y:web`: the accessibility audit against the web build.
