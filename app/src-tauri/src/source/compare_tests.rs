//! The pure-Rust NDPI and SVS readers (used on iOS) against OpenSlide on real slides: the same size,
//! calibration and Hamamatsu offsets (so .ndpa positions land in the same place), and Deep-Zoom tiles
//! with a mean difference under 1 at every level checked. Read-only; slides that aren't present are
//! skipped. `cargo test --lib compare_tests -- --ignored --nocapture`, with `COMPARE_SLIDES` (paths
//! separated by `:`) to check others than the defaults.

use super::{dz_max_level, dz_level_size, open_with, Backend, TILE_SIZE};

fn default_slides() -> Vec<String> {
    // test-data/ is gitignored, so a worktree has none: then the main checkout's
    let here = concat!(env!("CARGO_MANIFEST_DIR"), "/../../test-data/formats");
    let root = if std::path::Path::new(here).exists() { here } else { "/Users/alexandergadin/vscode/slide-viewer/test-data/formats" };
    let msg = "/Users/alexandergadin/vscode/micro-speed-grader/images";
    vec![
        format!("{root}/Aperio__CMU-1-Small-Region.svs"),
        format!("{root}/Aperio__JP2K-33003-1.svs"),
        format!("{msg}/VMS104.ndpi"),
        format!("{msg}/VMS469.ndpi"),
    ]
}

fn mean_diff(a: &image::RgbImage, b: &image::RgbImage) -> f64 {
    assert_eq!(a.dimensions(), b.dimensions());
    a.as_raw().iter().zip(b.as_raw()).map(|(p, q)| p.abs_diff(*q) as f64).sum::<f64>() / a.as_raw().len().max(1) as f64
}

#[test]
#[ignore]
fn pure_readers_match_openslide() {
    let slides: Vec<String> = match std::env::var("COMPARE_SLIDES") {
        Ok(v) => v.split(':').map(String::from).collect(),
        Err(_) => default_slides(),
    };
    let mut checked = 0;
    for p in &slides {
        if !std::path::Path::new(p).exists() {
            eprintln!("skipping: {p} not present");
            continue;
        }
        let backend = if p.to_lowercase().ends_with(".svs") { Backend::Svs } else { Backend::Ndpi };
        let mine = open_with(p, 0, backend).unwrap_or_else(|e| panic!("{p}: {e}"));
        let os = open_with(p, 0, Backend::OpenSlide).unwrap();
        let (a, b) = (mine.info(), os.info());
        assert_eq!((a.width, a.height), (b.width, b.height), "{p}: size");
        assert_eq!(a.calibrated, b.calibrated, "{p}: calibrated");
        assert!((a.mpp_x - b.mpp_x).abs() < 1e-9 && (a.mpp_y - b.mpp_y).abs() < 1e-9, "{p}: mpp {} {} vs {} {}", a.mpp_x, a.mpp_y, b.mpp_x, b.mpp_y);
        assert_eq!((a.x_offset_nm, a.y_offset_nm), (b.x_offset_nm, b.y_offset_nm), "{p}: offsets from the slide centre");
        assert_eq!(a.vendor, b.vendor, "{p}: vendor");
        assert_eq!(a.z_planes.len(), b.z_planes.len(), "{p}: focal planes");

        // full resolution, two levels below and the whole-slide level: a 4 × 4 grid of tiles each
        let max = dz_max_level(a.width, a.height);
        let mut worst = 0.0f64;
        for level in [max, max - 1, max - 3, max.saturating_sub(8)] {
            let (lw, lh, _) = dz_level_size(a.width, a.height, level);
            let (across, down) = (lw.div_ceil(TILE_SIZE), lh.div_ceil(TILE_SIZE));
            let (mut sum, mut n) = (0.0, 0);
            for gy in 0..4 {
                for gx in 0..4 {
                    let (tx, ty) = (((across - 1) * (2 * gx + 1)) / 8, ((down - 1) * (2 * gy + 1)) / 8);
                    let (x, y) = (mine.tile(level, tx, ty, 0).unwrap(), os.tile(level, tx, ty, 0).unwrap());
                    sum += mean_diff(&x, &y);
                    n += 1;
                }
            }
            let m = sum / n as f64;
            eprintln!("{p}: level {level}/{max}: mean difference {m:.3} over {n} tiles");
            worst = worst.max(m);
        }
        let ov = mean_diff(&mine.overview(512, 0).unwrap(), &os.overview(512, 0).unwrap());
        eprintln!("{p}: overview 512 px: mean difference {ov:.3}");
        assert!(worst < 1.0 && ov < 1.0, "{p}: mean difference {worst:.3} (tiles) / {ov:.3} (overview)");
        checked += 1;
    }
    eprintln!("{checked} slides matched OpenSlide");
}
