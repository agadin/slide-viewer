//! Aperio `.svs` without OpenSlide. Used where OpenSlide can't be loaded (iOS); the desktop keeps
//! OpenSlide first (`backends_for`). Owner: formats builder.
//!
//! An SVS is a tiled TIFF (classic or BigTIFF): the first
//! directory is full resolution, with an ImageDescription that starts "Aperio" and holds `MPP = …` and
//! `AppMag = …`. Further tiled directories are the lower levels; stripped ones are the thumbnail, label
//! and macro (skipped here). Tiles are JPEG with shared tables (TIFF tag 347), as YCbCr or as RGB
//! (photometric 2, which needs telling the JPEG decoder not to convert), or JPEG 2000 (compression
//! 33003 = YCbCr, 33005 = RGB; the decoder undoes the YCbCr transform itself).
//!
//! Matches OpenSlide on the same regions (CMU-1-Small-Region.svs identical, JPEG 2000 within 1 level
//! on average). Not read yet: the thumbnail, label and macro images.

use std::sync::{Arc, Mutex};

use image::{imageops::FilterType, Rgb, RgbImage};

use super::bif::{merge_jpeg_tables, read_vec, Tiff};
use super::cache::Lru;
use super::{dz_tile_rect, LevelInfo, SlideSource, SourceInfo, MAX_STITCH_PIXELS};

/// Decoded native tiles kept per slide (on top of the Deep-Zoom tile cache every source gets).
const TILE_CACHE_BYTES: usize = 64 << 20;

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
    info: SourceInfo,
    levels: Vec<Level>,
    pub width: u32,
    pub height: u32,
    pub mpp: Option<f64>,
    pub app_mag: Option<f64>,
    pub description: String,
    cache: Mutex<Lru<(usize, u32, u32), Arc<RgbImage>>>,
}

pub fn desc_field(desc: &str, key: &str) -> Option<f64> {
    desc.split('|').find_map(|part| {
        let (k, v) = part.split_once('=')?;
        (k.trim() == key).then(|| v.trim().parse().ok()).flatten()
    })
}

impl SvsSource {
    pub fn open(path: &str) -> Result<SvsSource, String> {
        Self::open_with_cache(path, TILE_CACHE_BYTES)
    }

    pub fn open_with_cache(path: &str, cache_bytes: usize) -> Result<SvsSource, String> {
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
            // as OpenSlide: the mean of the two axes' ratios (so the same level is picked and read
            // at the same scale)
            l.ds = (width as f64 / l.width as f64 + height as f64 / l.height as f64) / 2.0;
        }
        let mpp = desc_field(&description, "MPP").filter(|m| *m > 0.0 && *m <= super::plain::MAX_PLAUSIBLE_MPP);
        let mut info = SourceInfo::basic("svs", width as i64, height as i64);
        info.vendor = Some("aperio".into());
        if let Some(m) = mpp {
            (info.mpp_x, info.mpp_y, info.calibrated) = (m, m, true);
        }
        info.levels = levels.iter().map(|l| LevelInfo { width: l.width as i64, height: l.height as i64, downsample: l.ds }).collect();
        Ok(SvsSource {
            info,
            mpp,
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

    fn native_tile(&self, li: usize, tx: u32, ty: u32) -> Result<Arc<RgbImage>, String> {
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
        // the rectangle in this level's pixels, as OpenSlide reads it: ceil(w / ds) pixels from x / ds.
        // OpenSlide draws the level at that fractional position (1023.9 for 4096 at ds 4.0004), so the
        // nearest pixel matches it, where floor shifts the image by a pixel (mean difference 2.5 at 8×).
        // Past the level's edge stays white.
        let lx0 = ((x as f64 / l.ds).round().max(0.0) as u32).min(l.width);
        let ly0 = ((y as f64 / l.ds).round().max(0.0) as u32).min(l.height);
        let lw = (w as f64 / l.ds).ceil().max(1.0) as u32;
        let lh = (h as f64 / l.ds).ceil().max(1.0) as u32;
        if lw as u64 * lh as u64 > MAX_STITCH_PIXELS {
            return Err("region too large".into());
        }
        let mut out = RgbImage::from_pixel(lw, lh, Rgb([255, 255, 255]));
        let (lx1, ly1) = ((lx0 + lw).min(l.width), (ly0 + lh).min(l.height));
        for ty in ly0 / l.tile_h..ly1.div_ceil(l.tile_h) {
            for tx in lx0 / l.tile_w..lx1.div_ceil(l.tile_w) {
                let t = self.native_tile(li, tx, ty)?;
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

impl SlideSource for SvsSource {
    fn info(&self) -> &SourceInfo {
        &self.info
    }

    fn tile(&self, level: u32, x: u32, y: u32, _z: u32) -> Result<RgbImage, String> {
        let (fx, fy, fw, fh, tw, th) = dz_tile_rect(self.info.width, self.info.height, level, x, y)?;
        SvsSource::region(self, fx, fy, fw, fh, tw, th)
    }

    fn region(&self, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32, _z: u32) -> Result<RgbImage, String> {
        SvsSource::region(self, x, y, w, h, out_w, out_h)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn description_fields() {
        let d = "Aperio Image Library v10.0.51\r\n46920x33014 [0,100 46000x32914] (256x256) JPEG/RGB Q=30|AppMag = 20|StripeWidth = 2040|MPP = 0.4990|Left = 25.691574";
        assert_eq!(desc_field(d, "AppMag"), Some(20.0));
        assert_eq!(desc_field(d, "MPP"), Some(0.499));
        assert_eq!(desc_field(d, "Left"), Some(25.691574));
        assert_eq!(desc_field(d, "Missing"), None);
    }

    #[test]
    fn rgb_marker() {
        let j = mark_rgb(&[0xFF, 0xD8, 0xFF, 0xDB, 1, 2]);
        assert_eq!(&j[..4], &[0xFF, 0xD8, 0xFF, 0xEE]);
        assert_eq!(&j[6..11], b"Adobe");
        assert_eq!(j[17], 0, "transform 0: the components are R, G, B");
        assert_eq!(&j[18..], &[0xFF, 0xDB, 1, 2]);
        assert_eq!(mark_rgb(&[1, 2, 3]), vec![1, 2, 3], "not a JPEG: unchanged");
    }

    /// A small synthetic Aperio-style tiled TIFF (one level, JPEG tiles without shared tables).
    fn write_svs(path: &std::path::Path, w: u32, h: u32, tile: u32, desc: &str) -> RgbImage {
        let img = RgbImage::from_fn(w, h, |x, y| image::Rgb([(x * 3) as u8, (y * 5) as u8, ((x + y) * 2) as u8]));
        let (across, down) = (w.div_ceil(tile), h.div_ceil(tile));
        let mut tiles = Vec::new();
        for ty in 0..down {
            for tx in 0..across {
                let t = RgbImage::from_fn(tile, tile, |x, y| *img.get_pixel_checked(tx * tile + x, ty * tile + y).unwrap_or(&image::Rgb([255, 255, 255])));
                let mut j = Vec::new();
                image::codecs::jpeg::JpegEncoder::new_with_quality(&mut j, 100).encode(t.as_raw(), tile, tile, image::ExtendedColorType::Rgb8).unwrap();
                tiles.push(j);
            }
        }
        // layout: header, description, tile data, offsets, counts, IFD
        let mut f: Vec<u8> = b"II*\0\0\0\0\0".to_vec();
        let desc_off = f.len() as u32;
        f.extend_from_slice(desc.as_bytes());
        f.push(0);
        let mut offs = Vec::new();
        for t in &tiles {
            offs.push(f.len() as u32);
            f.extend_from_slice(t);
        }
        let offs_at = f.len() as u32;
        offs.iter().for_each(|o| f.extend_from_slice(&o.to_le_bytes()));
        let counts_at = f.len() as u32;
        tiles.iter().for_each(|t| f.extend_from_slice(&(t.len() as u32).to_le_bytes()));
        let ifd = f.len() as u32;
        f[4..8].copy_from_slice(&ifd.to_le_bytes());
        let n = tiles.len() as u32;
        let entries: [(u16, u16, u32, u32); 9] = [
            (256, 4, 1, w),
            (257, 4, 1, h),
            (259, 3, 1, 7),
            (262, 3, 1, 6),
            (270, 2, desc.len() as u32 + 1, desc_off),
            (322, 3, 1, tile),
            (323, 3, 1, tile),
            (324, 4, n, if n == 1 { offs[0] } else { offs_at }),
            (325, 4, n, if n == 1 { tiles[0].len() as u32 } else { counts_at }),
        ];
        f.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        for (tag, ty, count, v) in entries {
            f.extend_from_slice(&tag.to_le_bytes());
            f.extend_from_slice(&ty.to_le_bytes());
            f.extend_from_slice(&count.to_le_bytes());
            f.extend_from_slice(&v.to_le_bytes());
        }
        f.extend_from_slice(&0u32.to_le_bytes());
        std::fs::write(path, f).unwrap();
        img
    }

    #[test]
    fn synthetic_svs_reads_back() {
        let dir = std::env::temp_dir().join(format!("svs-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("t.svs");
        let img = write_svs(&p, 80, 48, 32, "Aperio Image Library test|AppMag = 40|MPP = 0.2500");
        let s = SvsSource::open(p.to_str().unwrap()).unwrap();
        let i = s.info();
        assert_eq!((i.width, i.height, i.format.as_str(), i.vendor.as_deref()), (80, 48, "svs", Some("aperio")));
        assert_eq!((i.mpp_x, i.mpp_y, i.calibrated), (0.25, 0.25, true));
        assert_eq!(s.app_mag, Some(40.0));
        // a region across four tiles, at full resolution, matches the source within JPEG error
        let r = SlideSource::region(&s, 20, 10, 40, 30, 40, 30, 0).unwrap();
        let want = image::imageops::crop_imm(&img, 20, 10, 40, 30).to_image();
        let mean = r.as_raw().iter().zip(want.as_raw()).map(|(a, b)| a.abs_diff(*b) as f64).sum::<f64>() / r.as_raw().len() as f64;
        assert!(mean < 2.0, "mean {mean}");
        // Deep-Zoom tile 0,0 of the top level is the whole image
        let max = crate::source::dz_max_level(80, 48);
        assert_eq!(s.tile(max, 0, 0, 0).unwrap().dimensions(), (80, 48));
        // not Aperio: refused
        let q = dir.join("u.svs");
        write_svs(&q, 32, 32, 32, "ImageJ=1.5");
        assert!(SvsSource::open(q.to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
