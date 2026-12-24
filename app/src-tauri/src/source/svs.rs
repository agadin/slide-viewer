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
            // a damaged file: zero would divide by zero below, and a crash closes the app
            if [w, h, tw, th].iter().any(|v| !(1..=u32::MAX as u64).contains(v)) || tw.saturating_mul(th) > MAX_STITCH_PIXELS {
                return Err("SVS level of impossible size".into());
            }
            let compression = tiff.uint(i, TAG_COMPRESSION).unwrap_or(1);
            if !matches!(compression, 7 | 33003 | 33005) {
                return Err(format!("SVS tiles with TIFF compression {compression} aren't handled"));
            }
            let offsets = tiff.uints(i, TAG_TILE_OFFSETS).ok_or("SVS level without tile offsets")?;
            let counts = tiff.uints(i, TAG_TILE_COUNTS).ok_or("SVS level without tile byte counts")?;
            let across = (w as u32).div_ceil(tw as u32);
            let down = (h as u32).div_ceil(th as u32);
            if (offsets.len() as u64) < across as u64 * down as u64 || counts.len() < offsets.len() {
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
            // before allocating: a damaged length can ask for more memory than there is
            if off.saturating_add(len as u64) > self.tiff.file.metadata().map_err(|e| e.to_string())?.len() {
                return Err("SVS tile past the end of the file".into());
            }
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
        // Outside the level stays white.
        let (lx, ly) = ((x as f64 / l.ds).round() as i64, (y as f64 / l.ds).round() as i64);
        let lw = (w as f64 / l.ds).ceil().max(1.0) as u32;
        let lh = (h as f64 / l.ds).ceil().max(1.0) as u32;
        if lw as u64 * lh as u64 > MAX_STITCH_PIXELS {
            return Err("region too large".into());
        }
        let mut out = RgbImage::from_pixel(lw, lh, Rgb([255, 255, 255]));
        let clip = |v: i64, max: u32| v.clamp(0, max as i64) as u32;
        let (lx0, ly0) = (clip(lx, l.width), clip(ly, l.height));
        let (lx1, ly1) = (clip(lx.saturating_add(lw as i64), l.width), clip(ly.saturating_add(lh as i64), l.height));
        if lx1 > lx0 && ly1 > ly0 {
            for ty in ly0 / l.tile_h..ly1.div_ceil(l.tile_h) {
                for tx in lx0 / l.tile_w..lx1.div_ceil(l.tile_w) {
                    let t = self.native_tile(li, tx, ty)?;
                    image::imageops::overlay(&mut out, &*t, (tx * l.tile_w) as i64 - lx, (ty * l.tile_h) as i64 - ly);
                }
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

    use super::super::fixtures::{decode, jpeg, long, max_diff, ramp, sample_svs, segment, set, short, tiff, window, Dir, TestDir, V};

    const DESC: &str = "Aperio Image Library v11|AppMag = 20|MPP = 0.4990";

    /// One tiled level (JPEG tiles of `tile` × `tile`), and its picture as the tiles decode to it.
    fn level(img: &RgbImage, tile: u32) -> (Dir, RgbImage) {
        let (across, down) = (img.width().div_ceil(tile), img.height().div_ceil(tile));
        let tiles: Vec<_> = (0..across * down).map(|i| jpeg(&window(img, (i % across * tile) as i64, (i / across * tile) as i64, tile, tile))).collect();
        let mut seen = RgbImage::new(img.width(), img.height());
        tiles.iter().zip(0..).for_each(|(t, i)| image::imageops::overlay(&mut seen, &decode(t), (i % across * tile) as i64, (i / across * tile) as i64));
        let d = vec![
            (256, long(img.width())),
            (257, long(img.height())),
            (259, short(7)),
            (262, short(6)),
            (322, long(tile)),
            (323, long(tile)),
            (325, V::Long(tiles.iter().map(|t| t.len() as u32).collect())),
            (324, V::Data(tiles)),
        ];
        (d, seen)
    }

    /// 200 × 120 (red 40), 50 × 31 (red 120) and 25 × 15 (red 200), with a stripped thumbnail in between.
    fn slide() -> (Vec<Dir>, Vec<RgbImage>) {
        let (mut full, a) = level(&ramp(200, 120, 40), 32);
        full.push((270, V::Ascii(DESC.into())));
        let thumb = vec![(256, long(20)), (257, long(12)), (259, short(7)), (273, V::Data(vec![jpeg(&ramp(20, 12, 0))])), (279, long(9))];
        let (mid, b) = level(&ramp(50, 31, 120), 16);
        let (low, c) = level(&ramp(25, 15, 200), 16);
        (vec![full, thumb, low, mid], vec![a, b, c])
    }

    fn open(d: &TestDir, dirs: &[Dir]) -> Result<SvsSource, String> {
        SvsSource::open(&d.file("t.svs", &tiff(dirs)))
    }

    #[test]
    fn levels_and_metadata() {
        let d = TestDir::new("svs-meta");
        let s = open(&d, &slide().0).unwrap();
        assert_eq!((s.width, s.height, s.mpp, s.app_mag, s.description.as_str()), (200, 120, Some(0.499), Some(20.0), DESC));
        assert_eq!((s.info.width, s.info.height, s.info.mpp_x, s.info.mpp_y, s.info.calibrated), (200, 120, 0.499, 0.499, true));
        // the downsample is the mean of the two directions: 120 / 31 isn't quite 4
        let l: Vec<_> = s.info.levels.iter().map(|l| (l.width, l.height, l.downsample)).collect();
        assert_eq!(l, [(200, 120, 1.0), (50, 31, (4.0 + 120.0 / 31.0) / 2.0), (25, 15, 8.0)]);
        assert_eq!(s.level_count(), 3);
        // implausible scales are not a calibration
        for (mpp, want) in [("0", None), ("-1", None), ("50", Some(50.0)), ("50.5", None), ("x", None)] {
            let mut dirs = slide().0;
            set(&mut dirs[0], 270, V::Ascii(format!("Aperio|MPP = {mpp}")));
            let s = open(&d, &dirs).unwrap();
            assert_eq!((s.mpp, s.info.calibrated, s.info.mpp_x), (want, want.is_some(), want.unwrap_or(1.0)), "MPP {mpp}");
        }
    }

    /// Every rectangle at a level's own scale is that level's pixels, white outside the slide.
    #[test]
    fn regions_are_exact() {
        let d = TestDir::new("svs-regions");
        let (dirs, seen) = slide();
        let s = open(&d, &dirs).unwrap();
        for (x, y, w, h) in [(0, 0, 200, 120), (30, 31, 5, 3), (32, 64, 32, 32), (63, 95, 2, 2), (190, 110, 20, 20), (-10, -5, 30, 20), (-10, 50, 220, 4), (200, 0, 5, 5), (0, 120, 5, 5), (-5, 0, 5, 5)] {
            let r = s.region(x, y, w, h, w as u32, h as u32).unwrap();
            assert!(r == window(&seen[0], x, y, w as u32, h as u32), "{w} × {h} at {x}, {y}");
        }
        assert!(s.region(80, 40, 80, 80, 10, 10).unwrap() == window(&seen[2], 10, 5, 10, 10), "8 ×");
        assert!(s.region(-80, 40, 160, 80, 20, 10).unwrap() == window(&seen[2], -10, 5, 20, 10), "8 ×, over the left edge");
        // 4 × (3.94 of them): the middle level, a hair of resizing
        let r = s.region(0, 0, 200, 120, 50, 30).unwrap();
        assert!(r.get_pixel(25, 15).0[0].abs_diff(120) < 5, "{:?}", r.get_pixel(25, 15));
        // 3 ×, or 4 × in one direction only: level 0, shrunk
        for (ow, oh) in [(66, 40), (50, 60), (100, 30)] {
            let r = s.region(0, 0, 200, 120, ow, oh).unwrap();
            assert_eq!(r.dimensions(), (ow, oh));
            let p = r.get_pixel(ow / 2, oh / 2).0;
            assert!(p[0].abs_diff(40) < 5 && p[1].abs_diff(128) < 5 && p[2].abs_diff(128) < 6, "{p:?}");
        }
        for (w, h, ow, oh) in [(0, 5, 5, 5), (5, 0, 5, 5), (-1, 5, 5, 5), (5, 5, 0, 5), (5, 5, 5, 0), (8192, 8193, 8192, 8193)] {
            assert!(s.region(0, 0, w, h, ow, oh).is_err(), "{w} × {h} → {ow} × {oh}");
        }
        // Deep-Zoom tiles, and the trait's region
        assert!(s.tile(8, 0, 0, 0).unwrap() == seen[0]);
        assert!(s.tile(5, 0, 0, 0).unwrap() == seen[2]);
        assert!(s.tile(8, 1, 0, 0).is_err() && s.tile(9, 0, 0, 0).is_err());
        assert!(SlideSource::region(&s, 4, 5, 6, 7, 6, 7, 0).unwrap() == window(&seen[0], 4, 5, 6, 7));
    }

    /// Shared JPEG tables, RGB tiles, and tiles the scanner skipped.
    #[test]
    fn kinds_of_tiles() {
        let d = TestDir::new("svs-tiles");
        let grey = RgbImage::from_fn(32, 32, |x, _| Rgb([x as u8 * 7; 3]));
        let (mut dir, seen) = level(&grey, 16);
        dir.push((270, V::Ascii(DESC.into())));
        let whole = |dir: &Dir| open(&d, std::slice::from_ref(dir)).unwrap().region(0, 0, 32, 32, 32, 32).unwrap();
        assert!(whole(&dir) == seen);
        assert_eq!(open(&d, std::slice::from_ref(&dir)).unwrap().tile_format(), "JPEG YCbCr, 16×16 tiles");

        // tag 347: the tables once per level, the tiles without them
        let V::Data(tiles) = dir.iter().find(|(t, _)| *t == 324).unwrap().1.clone() else { panic!() };
        let (mut tables, mut bare) = (vec![0xFF, 0xD8], Vec::new());
        for (n, t) in tiles.iter().enumerate() {
            let (mut i, mut b) = (2, vec![0xFF, 0xD8]);
            while t[i + 1] != 0xDA {
                let end = segment(&t[i - 2..], t[i + 1]).1 + i - 2;
                match t[i + 1] {
                    0xDB | 0xC4 if n == 0 => tables.extend_from_slice(&t[i..end]),
                    0xDB | 0xC4 => {}
                    _ => b.extend_from_slice(&t[i..end]),
                }
                i = end;
            }
            b.extend_from_slice(&t[i..]);
            bare.push(b);
        }
        tables.extend_from_slice(&[0xFF, 0xD9]);
        let mut shared = dir.clone();
        set(&mut shared, 347, V::Undefined(tables));
        set(&mut shared, 325, V::Long(bare.iter().map(|t| t.len() as u32).collect()));
        set(&mut shared, 324, V::Data(bare));
        assert!(whole(&shared) == seen);

        // photometric 2: the three components are R, G and B. Those of a grey JPEG are (grey, 128, 128).
        set(&mut dir, 262, short(2));
        let r = whole(&dir);
        for (p, g) in r.pixels().zip(seen.pixels()) {
            assert!(p.0[0].abs_diff(g.0[0]) <= 1 && p.0[1].abs_diff(128) <= 1 && p.0[2].abs_diff(128) <= 1, "{p:?} for grey {g:?}");
        }
        assert_eq!(open(&d, std::slice::from_ref(&dir)).unwrap().tile_format(), "JPEG RGB, 16×16 tiles");

        // a byte count of 0: never scanned, so white
        let V::Long(mut counts) = dir.iter().find(|(t, _)| *t == 325).unwrap().1.clone() else { panic!() };
        counts[1] = 0;
        set(&mut dir, 262, short(6));
        set(&mut dir, 325, V::Long(counts));
        let r = whole(&dir);
        assert!(window(&r, 16, 0, 16, 16) == RgbImage::from_pixel(16, 16, Rgb([255; 3])));
        assert!(window(&r, 0, 16, 32, 16) == window(&seen, 0, 16, 32, 16));

        for (c, p, want) in [(33003, 6, "JPEG 2000 YCbCr, 16×16 tiles"), (33005, 2, "JPEG 2000 RGB, 16×16 tiles"), (33005, 6, "JPEG 2000 RGB, 16×16 tiles")] {
            set(&mut dir, 259, short(c));
            set(&mut dir, 262, short(p));
            let s = open(&d, std::slice::from_ref(&dir)).unwrap();
            assert_eq!(s.tile_format(), want);
            assert!(s.region(0, 0, 8, 8, 8, 8).is_err(), "these tiles aren't JPEG 2000");
        }
    }

    /// Tiles read once are kept.
    #[test]
    fn native_tiles_are_cached() {
        let d = TestDir::new("svs-cache");
        let (dirs, seen) = slide();
        let s = open(&d, &dirs).unwrap();
        let _ = s.region(0, 0, 32, 32, 32, 32).unwrap();
        std::fs::OpenOptions::new().write(true).open(d.0.join("t.svs")).unwrap().set_len(0).unwrap();
        assert!(s.region(0, 0, 32, 32, 32, 32).unwrap() == window(&seen[0], 0, 0, 32, 32));
        assert!(s.region(32, 0, 32, 32, 32, 32).is_err() && s.region(0, 32, 32, 32, 32, 32).is_err(), "other tiles were never read");
        assert!(s.region(0, 0, 200, 120, 25, 15).is_err(), "nor was this level");
    }

    #[test]
    fn files_it_refuses() {
        let d = TestDir::new("svs-bad");
        let change = |i: usize, tag: u16, v: Option<V>| {
            let mut dirs = slide().0;
            dirs[i].retain(|(t, _)| *t != tag);
            v.into_iter().for_each(|v| dirs[i].push((tag, v)));
            open(&d, &dirs)
        };
        assert!(change(0, 270, None).is_err(), "no description");
        assert!(change(0, 259, Some(short(5))).is_err(), "LZW");
        assert!(change(0, 324, None).is_err() && change(0, 325, None).is_err());
        assert!(change(0, 324, Some(V::Long(vec![8; 27]))).is_err(), "7 × 4 tiles needed");
        assert!(change(0, 325, Some(V::Long(vec![8; 27]))).is_err());
        assert!(change(0, 324, Some(V::Long(vec![8; 28]))).is_ok());
        // sizes no real level has (0 used to divide by zero)
        for tag in [256, 257, 322, 323] {
            assert!(change(0, tag, Some(long(0))).is_err(), "tag {tag} = 0");
        }
        assert!(change(0, 322, Some(long(u32::MAX))).is_err(), "tiles of 4 gigapixels");
        let e = open(&d, &[vec![(270, V::Ascii(DESC.into()))]]).err().unwrap();
        assert_eq!(e, "SVS without tiled levels");
        // a tile that runs past the end of the file
        let counts = V::Long(vec![u32::MAX; 28]);
        assert!(change(0, 325, Some(counts)).unwrap().region(0, 0, 8, 8, 8, 8).is_err());
    }

    /// Cut short, or with any byte outside the tiles changed: an error or a picture, never a
    /// crash (the released app stops on a panic).
    #[test]
    fn damaged_files_never_crash() {
        let d = TestDir::new("svs-damaged");
        let (mut full, _) = level(&ramp(40, 24, 40), 32);
        full.push((270, V::Ascii(DESC.into())));
        let good = tiff(&[full, level(&ramp(10, 6, 90), 16).0]);
        let read = |bytes: &[u8]| {
            if let Ok(s) = SvsSource::open(&d.file("d.svs", bytes)) {
                let _ = s.region(0, 0, 40, 24, 40, 24);
                let _ = s.region(0, 0, 40, 24, 10, 6);
            }
        };
        for n in (0..good.len()).step_by(41) {
            read(&good[..n]);
        }
        // everything but the tiles: their JPEGs end in FF D9 and start with FF D8
        let first = good.windows(2).position(|w| w == [0xFF, 0xD8]).unwrap();
        let jpegs: Vec<_> = (0..good.len() - 2).filter(|&i| good[i..i + 3] == [0xFF, 0xD8, 0xFF]).collect();
        let ends: Vec<_> = (0..good.len() - 1).filter(|&i| good[i..i + 2] == [0xFF, 0xD9]).collect();
        let last_of_level_0 = ends[1] + 2;
        for i in (0..first).chain(last_of_level_0..jpegs[2]).chain(ends[2] + 2..good.len()) {
            for v in [0, 255] {
                let mut bad = good.clone();
                bad[i] = v;
                read(&bad);
            }
        }
    }

    /// The bundled Aperio sample: its size and scale, and (with OpenSlide) the same pixels.
    #[test]
    fn bundled_sample() {
        let s = SvsSource::open(&sample_svs()).unwrap();
        assert_eq!((s.width, s.height, s.mpp, s.app_mag), (2220, 2967, Some(0.499), Some(20.0)));
        assert_eq!(s.tile_format(), "JPEG RGB, 240×240 tiles");
        #[cfg(not(target_os = "ios"))]
        if super::super::fixtures::has_openslide() {
            let os = super::super::openslide::OpenSlideSource::open(&sample_svs()).unwrap();
            for (level, x, y) in [(12, 0, 0), (12, 5, 6), (12, 8, 11), (11, 4, 5)] {
                let diff = max_diff(&s.tile(level, x, y, 0).unwrap(), &os.tile(level, x, y, 0).unwrap());
                assert!(diff <= 3, "level {level}, tile {x}, {y}: {diff}");
            }
        }
    }
}
