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
//! The conversion lives in `app_lib::web`, where it is unit-tested. Levels are the app's
//! Deep-Zoom levels (`dz_max_level` is full resolution); a 512 px tile (x, y) is the app's 256 px tiles (2x..2x+1, 2y..2y+1) of the same level stitched together.
//! Only series 0, focal plane 0 and time point 0 are exported.
//!
//! `--budget-gb` (decimal GB, default 33) caps the total: a slide that takes the total over it is
//! removed and the run stops. Rerunning skips complete slides, so a stopped run resumes.
use std::path::PathBuf;
use std::time::Instant;

use app_lib::web::{catalog, catalog_entry, export_slide, slug, write};
use serde_json::Value;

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
    let mut entries = vec![];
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
                match export_slide(path, &dir, threads) {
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
        entries.push(catalog_entry(&s, &v));
    }
    let cat = catalog(entries, used);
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
