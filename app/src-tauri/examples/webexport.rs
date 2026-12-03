//! Convert slides to static tiles for the web demo (issue #4):
//!   cargo run --release --example webexport -- <out-dir> [--budget-gb N] [--threads N] <slide>...
//!
//! Writes, per slide (in the order given):
//!   <out>/slides/<slug>/<level>/<x>_<y>.jpg   512 px Deep-Zoom tiles, JPEG quality 85 (the app's)
//!   <out>/slides/<slug>/thumb.jpg             what the folder browser shows (256 px)
//!   <out>/slides/<slug>/assoc/<name>.jpg      associated images (label, macro, …)
//!   <out>/slides/<slug>/info.json             written last: a slide with one is complete
//! and <out>/catalog.json listing every complete slide.
//!
//! Levels are the app's Deep-Zoom levels (`dz_max_level` is full resolution); a 512 px tile
//! (x, y) is the app's 256 px tiles (2x..2x+1, 2y..2y+1) of the same level stitched together.
//! Only series 0, focal plane 0 and time point 0 are exported.
//!
//! `--budget-gb` (decimal GB, default 33) caps the total: a slide that takes the total over it is
//! removed and the run stops. Rerunning skips complete slides, so a stopped run resumes.
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

use app_lib::scan::render_thumbnail;
use app_lib::source::{dz_level_size, dz_max_level, encode_jpeg, open_source, SlideSource, TILE_SIZE};
use image::RgbImage;
use serde_json::{json, Value};

const WEB_TILE: u32 = 512;
const QUALITY: u8 = 85;
const SUB: u32 = WEB_TILE / TILE_SIZE;

/// File-name stem made safe for a URL path segment.
fn slug(path: &str) -> String {
    safe(&Path::new(path).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default())
}

fn safe(name: &str) -> String {
    let s: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' }).collect();
    if s.is_empty() { "slide".into() } else { s }
}

/// One 512 px tile of Deep-Zoom `level`, stitched from the source's 256 px tiles.
fn web_tile(src: &dyn SlideSource, level: u32, x: u32, y: u32) -> Result<RgbImage, String> {
    let i = src.info();
    let (lw, lh, _) = dz_level_size(i.width, i.height, level);
    let (x0, y0) = (x * WEB_TILE, y * WEB_TILE);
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

fn dir_bytes(p: &Path) -> u64 {
    let Ok(rd) = std::fs::read_dir(p) else { return 0 };
    rd.flatten()
        .map(|e| match e.file_type() {
            Ok(t) if t.is_dir() => dir_bytes(&e.path()),
            _ => e.metadata().map(|m| m.len()).unwrap_or(0),
        })
        .sum()
}

fn write(p: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::write(p, bytes).map_err(|e| format!("{}: {e}", p.display()))
}

/// Convert one slide into `dir`; returns its info.json value.
fn convert(path: &str, dir: &Path, threads: usize) -> Result<Value, String> {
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
    for level in 0..=max {
        let (lw, lh, _) = dz_level_size(info.width, info.height, level);
        let (cols, rows) = (lw.div_ceil(WEB_TILE), lh.div_ceil(WEB_TILE));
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

fn catalog_entry(slug: &str, v: &Value) -> Value {
    let keep = ["name", "width", "height", "mppX", "mppY", "calibrated", "vendor", "tiles", "bytes"];
    let mut e = json!({ "slug": slug });
    for k in keep {
        e[k] = v[k].clone();
    }
    e
}

fn run() -> Result<(), String> {
    let mut args = std::env::args().skip(1);
    let out = PathBuf::from(args.next().ok_or("usage: webexport <out-dir> [--budget-gb N] [--threads N] <slide>...")?);
    let (mut budget_gb, mut threads, mut slides) = (33.0f64, std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4), vec![]);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--budget-gb" => budget_gb = args.next().and_then(|v| v.parse().ok()).ok_or("--budget-gb needs a number")?,
            "--threads" => threads = args.next().and_then(|v| v.parse().ok()).ok_or("--threads needs a number")?,
            _ => slides.push(a),
        }
    }
    let budget = (budget_gb * 1e9) as u64;
    let mut used = 0u64;
    let mut catalog = vec![];
    let mut seen = std::collections::HashSet::new();
    for path in &slides {
        let mut s = slug(path);
        let base = s.clone();
        let mut n = 2;
        while !seen.insert(s.clone()) {
            s = format!("{base}-{n}");
            n += 1;
        }
        let dir = out.join("slides").join(&s);
        let done = std::fs::read(dir.join("info.json")).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok());
        let (v, how) = match done {
            Some(v) => (v, "already done".to_string()),
            None => {
                let _ = std::fs::remove_dir_all(&dir); // a partial earlier attempt
                let t = Instant::now();
                println!("{s}: converting {path}");
                match convert(path, &dir, threads) {
                    Ok(v) => (v, format!("{:.0} s", t.elapsed().as_secs_f64())),
                    Err(e) => {
                        eprintln!("{s}: FAILED: {e}");
                        let _ = std::fs::remove_dir_all(&dir);
                        continue;
                    }
                }
            }
        };
        let b = v["bytes"].as_u64().unwrap_or(0);
        if used + b > budget {
            println!("{s}: {:.2} GB would take the total over {budget_gb} GB; removed, stopping", b as f64 / 1e9);
            let _ = std::fs::remove_dir_all(&dir);
            break;
        }
        used += b;
        println!("{s}: {:.2} GB, {} tiles ({how}); total {:.2} GB", b as f64 / 1e9, v["tiles"], used as f64 / 1e9);
        catalog.push(catalog_entry(&s, &v));
    }
    let cat = json!({ "tileSize": WEB_TILE, "bytes": used, "slides": catalog });
    std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    write(&out.join("catalog.json"), serde_json::to_string_pretty(&cat).unwrap().as_bytes())?;
    println!("catalog.json: {} slides, {:.2} GB", cat["slides"].as_array().unwrap().len(), used as f64 / 1e9);
    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("{e}");
        std::process::exit(1);
    }
}
