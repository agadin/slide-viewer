//! Aperio `.svs` without OpenSlide (spike). An SVS is a tiled TIFF (classic or BigTIFF): the first
//! directory is full resolution, with an ImageDescription that starts "Aperio" and holds `MPP = …` and
//! `AppMag = …`. Further tiled directories are the lower levels; stripped ones are the thumbnail, label
//! and macro (skipped here). Tiles are JPEG with shared tables (TIFF tag 347), as YCbCr or as RGB
//! (photometric 2, which needs telling the JPEG decoder not to convert), or JPEG 2000 (compression
//! 33003 = YCbCr, 33005 = RGB; the decoder undoes the YCbCr transform itself).

use std::sync::{Arc, Mutex};

use image::{imageops::FilterType, Rgb, RgbImage};

use crate::source::bif::{merge_jpeg_tables, read_vec, Tiff};
use crate::source::cache::Lru;
use crate::source::MAX_STITCH_PIXELS;

const TAG_DESCRIPTION: u16 = 270;
const TAG_WIDTH: u16 = 256;
const TAG_HEIGHT: u16 = 257;
const TAG_COMPRESSION: u16 = 259;
const TAG_PHOTOMETRIC: u16 = 262;
const TAG_TILE_WIDTH: u16 = 322;
const TAG_TILE_LENGTH: u16 = 323;
const TAG_TILE_OFFSETS: u16 = 324;
const TAG_TILE_COUNTS: u16 = 325;
const TAG_JPEG_TABLES: u16 = 347;

struct Level {
    width: u32,
    height: u32,
    tile_w: u32,
    tile_h: u32,
    across: u32,
    offsets: Vec<u64>,
    counts: Vec<u64>,
    tables: Option<Vec<u8>>,
    compression: u64,
    photometric: u64,
    /// full-resolution pixels per pixel of this level
    ds: f64,
}

pub struct SvsSource {
    tiff: Tiff,
    levels: Vec<Level>,
    pub width: u32,
    pub height: u32,
    pub mpp: Option<f64>,
    pub app_mag: Option<f64>,
    pub description: String,
    cache: Mutex<Lru<(usize, u32, u32), Arc<RgbImage>>>,
}

fn desc_field(desc: &str, key: &str) -> Option<f64> {
    desc.split('|').find_map(|part| {
        let (k, v) = part.split_once('=')?;
        (k.trim() == key).then(|| v.trim().parse().ok()).flatten()
    })
}

impl SvsSource {
    pub fn open(path: &str, cache_bytes: usize) -> Result<SvsSource, String> {
        let tiff = Tiff::open(path)?;
        let description = tiff.text(0, TAG_DESCRIPTION).unwrap_or_default();
        if !description.starts_with("Aperio") {
            return Err("not an Aperio SVS (ImageDescription doesn't start with \"Aperio\")".into());
        }
        let mut levels = Vec::new();
        for i in 0..tiff.ifds.len() {
            let (Some(tw), Some(th)) = (tiff.uint(i, TAG_TILE_WIDTH), tiff.uint(i, TAG_TILE_LENGTH)) else {
                continue; // stripped: thumbnail, label, macro
            };
            let (Some(w), Some(h)) = (tiff.uint(i, TAG_WIDTH), tiff.uint(i, TAG_HEIGHT)) else { continue };
            let compression = tiff.uint(i, TAG_COMPRESSION).unwrap_or(1);
            if !matches!(compression, 7 | 33003 | 33005) {
                return Err(format!("SVS tiles with TIFF compression {compression} aren't handled"));
            }
            let offsets = tiff.uints(i, TAG_TILE_OFFSETS).ok_or("SVS level without tile offsets")?;
            let counts = tiff.uints(i, TAG_TILE_COUNTS).ok_or("SVS level without tile byte counts")?;
            let across = (w as u32).div_ceil(tw as u32);
            let down = (h as u32).div_ceil(th as u32);
            if offsets.len() < (across * down) as usize || counts.len() < offsets.len() {
                return Err("SVS level with too few tiles".into());
            }
            levels.push(Level {
                width: w as u32,
                height: h as u32,
                tile_w: tw as u32,
                tile_h: th as u32,
                across,
                offsets,
                counts,
                tables: tiff.bytes(i, TAG_JPEG_TABLES),
                compression,
                photometric: tiff.uint(i, TAG_PHOTOMETRIC).unwrap_or(6),
                ds: 1.0,
            });
        }
        if levels.is_empty() {
            return Err("SVS without tiled levels".into());
        }
        levels.sort_by(|a, b| b.width.cmp(&a.width));
        let (width, height) = (levels[0].width, levels[0].height);
        for l in levels.iter_mut() {
            l.ds = width as f64 / l.width as f64;
        }
        Ok(SvsSource {
            mpp: desc_field(&description, "MPP"),
            app_mag: desc_field(&description, "AppMag"),
            description,
            tiff,
            levels,
            width,
            height,
            cache: Mutex::new(Lru::new(cache_bytes)),
        })
    }

    pub fn level_count(&self) -> usize {
        self.levels.len()
    }

    /// e.g. "JPEG YCbCr" / "JPEG RGB" / "JPEG 2000 YCbCr"
    pub fn tile_format(&self) -> String {
        let l = &self.levels[0];
        let c = if l.compression == 7 { "JPEG" } else { "JPEG 2000" };
        let p = if l.compression == 33003 || (l.compression == 7 && l.photometric == 6) { "YCbCr" } else { "RGB" };
        format!("{c} {p}, {}×{} tiles", l.tile_w, l.tile_h)
    }

    fn tile(&self, li: usize, tx: u32, ty: u32) -> Result<Arc<RgbImage>, String> {
        if let Some(t) = self.cache.lock().unwrap().get(&(li, tx, ty)) {
            return Ok(t);
        }
        let l = &self.levels[li];
        let i = (ty * l.across + tx) as usize;
        let (off, len) = (l.offsets[i], l.counts[i] as usize);
        let img = if len == 0 {
            RgbImage::from_pixel(l.tile_w, l.tile_h, Rgb([255, 255, 255])) // never scanned
        } else {
            let raw = read_vec(&self.tiff.file, off, len)?;
            match l.compression {
                7 => {
                    let mut jpeg = match &l.tables {
                        Some(t) => merge_jpeg_tables(t, &raw),
                        None => raw,
                    };
                    if l.photometric == 2 {
                        jpeg = mark_rgb(&jpeg);
                    }
                    image::load_from_memory_with_format(&jpeg, image::ImageFormat::Jpeg)
                        .map_err(|e| format!("SVS JPEG tile: {e}"))?
                        .to_rgb8()
                }
                // 33003 (YCbCr) too: the JPEG 2000 decoder applies the codestream's colour transform
                // itself, so converting again turns white magenta (checked on JP2K-33003-1.svs)
                _ => crate::source::vsi::decode_j2k(&raw)?,
            }
        };
        let img = Arc::new(img);
        let cost = img.as_raw().len();
        self.cache.lock().unwrap().put((li, tx, ty), img.clone(), cost);
        Ok(img)
    }

    /// The full-resolution rectangle (x, y, w, h) scaled to out_w × out_h, read from the coarsest
    /// level that still has enough pixels.
    pub fn region(&self, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32) -> Result<RgbImage, String> {
        if w <= 0 || h <= 0 || out_w == 0 || out_h == 0 {
            return Err("empty region".into());
        }
        let want = (w as f64 / out_w as f64).min(h as f64 / out_h as f64);
        let li = self.levels.iter().enumerate().filter(|(_, l)| l.ds <= want * 1.0001).map(|(i, _)| i).last().unwrap_or(0);
        let l = &self.levels[li];
        // the rectangle in this level's pixels, clamped to the level
        let lx0 = ((x as f64 / l.ds).floor().max(0.0) as u32).min(l.width);
        let ly0 = ((y as f64 / l.ds).floor().max(0.0) as u32).min(l.height);
        let lx1 = (((x + w) as f64 / l.ds).ceil().max(0.0) as u32).min(l.width);
        let ly1 = (((y + h) as f64 / l.ds).ceil().max(0.0) as u32).min(l.height);
        let (lw, lh) = (lx1.saturating_sub(lx0).max(1), ly1.saturating_sub(ly0).max(1));
        if lw as u64 * lh as u64 > MAX_STITCH_PIXELS {
            return Err("region too large".into());
        }
        let mut out = RgbImage::from_pixel(lw, lh, Rgb([255, 255, 255]));
        for ty in ly0 / l.tile_h..=(ly0 + lh - 1) / l.tile_h {
            for tx in lx0 / l.tile_w..=(lx0 + lw - 1) / l.tile_w {
                let t = self.tile(li, tx, ty)?;
                image::imageops::overlay(&mut out, &*t, (tx * l.tile_w) as i64 - lx0 as i64, (ty * l.tile_h) as i64 - ly0 as i64);
            }
        }
        if (lw, lh) == (out_w, out_h) {
            return Ok(out);
        }
        Ok(image::imageops::resize(&out, out_w, out_h, FilterType::Triangle))
    }
}

/// Aperio RGB JPEG tiles: add an Adobe APP14 marker with transform 0 after SOI, which tells the
/// decoder the three components are already R, G, B (libjpeg needs the same hint in OpenSlide).
fn mark_rgb(jpeg: &[u8]) -> Vec<u8> {
    if !jpeg.starts_with(&[0xFF, 0xD8]) {
        return jpeg.to_vec();
    }
    const APP14: [u8; 16] = [0xFF, 0xEE, 0x00, 0x0E, b'A', b'd', b'o', b'b', b'e', 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x00];
    let mut v = Vec::with_capacity(jpeg.len() + APP14.len());
    v.extend_from_slice(&jpeg[..2]);
    v.extend_from_slice(&APP14);
    v.extend_from_slice(&jpeg[2..]);
    v
}
