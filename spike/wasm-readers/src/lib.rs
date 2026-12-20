//! Spike: the desktop slide readers in the browser, for the iPad test page (see README.md).
//! build.rs copies app/src-tauri/src/source + slide.rs into gen/ with the browser changes.

pub mod vfs;
#[path = "../gen/slide.rs"]
#[allow(dead_code, unused)]
pub mod slide;
#[path = "../gen/source/mod.rs"]
#[allow(dead_code, unused)]
pub mod source;
pub mod svs;
#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
mod abi;

use image::RgbImage;

/// The two formats the iPad test reads.
pub enum Slide {
    Ndpi(source::ndpi::NdpiZStack),
    Svs(svs::SvsSource),
}

impl Slide {
    /// `kind`: "ndpi" or "svs"; anything else tries both.
    pub fn open(path: &str, kind: &str, cache_bytes: usize) -> Result<Slide, String> {
        let ndpi = || match source::ndpi::NdpiZStack::open(path, 0, 0) {
            Ok(Some(z)) => Ok(Slide::Ndpi(z)),
            Ok(None) => Err("NDPI layout this reader doesn't handle yet (e.g. a file over 4 GB)".to_string()),
            Err(e) => Err(format!("NDPI: {e}")),
        };
        let svs = || svs::SvsSource::open(path, cache_bytes).map(Slide::Svs).map_err(|e| format!("SVS: {e}"));
        match kind {
            "ndpi" => ndpi(),
            "svs" => svs(),
            _ => svs().or_else(|a| ndpi().map_err(|b| format!("{a}; {b}"))),
        }
    }

    pub fn size(&self) -> (u32, u32) {
        match self {
            Slide::Ndpi(z) => z.size(),
            Slide::Svs(s) => (s.width, s.height),
        }
    }

    pub fn region(&self, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32) -> Result<RgbImage, String> {
        match self {
            Slide::Ndpi(z) => z.region(0, x, y, w, h, out_w, out_h),
            Slide::Svs(s) => s.region(x, y, w, h, out_w, out_h),
        }
    }

    /// One Deep-Zoom tile (OpenSeadragon's levels, 256 px, no overlap).
    pub fn dz_tile(&self, level: u32, tx: u32, ty: u32) -> Result<RgbImage, String> {
        let (w, h) = self.size();
        let (x, y, rw, rh, ow, oh) = source::dz_tile_rect(w as i64, h as i64, level, tx, ty)?;
        self.region(x, y, rw, rh, ow, oh)
    }

    /// What the page shows about the file, as JSON.
    pub fn info_json(&self) -> String {
        let (w, h) = self.size();
        let (format, extra) = match self {
            Slide::Ndpi(z) => ("NDPI".to_string(), serde_json::json!({ "focalPlanesNm": z.offsets_nm() })),
            Slide::Svs(s) => (
                "SVS".to_string(),
                serde_json::json!({ "mpp": s.mpp, "appMag": s.app_mag, "levels": s.level_count(), "tiles": s.tile_format() }),
            ),
        };
        serde_json::json!({ "format": format, "width": w, "height": h, "maxLevel": source::dz_max_level(w as i64, h as i64), "extra": extra })
            .to_string()
    }
}
