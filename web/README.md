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
| (the student's own files) | **Download all**: every stored `.ndpa` in one `.zip` (slide list footer, and the library menu), `platform.storedAnnotations` + `src/lib/zip.ts` (store-only ZIP, no dependency) |
| (kept as long as the files are) | anonymous progress: removed after 7 days without a visit (`RETENTION_DAYS`, `src/lib/retention.ts`), see below |
| snapshots: save dialog | download |
| Preferences / Help windows, native menu, updater | the in-page modal and help panel; no menu; no updates |

**Seven days without a visit.** The browser keeps annotations only while the web version is used. The time of
the last visit is stored next to them (IndexedDB key `meta:lastVisit`) and updated at each start, each autosave,
each return to the tab and every half hour. At start, if it is more than 7 days old and annotations are stored, a
dialog names the date and offers **Download all first** (the `.zip`, then removal) or **Remove**; either way every
stored `.ndpa` and `.bak` is deleted and the visit is recorded. Closing the page instead leaves them, and the next
start asks again. The empty Annotations tab says so (“removed after 7 days without a visit”). Both features are
capabilities (`can.downloadAllAnnotations`, `can.annotationExpiry`), off on the desktop.

Annotations are written by the app's own NDPA writer, so a downloaded file is byte-for-byte what the desktop app
would save, unknown XML included.

## Hosting (Cloudflare)

One Worker (`web/worker/`) serves both the web build and the tiles at `https://viewer.alexandergadin.com`, so the
Cloudflare Access cookie covers the tile requests too (OpenSeadragon loads tiles as anonymous images, which
wouldn't carry it to another origin).

- **Access** sits in front of the domain (Zero Trust → Access → Applications, self-hosted, the whole hostname).
  It is the dev login; if the school adopts this, it becomes Azure / Entra ID. The app itself does no auth.
- **The Worker checks the Access token on every request** (`Cf-Access-Jwt-Assertion`: RS256 signature against
  the team's keys, issuer, audience, expiry) and answers 403 otherwise, so a misconfigured or removed Access
  policy fails closed. `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` in `wrangler.jsonc` come from the Access
  application; while either is empty every request is refused. `run_worker_first` sends even the static
  files through this check.
- **Tiles** live in the private R2 bucket `slide-viewer-demo` (no `r2.dev` URL), keyed like `web-tiles/`
  (`catalog.json`, `slides/...`), and are read only through the Worker's R2 binding at `/tiles/...`, with an
  allowlist of tile paths. No `workers.dev` or preview URLs.
- Tile responses are `private, max-age=604800, immutable`: the signed-in browser caches them, shared caches don't.

Deploy:

```sh
cd app && npm run build:web                      # app/dist-web
web/upload-tiles.sh                              # tiles (keys in web/.env.r2)
cd ../web/worker && node test.mjs && npx wrangler@4 deploy
```

Cost: R2 storage at $0.015/GB-month (15 slides, 8 GB, about $0.12); uploads fit R2's free 1M writes a month.

## Tests

- `npm run test:logic` includes `tests/web-platform.test.ts`: the web platform against a generated tile tree
  (catalog → slide list, SlideInfo keys equal to the desktop's Rust structs, tile URLs, pixel-exact regions,
  `.ndpa` round trip in browser storage, import), and `tests/retention.test.ts`: the ZIP writer (read back, CRC-32,
  `unzip -t` when installed), the 7-day expiry with a fake clock (6 d 23 h, 7 d, 7 d + 1 s), download all and removal
  against an in-memory store, both capabilities off on the desktop.
- `npm run test:web-e2e`: converts a generated PNG with `webexport`, builds the web target, and in Chromium opens
  it, places a pin, reloads, downloads the `.ndpa` and parses it with `parseNdpa` (and xmllint), downloads all
  annotations as a `.zip` and finds the pin in it, then makes the last visit 8 days old, reloads, answers the expiry
  dialog with Remove and checks the annotations are gone.
- `npm run test:a11y:web`: the accessibility audit against the web build.
- `node web/worker/test.mjs`: the Worker's Access token check (valid, forged, expired, wrong audience/issuer,
  `alg: none`, unconfigured) and tile path allowlist.
