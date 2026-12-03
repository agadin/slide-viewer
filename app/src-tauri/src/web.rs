//! Static tiles for the web demo (issue #4), written by `examples/webexport.rs`.
//!
//! Per slide:
//!   slides/<slug>/<level>/<x>_<y>.jpg   512 px Deep-Zoom tiles, JPEG quality 85 (the app's)
//!   slides/<slug>/thumb.jpg             what the folder browser shows (256 px)
//!   slides/<slug>/assoc/<name>.jpg      associated images (label, macro, …)
//!   slides/<slug>/info.json             written last: a slide with one is complete
//!
//! Levels are the app's Deep-Zoom levels (`dz_max_level` is full resolution); a 512 px tile
//! (x, y) is the app's 256 px tiles (2x..2x+1, 2y..2y+1) of the same level stitched together,
//! so the web shows exactly the pixels the desktop app's `slide://` tiles show.
//! Only series 0, focal plane 0 and time point 0 are exported.
use std::ops::RangeInclusive;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

use image::RgbImage;
use serde_json::{json, Value};

use crate::scan::render_thumbnail;
use crate::source::{dz_level_size, dz_max_level, encode_jpeg, open_source, SlideSource, TILE_SIZE};

/// Web tile edge in pixels.
pub const WEB_TILE: u32 = 512;
/// JPEG quality: the same as the app's `slide://` tiles.
pub const QUALITY: u8 = 85;
/// App tiles per web tile edge.
const SUB: u32 = WEB_TILE / TILE_SIZE;

/// The Deep-Zoom levels exported: all of them, 0 (1×1) to full resolution.
pub fn web_levels(width: i64, height: i64) -> RangeInclusive<u32> {
    0..=dz_max_level(width, height)
}

/// Web tile columns and rows of Deep-Zoom `level`.
pub fn web_grid(width: i64, height: i64, level: u32) -> (u32, u32) {
    let (lw, lh, _) = dz_level_size(width, height, level);
    (lw.div_ceil(WEB_TILE), lh.div_ceil(WEB_TILE))
}

/// One 512 px tile of Deep-Zoom `level`, stitched from the source's 256 px tiles.
pub fn web_tile(src: &dyn SlideSource, level: u32, x: u32, y: u32) -> Result<RgbImage, String> {
    let i = src.info();
    if level > dz_max_level(i.width, i.height) {
        return Err("bad level".into());
    }
    let (lw, lh, _) = dz_level_size(i.width, i.height, level);
    let (Some(x0), Some(y0)) = (x.checked_mul(WEB_TILE), y.checked_mul(WEB_TILE)) else {
        return Err("tile out of range".into());
    };
    if x0 >= lw || y0 >= lh {
        return Err("tile out of range".into());
    }
    let (w, h) = (WEB_TILE.min(lw - x0), WEB_TILE.min(lh - y0));
    if w <= TILE_SIZE && h <= TILE_SIZE {
        return src.tile(level, x * SUB, y * SUB, 0); // fits in one source tile
    }
    let mut canvas = RgbImage::from_pixel(w, h, image::Rgb([255, 255, 255]));
    for j in 0..SUB {
        for k in 0..SUB {
            let (px, py) = (k * TILE_SIZE, j * TILE_SIZE);
            if px >= w || py >= h {
                continue;
            }
            let t = src.tile(level, x * SUB + k, y * SUB + j, 0)?;
            image::imageops::overlay(&mut canvas, &t, px as i64, py as i64);
        }
    }
    Ok(canvas)
}

/// File-name stem made safe for a URL path segment.
pub fn slug(path: &str) -> String {
    safe(&Path::new(path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default())
}

/// `name` with everything but ASCII letters, digits, `-` and `_` replaced by `-`.
pub fn safe(name: &str) -> String {
    let s: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).collect();
    if s.is_empty() {
        "slide".into()
    } else {
        s
    }
}

/// Total size of the files under `p`.
pub fn dir_bytes(p: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(p) else { return 0 };
    rd.flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_bytes(&e.path()),
            _ => e.metadata().map(|m| m.len()).unwrap_or(0),
        })
        .sum()
}

pub fn write(p: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::write(p, bytes).map_err(|e| format!("{}: {e}", p.display()))
}

/// Convert one slide into `dir` with `threads` workers; returns its info.json value.
pub fn export_slide(path: &str, dir: &Path, threads: usize) -> Result<Value, String> {
    let src = open_source(path, 0)?;
    let info = src.info().clone();
    let max = dz_max_level(info.width, info.height);
    if info.z_planes.len() > 1 || info.time_points.len() > 1 || info.series.len() > 1 {
        eprintln!("  note: only series 0, focal plane 0, time point 0 are exported");
    }
    std::fs::create_dir_all(dir.join("assoc")).map_err(|e| e.to_string())?;
    write(&dir.join("thumb.jpg"), &encode_jpeg(&render_thumbnail(&*src, 256)?, 82)?)?;
    let mut assoc = Vec::new();
    for a in &info.associated {
        if let Ok(img) = src.associated(a) {
            let name = safe(a);
            write(&dir.join("assoc").join(format!("{name}.jpg")), &encode_jpeg(&img, QUALITY)?)?;
            assoc.push(json!({ "name": a, "file": format!("assoc/{name}.jpg") }));
        }
    }
    let (tiles, bytes) = (AtomicU64::new(0), AtomicU64::new(0));
    let threads = threads.max(1);
    for level in web_levels(info.width, info.height) {
        let (cols, rows) = web_grid(info.width, info.height, level);
        let ldir = dir.join(level.to_string());
        std::fs::create_dir_all(&ldir).map_err(|e| e.to_string())?;
        let next = AtomicU64::new(0);
        let n = cols as u64 * rows as u64;
        std::thread::scope(|s| -> Result<(), String> {
            let workers: Vec<_> = (0..threads)
                .map(|_| {
                    s.spawn(|| -> Result<(), String> {
                        loop {
                            let k = next.fetch_add(1, Ordering::Relaxed);
                            if k >= n {
                                return Ok(());
                            }
                            let (x, y) = ((k % cols as u64) as u32, (k / cols as u64) as u32);
                            let jpg = encode_jpeg(&web_tile(&*src, level, x, y)?, QUALITY)?;
                            bytes.fetch_add(jpg.len() as u64, Ordering::Relaxed);
                            tiles.fetch_add(1, Ordering::Relaxed);
                            write(&ldir.join(format!("{x}_{y}.jpg")), &jpg)?;
                        }
                    })
                })
                .collect();
            for w in workers {
                w.join().map_err(|_| "worker panicked".to_string())??;
            }
            Ok(())
        })?;
    }
    let mut v = serde_json::to_value(&info).map_err(|e| e.to_string())?;
    let o = v.as_object_mut().unwrap();
    o.insert("name".into(), json!(Path::new(path).file_name().unwrap().to_string_lossy()));
    o.insert("tileSize".into(), json!(WEB_TILE));
    o.insert("maxLevel".into(), json!(max));
    o.insert("tileFormat".into(), json!("jpg"));
    o.insert("tiles".into(), json!(tiles.load(Ordering::Relaxed)));
    o.insert("bytes".into(), json!(dir_bytes(dir)));
    o.insert("associatedFiles".into(), json!(assoc));
    write(&dir.join("info.json"), serde_json::to_string_pretty(&v).unwrap().as_bytes())?;
    Ok(v)
}

/// A slide's entry in catalog.json, from its info.json value.
pub fn catalog_entry(slug: &str, v: &Value) -> Value {
    let keep = ["name", "width", "height", "mppX", "mppY", "calibrated", "vendor", "tiles", "bytes"];
    let mut e = json!({ "slug": slug });
    for k in keep {
        e[k] = v[k].clone();
    }
    e
}

/// catalog.json: the complete slides and their total size in bytes.
pub fn catalog(entries: Vec<Value>, bytes: u64) -> Value {
    json!({ "tileSize": WEB_TILE, "bytes": bytes, "slides": entries })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::{dz_tile_rect, SourceInfo};

    /// Every pixel a different, position-dependent colour at every level, so a misplaced or
    /// swapped quadrant shows.
    fn px(level: u32, gx: u32, gy: u32) -> image::Rgb<u8> {
        let h = (gx.wrapping_mul(2654435761) ^ gy.wrapping_mul(40503) ^ level.wrapping_mul(97)).wrapping_mul(2246822519);
        image::Rgb([(h >> 24) as u8, (h >> 16) as u8, (gx ^ gy) as u8])
    }

    /// A synthetic source shaped like the app's: 256 px Deep-Zoom tiles, smaller at the edges.
    struct Noise(SourceInfo);
    impl SlideSource for Noise {
        fn info(&self) -> &SourceInfo {
            &self.0
        }
        fn tile(&self, level: u32, x: u32, y: u32, _z: u32) -> Result<RgbImage, String> {
            let (_, _, _, _, tw, th) = dz_tile_rect(self.0.width, self.0.height, level, x, y)?;
            Ok(RgbImage::from_fn(tw, th, |i, j| px(level, x * TILE_SIZE + i, y * TILE_SIZE + j)))
        }
    }

    /// Checks one source: levels, grid coverage, and that every web tile equals the app tiles.
    /// Returns the number of web tiles.
    fn check_parity(src: &dyn SlideSource) -> u64 {
        let i = src.info();
        let (w, h) = (i.width, i.height);
        let max = dz_max_level(w, h);
        let levels: Vec<u32> = web_levels(w, h).collect();
        assert_eq!(levels, (0..=max).collect::<Vec<_>>(), "{w}x{h}: levels");
        assert_eq!(dz_level_size(w, h, max), (w as u32, h as u32, 1.0), "{w}x{h}: top level is full resolution");
        let (w0, h0, _) = dz_level_size(w, h, 0);
        assert_eq!((w0, h0), (1, 1), "{w}x{h}: level 0 is 1×1");
        let mut count = 0;
        for level in levels {
            let (lw, lh, _) = dz_level_size(w, h, level);
            let (cols, rows) = web_grid(w, h, level);
            let (mut sum_w, mut sum_h) = (0, 0);
            for y in 0..rows {
                for x in 0..cols {
                    let t = web_tile(src, level, x, y).unwrap();
                    // size: full 512 inside, the remainder on the right/bottom edge
                    let ew = if x + 1 < cols { WEB_TILE } else { lw - x * WEB_TILE };
                    let eh = if y + 1 < rows { WEB_TILE } else { lh - y * WEB_TILE };
                    assert!(ew >= 1 && ew <= WEB_TILE && eh >= 1 && eh <= WEB_TILE);
                    assert_eq!(t.dimensions(), (ew, eh), "{w}x{h} L{level} ({x},{y}) size");
                    if y == 0 {
                        sum_w += ew;
                    }
                    if x == 0 {
                        sum_h += eh;
                    }
                    // pixels: each quadrant is the app tile, exactly
                    let mut covered = 0u64;
                    for j in 0..SUB {
                        for k in 0..SUB {
                            let (ax, ay) = (x * SUB + k, y * SUB + j);
                            let (ox, oy) = (k * TILE_SIZE, j * TILE_SIZE);
                            if ox >= ew || oy >= eh {
                                // no such app tile: the web tile must not reach there either
                                assert!(src.tile(level, ax, ay, 0).is_err(), "{w}x{h} L{level} app tile ({ax},{ay}) exists");
                                continue;
                            }
                            let a = src.tile(level, ax, ay, 0).unwrap();
                            assert!(ox + a.width() <= ew && oy + a.height() <= eh);
                            for (i, jj, p) in a.enumerate_pixels() {
                                assert_eq!(t.get_pixel(ox + i, oy + jj), p, "{w}x{h} L{level} web ({x},{y}) app ({ax},{ay}) px ({i},{jj})");
                            }
                            covered += a.width() as u64 * a.height() as u64;
                        }
                    }
                    assert_eq!(covered, ew as u64 * eh as u64, "{w}x{h} L{level} ({x},{y}) fully covered by app tiles");
                    count += 1;
                }
            }
            assert_eq!((sum_w, sum_h), (lw, lh), "{w}x{h} L{level}: grid covers the level exactly");
            // no extra tiles past the grid
            assert!(web_tile(src, level, cols, 0).is_err());
            assert!(web_tile(src, level, 0, rows).is_err());
        }
        assert!(web_tile(src, max + 1, 0, 0).is_err());
        count
    }

    #[test]
    fn web_grid_counts() {
        // 1000×700: L10 = 1000×700 → 2×2, L9 = 500×350 → 1×1, L0 = 1×1
        assert_eq!(web_levels(1000, 700), 0..=10);
        assert_eq!(web_grid(1000, 700, 10), (2, 2));
        assert_eq!(web_grid(1000, 700, 9), (1, 1));
        assert_eq!(web_grid(1000, 700, 0), (1, 1));
        assert_eq!(web_grid(1025, 513, 11), (3, 2));
        assert_eq!(web_grid(1024, 512, 10), (2, 1));
        assert_eq!(web_grid(1, 1, 0), (1, 1));
        assert_eq!(web_levels(1, 1), 0..=0);
    }

    #[test]
    fn web_tiles_equal_app_tiles_synthetic() {
        // not multiples of 256/512, exact multiples, one-pixel overhangs, thin strips, tiny
        for (w, h) in [(1000, 700), (1300, 1100), (1025, 513), (1024, 512), (2048, 1536), (513, 257), (3000, 5), (7, 2600), (300, 200), (1, 1)] {
            let n = check_parity(&Noise(SourceInfo::basic("noise", w, h)));
            assert!(n >= dz_max_level(w, h) as u64 + 1);
        }
    }

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("sv-web-test-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d.join(name)
    }

    fn noise_png(name: &str, w: u32, h: u32) -> std::path::PathBuf {
        let p = tmp(name);
        RgbImage::from_fn(w, h, |x, y| px(0, x, y)).save(&p).unwrap();
        p
    }

    #[test]
    fn web_tiles_equal_app_tiles_plain_image() {
        // through the real backend the app opens (open_source → plain), with downscaled levels
        let p = noise_png("parity.png", 1300, 777);
        let src = open_source(p.to_str().unwrap(), 0).unwrap();
        assert!(check_parity(&*src) > 4);
        // full resolution web tiles are the image itself
        let img = image::open(&p).unwrap().to_rgb8();
        let max = dz_max_level(1300, 777);
        let t = web_tile(&*src, max, 2, 1).unwrap();
        assert_eq!(t.dimensions(), (1300 - 1024, 777 - 512));
        for (i, j, q) in t.enumerate_pixels() {
            assert_eq!(q, img.get_pixel(1024 + i, 512 + j));
        }
    }

    #[test]
    fn export_writes_tiles_info_and_catalog() {
        let (w, h) = (1100u32, 600u32);
        let p = noise_png("Export me (1).png", w, h);
        let out = tmp("out");
        let _ = std::fs::remove_dir_all(&out);
        let s = slug(p.to_str().unwrap());
        assert_eq!(s, "Export-me--1-");
        let dir = out.join("slides").join(&s);
        let v = export_slide(p.to_str().unwrap(), &dir, 3).unwrap();
        let max = dz_max_level(w as i64, h as i64);
        let expect: u64 = web_levels(w as i64, h as i64)
            .map(|l| {
                let (c, r) = web_grid(w as i64, h as i64, l);
                c as u64 * r as u64
            })
            .sum();
        // info.json on disk is what export_slide returned
        let disk: Value = serde_json::from_slice(&std::fs::read(dir.join("info.json")).unwrap()).unwrap();
        assert_eq!(disk, v);
        assert_eq!(v["tileSize"], 512);
        assert_eq!(v["maxLevel"], max);
        assert_eq!(v["tileFormat"], "jpg");
        assert_eq!(v["tiles"], expect);
        assert_eq!(v["width"], w);
        assert_eq!(v["height"], h);
        assert_eq!(v["name"], "Export me (1).png");
        assert!(v["bytes"].as_u64().unwrap() > 0);
        assert!(dir.join("thumb.jpg").is_file());
        // exactly the grid's files, level by level, at the right sizes
        let mut on_disk = 0u64;
        for l in web_levels(w as i64, h as i64) {
            let (c, r) = web_grid(w as i64, h as i64, l);
            let (lw, lh, _) = dz_level_size(w as i64, h as i64, l);
            let files = std::fs::read_dir(dir.join(l.to_string())).unwrap().count() as u64;
            assert_eq!(files, c as u64 * r as u64, "level {l}");
            on_disk += files;
            let last = image::open(dir.join(l.to_string()).join(format!("{}_{}.jpg", c - 1, r - 1))).unwrap();
            assert_eq!((last.width(), last.height()), (lw - (c - 1) * WEB_TILE, lh - (r - 1) * WEB_TILE), "level {l}");
        }
        assert_eq!(on_disk, expect);
        assert!(!dir.join((max + 1).to_string()).exists());
        let assoc: Vec<_> = v["associatedFiles"].as_array().unwrap().iter().map(|a| a["file"].as_str().unwrap().to_string()).collect();
        for f in &assoc {
            assert!(dir.join(f).is_file(), "{f}");
        }
        let e = catalog_entry(&s, &v);
        assert_eq!(e["slug"], s.as_str());
        assert_eq!(e["tiles"], expect);
        assert_eq!(e["width"], w);
        let c = catalog(vec![e.clone()], v["bytes"].as_u64().unwrap());
        assert_eq!(c["tileSize"], 512);
        assert_eq!(c["slides"], json!([e]));
        assert_eq!(c["bytes"], v["bytes"]);
        let _ = std::fs::remove_dir_all(&out);
    }

    #[test]
    fn slugs() {
        assert_eq!(slug("/a/b/VMS 104.ndpi"), "VMS-104");
        assert_eq!(slug("/a/b/Ünïcode.svs"), "-n-code");
        assert_eq!(safe(""), "slide");
        assert_eq!(safe("macro image"), "macro-image");
    }
}
