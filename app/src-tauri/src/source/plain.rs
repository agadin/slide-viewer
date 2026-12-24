//! Plain raster images (.jpg .jpeg .png .bmp .webp, flat/stripped TIFF that OpenSlide declines).
//! Owner: formats builder.
//!
//! The image is decoded once and turned into a Deep-Zoom-aligned pyramid (`pyramid.rs`):
//! in memory up to `MEM_PIXELS`, otherwise as raw RGB levels in the app cache dir
//! (`<cache>/plain/<key>/L*.rgb`, reused on the next open while the file is unchanged).
//! TIFFs are decoded strip by strip / tile by tile, so a huge flat TIFF never has to fit in RAM.
//!
//! Calibration: TIFF X/YResolution + ResolutionUnit (also ImageJ `unit=micron` and Aperio-style
//! `MPP = …` descriptions), JPEG EXIF/JFIF density, PNG pHYs, BMP pixels-per-metre. A value only
//! counts when it is plausible for a micrograph (≤ 50 µm/px), so 72/96/300-dpi screen and print
//! defaults stay "uncalibrated" (mpp 1.0, calibrated = false).

use std::collections::HashMap;
use std::fs::File;
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::Mutex;

use image::{imageops::FilterType, DynamicImage, ImageDecoder, ImageReader, RgbImage};
use tiff::decoder::{Decoder, DecodingResult, Limits};
use tiff::tags::Tag;
use tiff::ColorType;

use super::cache::{cache_dir, file_key, BuildDir};
use super::pyramid::{Canvas, Pyramid};
use super::{dz_max_level, dz_tile_rect, fit, LevelInfo, SlideSource, SourceInfo, TILE_SIZE};

/// Images up to this many pixels keep their pyramid in memory (≈ 200 MB of RGB at level 0).
pub const MEM_PIXELS: u64 = 64 * 1024 * 1024;
/// Hard ceiling for any plain image (the disk pyramid would be ~4 TB beyond this).
pub const MAX_PIXELS: u64 = 1 << 36;
/// Disk pyramids kept in the cache (oldest are removed).
const KEEP_DISK_PYRAMIDS: usize = 6;
/// Largest plausible µm/px for a micrograph; coarser calibrations are ignored.
pub const MAX_PLAUSIBLE_MPP: f64 = 50.0;

/// Changes when the pixels made from the same file do, so older disk pyramids aren't used again.
/// 2: greyscale TIFFs that store white as 0 are no longer negatives.
const RENDER_VERSION: u32 = 2;

static DISK_BUILD: Mutex<()> = Mutex::new(());

pub struct PlainSource {
    info: SourceInfo,
    pyr: Pyramid,
}

impl PlainSource {
    pub fn open(path: &str) -> Result<PlainSource, String> {
        let lower = path.to_lowercase();
        let (pyr, mpp) = if lower.ends_with(".tif") || lower.ends_with(".tiff") {
            match open_tiff(path) {
                Ok(v) => v,
                // unusual layouts (planar, float, YCbCr without JPEG, …): let `image` try
                Err(e) => open_raster(path).map_err(|e2| format!("{path}: {e}; {e2}"))?,
            }
        } else {
            open_raster(path).map_err(|e| format!("{path}: {e}"))?
        };
        let (w, h) = pyr.levels[0].size();
        let mut info = SourceInfo::basic("plain", w as i64, h as i64);
        if let Some((mx, my)) = mpp {
            info.mpp_x = mx;
            info.mpp_y = my;
            info.calibrated = true;
        }
        info.levels = pyr
            .levels
            .iter()
            .enumerate()
            .filter(|(k, l)| *k == 0 || l.size().0.max(l.size().1) >= TILE_SIZE)
            .map(|(k, l)| LevelInfo { width: l.size().0 as i64, height: l.size().1 as i64, downsample: (1u64 << k) as f64 })
            .collect();
        info.associated = vec!["thumbnail".into()];
        Ok(PlainSource { info, pyr })
    }

    fn fitted(&self, max_px: u32) -> Result<RgbImage, String> {
        let k = self.pyr.level_at_least(max_px);
        let (w, h) = self.pyr.levels[k].size();
        let img = self.pyr.crop(k, 0, 0, w, h)?;
        let (ow, oh) = fit(self.info.width, self.info.height, max_px);
        Ok(if (ow, oh) != (w, h) { image::imageops::resize(&img, ow, oh, FilterType::Triangle) } else { img })
    }
}

impl SlideSource for PlainSource {
    fn info(&self) -> &SourceInfo {
        &self.info
    }

    fn tile(&self, level: u32, x: u32, y: u32, _z: u32) -> Result<RgbImage, String> {
        let (_, _, _, _, tw, th) = dz_tile_rect(self.info.width, self.info.height, level, x, y)?;
        let native = (dz_max_level(self.info.width, self.info.height) - level) as usize;
        self.pyr.crop(native, x * TILE_SIZE, y * TILE_SIZE, tw, th)
    }

    fn associated(&self, name: &str) -> Result<RgbImage, String> {
        match name {
            "thumbnail" => self.fitted(512),
            _ => Err(format!("no associated image named {name:?}")),
        }
    }

    fn overview(&self, max_px: u32, _z: u32) -> Result<RgbImage, String> {
        self.fitted(max_px)
    }
}

// ---------------------------------------------------------------- level-0 sinks

/// The disk-pyramid folder of a file: changes with the file and with `RENDER_VERSION`.
fn cache_key(path: &str) -> String {
    format!("{}-r{RENDER_VERSION}", file_key(path))
}

/// Decides memory vs disk for a w × h image and returns the level-0 canvas, after the disk folder
/// when it is a disk pyramid (in this order: see `BuildDir`).
fn level0_canvas(path: &str, w: u32, h: u32) -> Result<(Option<BuildDir>, Canvas), String> {
    let px = w as u64 * h as u64;
    if px > MAX_PIXELS {
        return Err(format!("image too large ({w} × {h})"));
    }
    if px <= MEM_PIXELS {
        return Ok((None, Canvas::mem(w, h)));
    }
    let root = cache_dir("plain");
    prune_disk_cache(&root);
    let build = BuildDir::new(root.join(cache_key(path)))?;
    let canvas = Canvas::disk(&build.path().join("L0.rgb"), w, h)?;
    Ok((Some(build), canvas))
}

/// A disk pyramid finished by an earlier run (file unchanged).
fn cached_disk_pyramid(path: &str) -> Option<Pyramid> {
    let dir = cache_dir("plain").join(cache_key(path));
    let meta = std::fs::read_to_string(dir.join("complete")).ok()?;
    let mut it = meta.split_whitespace().map(|s| s.parse::<u32>().ok());
    let (w, h) = (it.next()??, it.next()??);
    let l0 = Canvas::open_disk(&dir.join("L0.rgb"), w, h).ok()?;
    touch(&dir);
    Pyramid::on_disk(l0, &dir, MEM_PIXELS / 4).ok()
}

fn finish(build: Option<BuildDir>, canvas: Canvas) -> Result<Pyramid, String> {
    match canvas {
        Canvas::Mem(img) => Pyramid::in_memory(img),
        disk => {
            let build = build.ok_or("missing cache dir")?;
            let (w, h) = disk.size();
            let p = Pyramid::on_disk(disk, build.path(), MEM_PIXELS / 4)?;
            build.finish(w, h)?;
            Ok(p)
        }
    }
}

fn touch(dir: &Path) {
    let _ = std::fs::write(dir.join("used"), b"");
}

/// Keep the most recently used disk pyramids, delete the rest.
fn prune_disk_cache(root: &Path) {
    let Ok(rd) = std::fs::read_dir(root) else { return };
    let mut dirs: Vec<(std::time::SystemTime, std::path::PathBuf)> = rd
        .flatten()
        .filter(|e| e.path().is_dir())
        .map(|e| {
            let p = e.path();
            let t = std::fs::metadata(p.join("used")).or_else(|_| e.metadata()).and_then(|m| m.modified()).unwrap_or(std::time::UNIX_EPOCH);
            (t, p)
        })
        .collect();
    if dirs.len() < KEEP_DISK_PYRAMIDS {
        return;
    }
    dirs.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, p) in dirs.into_iter().skip(KEEP_DISK_PYRAMIDS - 1) {
        let _ = std::fs::remove_dir_all(p);
    }
}

// ---------------------------------------------------------------- generic raster (image crate)

fn open_raster(path: &str) -> Result<(Pyramid, Option<(f64, f64)>), String> {
    let mpp = read_head(path, 1 << 20).ok().and_then(|head| mpp_from_header(&head));
    let _guard = DISK_BUILD.lock().unwrap();
    if let Some(p) = cached_disk_pyramid(path) {
        return Ok((p, mpp));
    }
    let mut reader = ImageReader::open(path).map_err(|e| e.to_string())?.with_guessed_format().map_err(|e| e.to_string())?;
    reader.no_limits();
    let mut decoder = reader.into_decoder().map_err(|e| e.to_string())?;
    let orientation = decoder.orientation().ok();
    let (w, h) = decoder.dimensions();
    if w as u64 * h as u64 > MAX_PIXELS {
        return Err(format!("image too large ({w} × {h})"));
    }
    let mut img = DynamicImage::from_decoder(decoder).map_err(|e| e.to_string())?;
    if let Some(o) = orientation {
        img.apply_orientation(o);
    }
    let rgb = flatten_alpha(img);
    let (w, h) = rgb.dimensions();
    let (build, mut canvas) = level0_canvas(path, w, h)?;
    match &mut canvas {
        Canvas::Mem(c) => *c = rgb,
        disk => {
            disk.write_rect(0, 0, w, h, rgb.as_raw())?;
            drop(rgb);
        }
    }
    Ok((finish(build, canvas)?, mpp))
}

/// RGB over white (transparent PNG/WebP areas become white, not black).
fn flatten_alpha(img: DynamicImage) -> RgbImage {
    if !img.color().has_alpha() {
        return img.to_rgb8();
    }
    let rgba = img.to_rgba8();
    let (w, h) = rgba.dimensions();
    let mut out = RgbImage::new(w, h);
    for (o, p) in out.as_mut().chunks_exact_mut(3).zip(rgba.as_raw().chunks_exact(4)) {
        let a = p[3] as u32;
        for c in 0..3 {
            o[c] = ((p[c] as u32 * a + 255 * (255 - a) + 127) / 255) as u8;
        }
    }
    out
}

fn read_head(path: &str, n: usize) -> std::io::Result<Vec<u8>> {
    let mut f = File::open(path)?;
    let mut buf = Vec::with_capacity(n);
    (&mut f).take(n as u64).read_to_end(&mut buf)?;
    Ok(buf)
}

// ---------------------------------------------------------------- TIFF (tiff crate, chunked)

fn open_tiff(path: &str) -> Result<(Pyramid, Option<(f64, f64)>), String> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    // the `tiff` crate refuses palette images, but reads the same file as greyscale: the samples it then
    // returns are the palette indices
    let palette = palette_tag(&mut f);
    f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut d = Decoder::new(Patched { inner: BufReader::new(f), pos: 0, patch: palette }).map_err(|e| e.to_string())?.with_limits(Limits::unlimited());
    let (w, h) = d.dimensions().map_err(|e| e.to_string())?;
    let ct = d.colortype().map_err(|e| e.to_string())?;
    let mpp = tiff_mpp(&mut d);
    if let Ok(Some(pc)) = d.find_tag_unsigned::<u16>(Tag::PlanarConfiguration) {
        if pc == 2 {
            return Err("planar TIFF".into());
        }
    }
    let index_bits = match (palette, ct) {
        (None, _) => None,
        (Some(_), ColorType::Gray(b @ (1 | 2 | 4 | 8 | 16))) => Some(b),
        _ => return Err(format!("unsupported palette TIFF ({ct:?})")),
    };
    let colormap = match index_bits {
        Some(b) => {
            let cm = d.get_tag_u16_vec(Tag::ColorMap).map_err(|e| format!("palette TIFF without a colour map: {e}"))?;
            if cm.len() != 3 << b {
                return Err(format!("palette TIFF with a colour map of {} values", cm.len()));
            }
            Some(cm)
        }
        None => None,
    };

    let _guard = DISK_BUILD.lock().unwrap();
    if let Some(p) = cached_disk_pyramid(path) {
        return Ok((p, mpp));
    }
    let (build, mut canvas) = level0_canvas(path, w, h)?;
    let (cw, ch) = d.chunk_dimensions();
    let tiled = matches!(d.get_chunk_type(), tiff::decoder::ChunkType::Tile);
    let n = if tiled { d.tile_count() } else { d.strip_count() }.map_err(|e| e.to_string())?;
    let across = if tiled { w.div_ceil(cw.max(1)) } else { 1 };
    for i in 0..n {
        let (dw, dh) = d.chunk_data_dimensions(i);
        let data = d.read_chunk(i).map_err(|e| e.to_string())?;
        let (data, ct) = match index_bits {
            Some(b) => (unpack_indices(data, b, dw as usize), ColorType::Palette(b)),
            None => (data, ct),
        };
        // not white_is_zero: `read_chunk` has already turned those the right way round
        let rgb = samples_to_rgb(data, ct, (dw * dh) as usize, colormap.as_deref(), false)?;
        let (x, y) = if tiled { ((i % across) * cw, (i / across) * ch) } else { (0, i * ch) };
        canvas.write_rect(x, y, dw, dh, &rgb)?;
    }
    Ok((finish(build, canvas)?, mpp))
}

/// Where a palette TIFF says that it is one (its first directory's PhotometricInterpretation, 3), and the two
/// bytes that say greyscale (1) instead. None for every other TIFF.
fn palette_tag(f: &mut File) -> Option<(u64, [u8; 2])> {
    let mut head = [0u8; 16];
    let n = f.read(&mut head).ok()?;
    let le = match head.get(..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let num = |b: &[u8]| if le { b.iter().rev().fold(0u64, |a, v| a << 8 | *v as u64) } else { b.iter().fold(0u64, |a, v| a << 8 | *v as u64) };
    let (dir, count_len, entry_len, value_at) = match num(&head[2..4]) {
        42 if n >= 8 => (num(&head[4..8]), 2usize, 12usize, 8usize),
        43 if n >= 16 => (num(&head[8..16]), 8, 20, 12),
        _ => return None,
    };
    f.seek(SeekFrom::Start(dir)).ok()?;
    let mut count = vec![0u8; count_len];
    f.read_exact(&mut count).ok()?;
    let mut entries = vec![0u8; num(&count).min(4096) as usize * entry_len];
    f.read_exact(&mut entries).ok()?;
    let k = entries.chunks_exact(entry_len).position(|e| num(&e[..2]) == Tag::PhotometricInterpretation.to_u16() as u64)?;
    let at = k * entry_len + value_at;
    (num(&entries[at..at + 2]) == 3).then_some((dir + (count_len + at) as u64, if le { [1, 0] } else { [0, 1] }))
}

/// A file read with two of its bytes replaced (`patch`: where, and by what).
struct Patched<R> {
    inner: R,
    pos: u64,
    patch: Option<(u64, [u8; 2])>,
}

impl<R: Read> Read for Patched<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        if let Some((at, with)) = self.patch {
            for (k, v) in with.iter().enumerate() {
                let p = at + k as u64;
                if p >= self.pos && p - self.pos < n as u64 {
                    buf[(p - self.pos) as usize] = *v;
                }
            }
        }
        self.pos += n as u64;
        Ok(n)
    }
}

impl<R: Seek> Seek for Patched<R> {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        self.pos = self.inner.seek(to)?;
        Ok(self.pos)
    }
}

/// Palette indices of `bits` bits (1, 2 or 4: packed from the high end, each row starting on a new byte) of rows
/// `w` pixels wide, one per value. 8 and 16 bits are that already.
fn unpack_indices(data: DecodingResult, bits: u8, w: usize) -> DecodingResult {
    match data {
        DecodingResult::U8(v) if bits < 8 && w > 0 => {
            let bits = bits as usize;
            let mask = (1u8 << bits) - 1;
            let row = |r: &[u8]| (0..w.min(r.len() * 8 / bits)).map(|x| r[x * bits / 8] >> (8 - bits - x * bits % 8) & mask).collect::<Vec<u8>>();
            DecodingResult::U8(v.chunks((w * bits).div_ceil(8)).flat_map(row).collect())
        }
        d => d,
    }
}

/// Decoded TIFF samples → packed RGB8 (n pixels).
pub fn samples_to_rgb(data: DecodingResult, ct: ColorType, n: usize, colormap: Option<&[u16]>, white_is_zero: bool) -> Result<Vec<u8>, String> {
    let (samples, bits): (Vec<u16>, u8) = match data {
        DecodingResult::U8(v) => (v.into_iter().map(|s| s as u16).collect(), 8),
        DecodingResult::U16(v) => (v, 16),
        _ => return Err("unsupported TIFF sample format".into()),
    };
    let to8 = |s: u16| if bits == 16 { (s >> 8) as u8 } else { s as u8 };
    let spp = match ct {
        ColorType::Gray(_) | ColorType::Palette(_) => 1,
        ColorType::GrayA(_) => 2,
        ColorType::RGB(_) => 3,
        ColorType::RGBA(_) | ColorType::CMYK(_) => 4,
        ColorType::CMYKA(_) => 5,
        ColorType::Multiband { num_samples, .. } if num_samples >= 3 => num_samples as usize,
        _ => return Err(format!("unsupported TIFF colour type {ct:?}")),
    };
    if samples.len() < n * spp {
        return Err("short TIFF chunk".into());
    }
    // colour maps are 16-bit, but some programs write 8-bit values into them (libtiff allows for it too)
    let map_shift = if colormap.is_some_and(|m| m.iter().all(|v| *v < 256)) { 0 } else { 8 };
    let mut out = Vec::with_capacity(n * 3);
    for p in samples.chunks_exact(spp).take(n) {
        match ct {
            ColorType::Gray(_) | ColorType::GrayA(_) => {
                let g = if white_is_zero { 255 - to8(p[0]) } else { to8(p[0]) };
                out.extend_from_slice(&[g, g, g]);
            }
            ColorType::Palette(_) => {
                let cm = colormap.ok_or("palette TIFF without a colour map")?;
                let k = cm.len() / 3;
                let i = (p[0] as usize).min(k.saturating_sub(1));
                out.extend_from_slice(&[cm[i], cm[k + i], cm[2 * k + i]].map(|v| (v >> map_shift) as u8));
            }
            ColorType::RGBA(_) => {
                let a = to8(p[3]) as u32;
                for c in 0..3 {
                    out.push(((to8(p[c]) as u32 * a + 255 * (255 - a) + 127) / 255) as u8);
                }
            }
            ColorType::CMYK(_) | ColorType::CMYKA(_) => {
                let k = 255 - to8(p[3]) as u32;
                for c in 0..3 {
                    out.push(((255 - to8(p[c]) as u32) * k / 255) as u8);
                }
            }
            _ => out.extend_from_slice(&[to8(p[0]), to8(p[1]), to8(p[2])]),
        }
    }
    Ok(out)
}

fn tag_f64<R: std::io::Read + std::io::Seek>(d: &mut Decoder<R>, t: Tag) -> Option<f64> {
    match d.find_tag(t).ok()?? {
        tiff::decoder::ifd::Value::Rational(n, dd) if dd != 0 => Some(n as f64 / dd as f64),
        v => v.into_f64().ok(),
    }
}

fn tiff_mpp<R: std::io::Read + std::io::Seek>(d: &mut Decoder<R>) -> Option<(f64, f64)> {
    let desc = d.get_tag_ascii_string(Tag::ImageDescription).unwrap_or_default();
    let xr = tag_f64(d, Tag::XResolution);
    let yr = tag_f64(d, Tag::YResolution);
    let unit = d.find_tag_unsigned::<u16>(Tag::ResolutionUnit).ok().flatten();
    mpp_from_resolution(xr, yr, unit, &desc)
}

// ---------------------------------------------------------------- calibration (pure, tested)

fn plausible(m: f64) -> bool {
    m.is_finite() && m > 0.001 && m <= MAX_PLAUSIBLE_MPP
}

fn pair(mx: f64, my: f64) -> Option<(f64, f64)> {
    let (mx, my) = (if plausible(mx) { mx } else { my }, if plausible(my) { my } else { mx });
    (plausible(mx) && plausible(my)).then_some((mx, my))
}

/// µm/px from TIFF/EXIF resolution tags. `unit`: 1 none, 2 inch (default), 3 cm.
/// `desc` (ImageDescription) may carry ImageJ `unit=micron` or Aperio `MPP = 0.25`.
pub fn mpp_from_resolution(xres: Option<f64>, yres: Option<f64>, unit: Option<u16>, desc: &str) -> Option<(f64, f64)> {
    // Aperio-style descriptions state it directly
    if let Some(m) = desc_number(desc, "MPP") {
        if let Some(p) = pair(m, m) {
            return Some(p);
        }
    }
    let xr = xres.filter(|v| v.is_finite() && *v > 0.0)?;
    let yr = yres.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(xr);
    let per_unit_um = match unit.unwrap_or(2) {
        2 => 25_400.0,
        3 => 10_000.0,
        _ => {
            // ImageJ: ResolutionUnit none + "unit=micron" → pixels per µm
            let u = desc.lines().find_map(|l| l.trim().strip_prefix("unit=")).map(|s| s.trim().to_lowercase())?;
            match u.as_str() {
                "micron" | "microns" | "um" | "µm" | "\u{3bc}m" | "\\u00b5m" => 1.0,
                "mm" => 1000.0,
                "nm" => 0.001,
                "cm" => 10_000.0,
                _ => return None,
            }
        }
    };
    pair(per_unit_um / xr, per_unit_um / yr)
}

/// `KEY = 0.25` / `KEY=0.25` inside a `|`- or newline-separated description.
fn desc_number(desc: &str, key: &str) -> Option<f64> {
    desc.split(['|', '\n', '\r']).find_map(|part| {
        let (k, v) = part.split_once('=')?;
        (k.trim().eq_ignore_ascii_case(key)).then(|| v.trim().parse::<f64>().ok()).flatten()
    })
}

/// µm/px from the first bytes of a JPEG (EXIF, then JFIF), PNG (pHYs) or BMP header.
pub fn mpp_from_header(b: &[u8]) -> Option<(f64, f64)> {
    if b.starts_with(&[0xFF, 0xD8]) {
        jpeg_mpp(b)
    } else if b.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        png_mpp(b)
    } else if b.starts_with(b"BM") && b.len() >= 46 {
        let xm = i32::from_le_bytes(b[38..42].try_into().ok()?);
        let ym = i32::from_le_bytes(b[42..46].try_into().ok()?);
        (xm > 0).then(|| pair(1e6 / xm as f64, 1e6 / ym.max(1) as f64)).flatten()
    } else {
        None
    }
}

fn png_mpp(b: &[u8]) -> Option<(f64, f64)> {
    let mut i = 8;
    while i + 12 <= b.len() {
        let len = u32::from_be_bytes(b[i..i + 4].try_into().ok()?) as usize;
        let ty = &b[i + 4..i + 8];
        if ty == b"pHYs" && i + 8 + 9 <= b.len() {
            let d = &b[i + 8..i + 17];
            let px = u32::from_be_bytes(d[0..4].try_into().ok()?) as f64;
            let py = u32::from_be_bytes(d[4..8].try_into().ok()?) as f64;
            return (d[8] == 1 && px > 0.0).then(|| pair(1e6 / px, 1e6 / py.max(1.0))).flatten();
        }
        if ty == b"IDAT" || ty == b"IEND" {
            return None;
        }
        i += 12 + len;
    }
    None
}

fn jpeg_mpp(b: &[u8]) -> Option<(f64, f64)> {
    let mut i = 2;
    let mut jfif = None;
    while i + 4 <= b.len() && b[i] == 0xFF {
        let m = b[i + 1];
        if m == 0xDA || m == 0xD9 {
            break;
        }
        let len = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
        let seg = b.get(i + 4..i + 2 + len)?;
        if m == 0xE1 && seg.starts_with(b"Exif\0\0") {
            if let Some(tags) = parse_tiff_ifd0(&seg[6..]) {
                let r = mpp_from_resolution(
                    tags.get(&282).copied(),
                    tags.get(&283).copied(),
                    tags.get(&296).map(|v| *v as u16),
                    "",
                );
                if r.is_some() {
                    return r;
                }
            }
        } else if m == 0xE0 && seg.starts_with(b"JFIF\0") && seg.len() >= 12 {
            let unit = seg[7];
            let xd = u16::from_be_bytes([seg[8], seg[9]]) as f64;
            let yd = u16::from_be_bytes([seg[10], seg[11]]) as f64;
            jfif = match unit {
                1 => mpp_from_resolution(Some(xd), Some(yd), Some(2), ""),
                2 => mpp_from_resolution(Some(xd), Some(yd), Some(3), ""),
                _ => None,
            };
        }
        i += 2 + len;
    }
    jfif
}

/// Numeric tags of IFD0 in a TIFF/EXIF block (SHORT, LONG and RATIONAL values only).
pub fn parse_tiff_ifd0(t: &[u8]) -> Option<HashMap<u16, f64>> {
    let le = match t.get(0..2)? {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let u16_at = |o: usize| -> Option<u16> {
        let s: [u8; 2] = t.get(o..o + 2)?.try_into().ok()?;
        Some(if le { u16::from_le_bytes(s) } else { u16::from_be_bytes(s) })
    };
    let u32_at = |o: usize| -> Option<u32> {
        let s: [u8; 4] = t.get(o..o + 4)?.try_into().ok()?;
        Some(if le { u32::from_le_bytes(s) } else { u32::from_be_bytes(s) })
    };
    let ifd = u32_at(4)? as usize;
    let n = u16_at(ifd)? as usize;
    let mut out = HashMap::new();
    for k in 0..n {
        let e = ifd + 2 + k * 12;
        let (tag, ty, count) = (u16_at(e)?, u16_at(e + 2)?, u32_at(e + 4)?);
        if count != 1 {
            continue;
        }
        let v = match ty {
            3 => u16_at(e + 8)? as f64,
            4 => u32_at(e + 8)? as f64,
            5 => {
                let off = u32_at(e + 8)? as usize;
                let (num, den) = (u32_at(off)?, u32_at(off + 4)?);
                if den == 0 {
                    continue;
                }
                num as f64 / den as f64
            }
            _ => continue,
        };
        out.insert(tag, v);
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::{dz_max_level, SlideSource};

    fn tmp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!("sv-plain-test-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        d.join(name)
    }

    fn pattern(w: u32, h: u32) -> RgbImage {
        RgbImage::from_fn(w, h, |x, y| image::Rgb([(x * 7 % 256) as u8, (y * 3 % 256) as u8, 128]))
    }

    #[test]
    fn resolution_rules() {
        // 72 dpi and 300 dpi defaults are not calibrations
        assert_eq!(mpp_from_resolution(Some(72.0), Some(72.0), Some(2), ""), None);
        assert_eq!(mpp_from_resolution(Some(300.0), None, None, ""), None);
        // 40 000 px/cm = 0.25 µm/px
        assert_eq!(mpp_from_resolution(Some(40_000.0), Some(40_000.0), Some(3), ""), Some((0.25, 0.25)));
        // 101 600 dpi = 0.25 µm/px
        let (mx, _) = mpp_from_resolution(Some(101_600.0), Some(101_600.0), Some(2), "").unwrap();
        assert!((mx - 0.25).abs() < 1e-9);
        // ImageJ: unit none + pixels per micron
        let ij = "ImageJ=1.53\nunit=micron\n";
        assert_eq!(mpp_from_resolution(Some(2.0), Some(2.0), Some(1), ij), Some((0.5, 0.5)));
        assert_eq!(mpp_from_resolution(Some(2.0), Some(2.0), Some(1), "no unit"), None);
        // Aperio-style description wins
        assert_eq!(mpp_from_resolution(None, None, None, "Aperio Image|AppMag = 20|MPP = 0.4990"), Some((0.499, 0.499)));
    }

    #[test]
    fn header_calibration() {
        // PNG with pHYs 4 000 000 px/m = 0.25 µm/px
        let mut png = Vec::new();
        image::codecs::png::PngEncoder::new(&mut png)
            .write_image(&[0u8; 3], 1, 1, image::ExtendedColorType::Rgb8)
            .unwrap();
        // insert a pHYs chunk after IHDR (8 + 25 bytes)
        let mut phys = Vec::new();
        phys.extend_from_slice(&9u32.to_be_bytes());
        phys.extend_from_slice(b"pHYs");
        phys.extend_from_slice(&4_000_000u32.to_be_bytes());
        phys.extend_from_slice(&4_000_000u32.to_be_bytes());
        phys.push(1);
        phys.extend_from_slice(&[0, 0, 0, 0]); // CRC (not checked here)
        let mut with = png[..33].to_vec();
        with.extend_from_slice(&phys);
        with.extend_from_slice(&png[33..]);
        assert_eq!(mpp_from_header(&with), Some((0.25, 0.25)));
        assert_eq!(mpp_from_header(&png), None);

        // JPEG with JFIF 72 dpi: uncalibrated
        let mut jpg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new(&mut jpg).encode(&[0u8; 3], 1, 1, image::ExtendedColorType::Rgb8).unwrap();
        assert_eq!(mpp_from_header(&jpg), None);

        // JPEG with an EXIF block: 40 000 px/cm
        let mut exif = b"II*\0".to_vec();
        exif.extend_from_slice(&8u32.to_le_bytes());
        exif.extend_from_slice(&3u16.to_le_bytes());
        let data_off = 8 + 2 + 3 * 12 + 4;
        for (tag, ty, val) in [(282u16, 5u16, data_off as u32), (283, 5, data_off as u32 + 8), (296, 3, 3)] {
            exif.extend_from_slice(&tag.to_le_bytes());
            exif.extend_from_slice(&ty.to_le_bytes());
            exif.extend_from_slice(&1u32.to_le_bytes());
            exif.extend_from_slice(&val.to_le_bytes());
        }
        exif.extend_from_slice(&0u32.to_le_bytes());
        for _ in 0..2 {
            exif.extend_from_slice(&40_000u32.to_le_bytes());
            exif.extend_from_slice(&1u32.to_le_bytes());
        }
        let mut app1 = vec![0xFF, 0xE1];
        app1.extend_from_slice(&((exif.len() + 8) as u16).to_be_bytes());
        app1.extend_from_slice(b"Exif\0\0");
        app1.extend_from_slice(&exif);
        let mut j2 = jpg[..2].to_vec();
        j2.extend_from_slice(&app1);
        j2.extend_from_slice(&jpg[2..]);
        assert_eq!(mpp_from_header(&j2), Some((0.25, 0.25)));
    }

    use image::ImageEncoder;

    #[test]
    fn png_tiles_match_source() {
        let img = pattern(700, 300);
        let p = tmp("a.png");
        img.save(&p).unwrap();
        let s = PlainSource::open(p.to_str().unwrap()).unwrap();
        assert_eq!((s.info.width, s.info.height), (700, 300));
        assert!(!s.info.calibrated && s.info.mpp_x == 1.0);
        let max = dz_max_level(700, 300);
        let t = s.tile(max, 1, 0, 0).unwrap();
        assert_eq!(t.dimensions(), (256, 256));
        assert_eq!(t.get_pixel(0, 0), img.get_pixel(256, 0));
        let edge = s.tile(max, 2, 1, 0).unwrap();
        assert_eq!(edge.dimensions(), (700 - 512, 300 - 256));
        assert_eq!(s.tile(0, 0, 0, 0).unwrap().dimensions(), (1, 1));
        assert!(s.tile(max, 3, 0, 0).is_err());
        let o = s.overview(100, 0).unwrap();
        assert_eq!(o.dimensions(), (100, 43));
        assert!(s.associated("thumbnail").is_ok());
        assert!(s.associated("label").is_err());
        let r = s.region(100, 50, 400, 200, 200, 100, 0).unwrap();
        assert_eq!(r.dimensions(), (200, 100));
    }

    #[test]
    fn other_raster_formats_open() {
        let img = pattern(90, 60);
        for ext in ["jpg", "bmp", "webp"] {
            let p = tmp(&format!("b.{ext}"));
            img.save(&p).unwrap();
            let s = PlainSource::open(p.to_str().unwrap()).unwrap_or_else(|e| panic!("{ext}: {e}"));
            assert_eq!((s.info.width, s.info.height), (90, 60), "{ext}");
        }
        // transparent PNG flattens over white
        let rgba = image::RgbaImage::from_pixel(4, 4, image::Rgba([0, 0, 0, 0]));
        let p = tmp("t.png");
        rgba.save(&p).unwrap();
        let s = PlainSource::open(p.to_str().unwrap()).unwrap();
        assert_eq!(s.tile(dz_max_level(4, 4), 0, 0, 0).unwrap().get_pixel(1, 1), &image::Rgb([255, 255, 255]));
    }

    fn write_tiff(p: &Path, img: &RgbImage, res_cm: Option<u32>) {
        use tiff::encoder::{colortype, Rational, TiffEncoder};
        let f = File::create(p).unwrap();
        let mut enc = TiffEncoder::new(f).unwrap();
        let mut im = enc.new_image::<colortype::RGB8>(img.width(), img.height()).unwrap();
        im.rows_per_strip(7).unwrap();
        if let Some(r) = res_cm {
            im.resolution(tiff::tags::ResolutionUnit::Centimeter, Rational { n: r, d: 1 });
        }
        im.write_data(img.as_raw()).unwrap();
    }

    #[test]
    fn stripped_tiff_with_resolution() {
        let img = pattern(300, 200);
        let p = tmp("c.tif");
        write_tiff(&p, &img, Some(40_000));
        let s = PlainSource::open(p.to_str().unwrap()).unwrap();
        assert!(s.info.calibrated);
        assert!((s.info.mpp_x - 0.25).abs() < 1e-9);
        let max = dz_max_level(300, 200);
        let t = s.tile(max, 0, 0, 0).unwrap();
        assert_eq!(t.get_pixel(255, 199), img.get_pixel(255, 199));
        let q = tmp("d.tiff");
        write_tiff(&q, &img, None);
        assert!(!PlainSource::open(q.to_str().unwrap()).unwrap().info.calibrated);
    }

    #[test]
    fn samples_conversion() {
        let g = samples_to_rgb(DecodingResult::U16(vec![0xFF00, 0x0100]), ColorType::Gray(16), 2, None, false).unwrap();
        assert_eq!(g, vec![255, 255, 255, 1, 1, 1]);
        let wz = samples_to_rgb(DecodingResult::U8(vec![0]), ColorType::Gray(8), 1, None, true).unwrap();
        assert_eq!(wz, vec![255, 255, 255]);
        assert_eq!(samples_to_rgb(DecodingResult::U8(vec![100]), ColorType::Gray(8), 1, None, true).unwrap(), [155; 3]);
        let rgba = samples_to_rgb(DecodingResult::U8(vec![0, 0, 0, 0]), ColorType::RGBA(8), 1, None, false).unwrap();
        assert_eq!(rgba, vec![255, 255, 255]);
        let cm: Vec<u16> = vec![0, 0xFFFF, 0, 0x8000, 0, 0];
        let pal = samples_to_rgb(DecodingResult::U8(vec![1]), ColorType::Palette(8), 1, Some(&cm), false).unwrap();
        assert_eq!(pal, vec![255, 128, 0]);
    }

    /// A flat TIFF above MEM_PIXELS goes through the disk pyramid and is reused on reopen.
    /// Writes ~200 MB to the temp dir: `cargo test --release -- --ignored large_tiff`.
    #[test]
    #[ignore]
    fn large_tiff_uses_disk() {
        let (w, h) = (8300u32, 8200u32);
        let img = RgbImage::from_fn(w, h, |x, y| image::Rgb([(x % 251) as u8, (y % 241) as u8, ((x ^ y) % 256) as u8]));
        let p = tmp("big.tif");
        write_tiff(&p, &img, Some(40_000));
        drop(img);
        let path = p.to_str().unwrap();
        let t0 = std::time::Instant::now();
        let s = PlainSource::open(path).unwrap();
        let first = t0.elapsed();
        assert!(matches!(s.pyr.levels[0], Canvas::Disk { .. }));
        let max = dz_max_level(w as i64, h as i64);
        let t = s.tile(max, 20, 17, 0).unwrap();
        assert_eq!(t.get_pixel(3, 4), &image::Rgb([((20 * 256 + 3) % 251) as u8, ((17 * 256 + 4) % 241) as u8, (((20 * 256 + 3) ^ (17 * 256 + 4)) % 256) as u8]));
        drop(s);
        let t1 = std::time::Instant::now();
        let again = PlainSource::open(path).unwrap();
        let second = t1.elapsed();
        eprintln!("first open {first:?}, reopen {second:?}");
        assert!(second < first);
        assert_eq!(again.tile(max, 20, 17, 0).unwrap(), t);
        let _ = std::fs::remove_dir_all(cache_dir("plain").join(cache_key(path)));
        let _ = std::fs::remove_file(&p);
    }

    /// The disk path: force it with a small image by building through `Canvas::disk` directly
    /// is covered in pyramid.rs; here, check the cache key reuse logic end to end.
    #[test]
    fn disk_cache_marker_round_trip() {
        let p = tmp("e.png");
        pattern(10, 10).save(&p).unwrap();
        let path = p.to_str().unwrap();
        assert!(cached_disk_pyramid(path).is_none());
        let dir = cache_dir("plain").join(cache_key(path));
        let build = BuildDir::new(dir.clone()).unwrap();
        let mut c = Canvas::disk(&dir.join("L0.rgb"), 10, 10).unwrap();
        c.write_rect(0, 0, 10, 10, pattern(10, 10).as_raw()).unwrap();
        finish(Some(build), c).unwrap();
        let again = cached_disk_pyramid(path).expect("reused");
        assert_eq!(again.levels[0].size(), (10, 10));
        let _ = std::fs::remove_dir_all(&dir);
    }

    use super::super::fixtures::{self, long, max_diff, set, short, tiff, window, Dir, TestDir, V};

    /// An uncompressed TIFF directory: strips of `rows` rows of raw samples.
    fn raw_dir(w: u32, h: u32, photometric: u16, bits: &[u16], rows: u32, strips: Vec<Vec<u8>>) -> Dir {
        vec![
            (256, long(w)),
            (257, long(h)),
            (258, V::Short(bits.to_vec())),
            (259, short(1)),
            (262, short(photometric)),
            (277, short(bits.len() as u16)),
            (278, long(rows)),
            (279, V::Long(strips.iter().map(|s| s.len() as u32).collect())),
            (273, V::Data(strips)),
        ]
    }

    /// Full resolution of an image opened from a TIFF with these directories.
    fn pixels(d: &TestDir, dir: &Dir) -> RgbImage {
        let s = PlainSource::open(&d.file("t.tif", &tiff(std::slice::from_ref(dir)))).unwrap_or_else(|e| panic!("{e}"));
        let (w, h) = (s.info.width, s.info.height);
        s.tile(dz_max_level(w, h), 0, 0, 0).unwrap()
    }

    /// Scanned greyscale TIFFs often store white as 0: they must not come out as a negative.
    #[test]
    fn white_is_zero_tiffs_are_not_negatives() {
        let d = TestDir::new("plain-white0");
        let greys = |i: &RgbImage| i.pixels().map(|p| p.0).collect::<Vec<_>>();
        // photometric 1: 0 is black; photometric 0: 0 is white
        let eight = |ph| raw_dir(3, 2, ph, &[8], 1, vec![vec![0, 100, 255], vec![10, 20, 30]]);
        assert_eq!(greys(&pixels(&d, &eight(1))), [0, 100, 255, 10, 20, 30].map(|g| [g; 3]));
        assert_eq!(greys(&pixels(&d, &eight(0))), [255, 155, 0, 245, 235, 225].map(|g| [g; 3]));
        let sixteen = |ph| raw_dir(2, 1, ph, &[16], 1, vec![vec![0, 0, 0xFF, 0x64]]);
        assert_eq!(greys(&pixels(&d, &sixteen(1))), [[0; 3], [100; 3]]);
        assert_eq!(greys(&pixels(&d, &sixteen(0))), [[255; 3], [155; 3]]);
        // one bit per pixel (a fax or a drawing): 1010 0000 1
        let one = |ph| raw_dir(9, 1, ph, &[1], 1, vec![vec![0b1010_0000, 0b1000_0000]]);
        let bits = [255, 0, 255, 0, 0, 0, 0, 0, 255u8];
        assert_eq!(greys(&pixels(&d, &one(1))), bits.map(|g| [g; 3]));
        assert_eq!(greys(&pixels(&d, &one(0))), bits.map(|g| [255 - g; 3]));
    }

    /// Palette images: every pixel is an index into the file's own colour map.
    #[test]
    fn palette_tiffs() {
        let d = TestDir::new("plain-palette");
        let px = |dir: &Dir| pixels(&d, dir).pixels().map(|p| p.0).collect::<Vec<_>>();
        // the map holds all reds, then all greens, then all blues
        let map = |bits: u16, colours: &[(usize, [u16; 3])]| {
            let n = 1usize << bits;
            let mut m = vec![0u16; 3 * n];
            for (i, c) in colours {
                for k in 0..3 {
                    m[k * n + i] = c[k];
                }
            }
            (320, V::Short(m))
        };
        let (red, teal, white) = ([0xFF00, 0, 0], [0x1200, 0x8000, 0x80FF], [0xFFFF; 3]);
        let (r, t, w, k) = ([255, 0, 0], [0x12, 0x80, 0x80], [255; 3], [0; 3]);
        let mut dir = raw_dir(2, 2, 3, &[8], 1, vec![vec![200, 0], vec![7, 255]]);
        dir.push(map(8, &[(200, red), (7, teal), (255, white)]));
        assert_eq!(px(&dir), [r, k, t, w]);
        // 4 bits: two pixels a byte, the first in the high half, and each row starts on a new byte
        let mut dir = raw_dir(3, 2, 3, &[4], 2, vec![vec![0x5A, 0xF0, 0x0A, 0x50]]);
        dir.push(map(4, &[(5, red), (10, teal), (15, white)]));
        assert_eq!(px(&dir), [r, t, w, k, t, r]);
        let mut dir = raw_dir(5, 1, 3, &[2], 1, vec![vec![0b00_01_10_11, 0b10_00_00_00]]);
        dir.push(map(2, &[(1, red), (2, teal), (3, white)]));
        assert_eq!(px(&dir), [k, r, t, w, t]);
        let mut dir = raw_dir(9, 1, 3, &[1], 1, vec![vec![0b1010_0000, 0b1000_0000]]);
        dir.push(map(1, &[(0, teal), (1, red)]));
        assert_eq!(px(&dir), [r, t, r, t, t, t, t, t, r]);
        // some programs write 0-255 into the 16-bit map
        let mut dir = raw_dir(2, 1, 3, &[8], 1, vec![vec![1, 2]]);
        dir.push(map(8, &[(1, [255, 0, 9]), (2, [1, 2, 3])]));
        assert_eq!(px(&dir), [[255, 0, 9], [1, 2, 3]]);
        // no map, or one of the wrong size: an error
        let bad = raw_dir(2, 1, 3, &[8], 1, vec![vec![1, 2]]);
        assert!(PlainSource::open(&d.file("a.tif", &tiff(std::slice::from_ref(&bad)))).is_err());
        let mut bad = bad;
        bad.push(map(4, &[]));
        assert!(PlainSource::open(&d.file("b.tif", &tiff(std::slice::from_ref(&bad)))).is_err());
    }

    /// The tag is found in both byte orders and in BigTIFF, and only when it says palette.
    #[test]
    fn palette_tag_places() {
        let d = TestDir::new("plain-palette-tag");
        let find = |b: &[u8]| palette_tag(&mut File::open(d.file("t.tif", b)).unwrap());
        // big-endian, directory at 8: one other tag, then 262 SHORT x1 = 3 (value at 8 + 2 + 12 + 8)
        let mut be = b"MM\0\x2a\0\0\0\x08\0\x02".to_vec();
        be.extend([1, 0, 0, 3, 0, 0, 0, 1, 0, 5, 0, 0]);
        be.extend([1, 6, 0, 3, 0, 0, 0, 1, 0, 3, 0, 0]);
        assert_eq!(find(&be), Some((30, [0, 1])));
        be[31] = 2;
        assert_eq!(find(&be), None, "RGB");
        // BigTIFF, little-endian, directory at 16: value at 16 + 8 + 12
        let mut big = b"II\x2b\0\x08\0\0\0\x10\0\0\0\0\0\0\0".to_vec();
        big.extend(1u64.to_le_bytes());
        big.extend([6, 1, 3, 0, 1, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0]);
        assert_eq!(find(&big), Some((36, [1, 0])));
        for cut in 0..big.len() {
            assert_eq!(find(&big[..cut]), None, "cut at {cut}");
        }
    }

    /// Two bytes read as something else, however the reads fall.
    #[test]
    fn patched_reads() {
        let bytes: Vec<u8> = (0..10).collect();
        for chunk in 1..=10 {
            let mut p = Patched { inner: std::io::Cursor::new(&bytes), pos: 0, patch: Some((4, [40, 50])) };
            for from in [0u64, 5, 6, 3] {
                p.seek(SeekFrom::Start(from)).unwrap();
                let mut got = Vec::new();
                let mut buf = vec![0; chunk];
                while let Ok(n @ 1..) = p.read(&mut buf) {
                    got.extend_from_slice(&buf[..n]);
                }
                assert_eq!(got, [0, 1, 2, 3, 40, 50, 6, 7, 8, 9][from as usize..], "{chunk} bytes at a time from {from}");
            }
        }
    }

    /// A very large image that turns out to be damaged leaves nothing in the cache.
    #[test]
    fn failed_large_image_leaves_no_files() {
        let d = TestDir::new("plain-fail");
        // 8192 x 8193 grey in two strips, the second cut short
        let dir = raw_dir(8192, 8193, 1, &[8], 8192, vec![vec![7; 8192 * 8192], vec![7; 10]]);
        let path = d.file("cut.tif", &tiff(std::slice::from_ref(&dir)));
        assert!(PlainSource::open(&path).is_err());
        assert!(!cache_dir("plain").join(cache_key(&path)).exists());
    }

    /// Colour layouts, each written by hand.
    #[test]
    fn tiff_colour_layouts() {
        let d = TestDir::new("plain-colours");
        let px = |dir: &Dir| pixels(&d, dir).pixels().map(|p| p.0).collect::<Vec<_>>();
        // 16-bit RGB: the high bytes
        let v: Vec<u8> = [0x1234u16, 0xFFFF, 0x00FF, 0x8000, 0x0100, 0xFE00].iter().flat_map(|x| x.to_le_bytes()).collect();
        assert_eq!(px(&raw_dir(2, 1, 2, &[16; 3], 1, vec![v])), [[0x12, 255, 0], [0x80, 1, 0xFE]]);
        // RGBA: shown over white
        let mut dir = raw_dir(3, 1, 2, &[8; 4], 1, vec![vec![10, 20, 30, 255, 10, 20, 30, 0, 100, 200, 0, 51]]);
        dir.push((338, short(2)));
        assert_eq!(px(&dir), [[10, 20, 30], [255, 255, 255], [224, 244, 204]]);
        // CMYK: no ink is white, full magenta + yellow is red, full black is black, half black halves
        let dir = raw_dir(4, 1, 5, &[8; 4], 1, vec![vec![0, 0, 0, 0, 0, 255, 255, 0, 0, 0, 0, 255, 0, 51, 255, 155]]);
        assert_eq!(px(&dir), [[255, 255, 255], [255, 0, 0], [0, 0, 0], [100, 80, 0]]);
        // planar (all reds, then greens, then blues) goes through the image crate
        let mut dir = raw_dir(2, 1, 2, &[8; 3], 1, vec![vec![1, 2], vec![3, 4], vec![5, 6]]);
        dir.push((284, short(2)));
        assert_eq!(px(&dir), [[1, 3, 5], [2, 4, 6]]);
    }

    /// Tiles and strips land where they belong, with the padding of edge tiles left out.
    #[test]
    fn tiff_pieces_are_placed() {
        let d = TestDir::new("plain-pieces");
        let img = pattern(70, 50);
        let mut dir = raw_dir(70, 50, 2, &[8; 3], 50, vec![]);
        dir.retain(|(t, _)| ![273, 278, 279].contains(t));
        let tiles: Vec<Vec<u8>> = (0..20).map(|i| window(&img, i % 5 * 16, i / 5 * 16, 16, 16).into_raw()).collect();
        dir.extend([(322, short(16)), (323, short(16)), (325, V::Long(vec![768; 20])), (324, V::Data(tiles))]);
        assert!(pixels(&d, &dir) == img);
        let strips = (0..5).map(|i| window(&img, 0, i * 12, 70, 12.min(50 - i as u32 * 12)).into_raw()).collect();
        assert!(pixels(&d, &raw_dir(70, 50, 2, &[8; 3], 12, strips)) == img);
        // cut off in the pixels: an error, not a half-empty picture
        let whole = tiff(&[raw_dir(70, 50, 2, &[8; 3], 50, vec![img.clone().into_raw()])]);
        let mut cut = whole.clone();
        let at = (cut.len() as u32 - 100).to_le_bytes();
        let entry = cut.windows(4).rposition(|w| w == [17, 1, 4, 0]).unwrap();
        cut[entry + 8..entry + 12].copy_from_slice(&at);
        assert!(PlainSource::open(&d.file("cut.tif", &cut)).is_err());
    }

    /// Scale and description come from the TIFF's own tags.
    #[test]
    fn tiff_calibration_tags() {
        let d = TestDir::new("plain-mpp");
        let mpp = |tags: Dir| {
            let mut dir = raw_dir(3, 2, 1, &[8], 2, vec![vec![9; 6]]);
            tags.into_iter().for_each(|(t, v)| set(&mut dir, t, v));
            let i = PlainSource::open(&d.file("m.tif", &tiff(&[dir]))).unwrap().info;
            (i.mpp_x, i.mpp_y, i.calibrated)
        };
        assert_eq!(mpp(vec![(282, V::Ratio(80_000, 2)), (283, V::Ratio(20_000, 1)), (296, short(3))]), (0.25, 0.5, true));
        assert_eq!(mpp(vec![(282, V::Ratio(50_800, 1)), (283, V::Ratio(25_400, 1))]), (0.5, 1.0, true), "inches by default");
        assert_eq!(mpp(vec![(282, V::Ratio(2, 1)), (283, V::Ratio(4, 1)), (296, short(1)), (270, V::Ascii("ImageJ=1.5\nunit=micron".into()))]), (0.5, 0.25, true));
        assert_eq!(mpp(vec![(282, V::Ratio(5, 0)), (283, V::Ratio(5, 0)), (296, short(3))]), (1.0, 1.0, false));
        assert_eq!(mpp(vec![(270, V::Ascii("Aperio|MPP = 0.25".into()))]), (0.25, 0.25, true));
    }

    #[test]
    fn calibration_rules() {
        let m = |x, y, unit, desc: &str| mpp_from_resolution(x, y, unit, desc);
        assert_eq!(m(Some(20_000.0), Some(40_000.0), Some(3), ""), Some((0.5, 0.25)));
        // one direction missing or implausible: the other counts for both
        assert_eq!(m(Some(20_000.0), None, Some(3), ""), Some((0.5, 0.5)));
        assert_eq!(m(Some(20_000.0), Some(0.0), Some(3), ""), Some((0.5, 0.5)));
        assert_eq!(m(Some(20_000.0), Some(72.0), Some(3), ""), Some((0.5, 0.5)));
        assert_eq!(m(Some(72.0), Some(20_000.0), Some(3), ""), Some((0.5, 0.5)));
        assert_eq!(m(Some(-1.0), Some(20_000.0), Some(3), ""), None);
        assert_eq!(m(Some(f64::INFINITY), None, Some(3), ""), None);
        // the plausible range: above 0.001, up to 50 µm/px
        assert_eq!(m(Some(200.0), None, Some(3), ""), Some((50.0, 50.0)));
        assert_eq!(m(Some(199.0), None, Some(3), ""), None);
        assert_eq!(m(Some(5e6), None, Some(3), ""), Some((0.002, 0.002)));
        assert_eq!(m(Some(1e7), None, Some(3), ""), None);
        // ImageJ units, per pixel
        for (unit, per, want) in [("micron", 4.0, 0.25), ("microns", 4.0, 0.25), ("um", 4.0, 0.25), ("µm", 4.0, 0.25), ("\\u00B5m", 4.0, 0.25), ("mm", 4000.0, 0.25), ("nm", 0.004, 0.25), ("cm", 40_000.0, 0.25)] {
            assert_eq!(m(Some(per), Some(per), Some(1), &format!("ImageJ=1.5\n unit={unit}\nmode=x")), Some((want, want)), "{unit}");
        }
        assert_eq!(m(Some(4.0), None, Some(1), "unit=inch"), None);
        // an implausible MPP in the description falls back to the tags
        assert_eq!(m(Some(40_000.0), None, Some(3), "Aperio|MPP = 0"), Some((0.25, 0.25)));
        assert_eq!(m(None, None, None, "a\nmpp=0.5\nb"), Some((0.5, 0.5)));
    }

    /// PNG, BMP and JPEG headers, written by hand.
    #[test]
    fn density_in_headers() {
        let png = |chunks: &[(&[u8], Vec<u8>)]| {
            let mut v = b"\x89PNG\r\n\x1a\n".to_vec();
            for (ty, data) in chunks {
                v.extend_from_slice(&(data.len() as u32).to_be_bytes());
                v.extend_from_slice(ty);
                v.extend_from_slice(data);
                v.extend_from_slice(&[0; 4]);
            }
            v
        };
        let phys = |x: u32, y: u32, unit: u8| [&x.to_be_bytes()[..], &y.to_be_bytes(), &[unit]].concat();
        let m = |chunks: &[(&[u8], Vec<u8>)]| mpp_from_header(&png(chunks));
        let ihdr = || (&b"IHDR"[..], vec![1; 13]);
        assert_eq!(m(&[ihdr(), (b"pHYs", phys(4_000_000, 2_000_000, 1))]), Some((0.25, 0.5)));
        assert_eq!(m(&[ihdr(), (b"tEXt", vec![0; 5]), (b"pHYs", phys(2_000_000, 0, 1))]), Some((0.5, 0.5)));
        assert_eq!(m(&[ihdr(), (b"pHYs", phys(4_000_000, 4_000_000, 0))]), None, "unit 0: only an aspect ratio");
        assert_eq!(m(&[ihdr(), (b"pHYs", phys(0, 4_000_000, 1))]), None);
        assert_eq!(m(&[ihdr(), (b"IDAT", vec![0; 5]), (b"pHYs", phys(4_000_000, 4_000_000, 1))]), None, "after the pixels it doesn't count");
        assert_eq!(m(&[ihdr(), (b"IEND", vec![]), (b"pHYs", phys(4_000_000, 4_000_000, 1))]), None);
        let whole = png(&[ihdr(), (b"pHYs", phys(4_000_000, 2_000_000, 1))]);
        (0..whole.len() - 4).for_each(|n| assert_eq!(mpp_from_header(&whole[..n]), None, "{n} bytes"));

        let bmp = |x: i32, y: i32| {
            let mut v = vec![0u8; 46];
            v[..2].copy_from_slice(b"BM");
            v[38..42].copy_from_slice(&x.to_le_bytes());
            v[42..46].copy_from_slice(&y.to_le_bytes());
            v
        };
        assert_eq!(mpp_from_header(&bmp(4_000_000, 2_000_000)), Some((0.25, 0.5)));
        assert_eq!(mpp_from_header(&bmp(4_000_000, 0)), Some((0.25, 0.25)));
        assert_eq!(mpp_from_header(&bmp(0, 4_000_000)), None);
        assert_eq!(mpp_from_header(&bmp(-5, 4_000_000)), None);
        assert_eq!(mpp_from_header(&bmp(2835, 2835)), None, "72 dpi");
        assert_eq!(mpp_from_header(&bmp(4_000_000, 2_000_000)[..45]), None);

        let jfif = |unit: u8, x: u16, y: u16| [&[0xFF, 0xE0, 0, 16][..], b"JFIF\0\x01\x01", &[unit], &x.to_be_bytes(), &y.to_be_bytes(), &[0, 0]].concat();
        let j = |segs: &[Vec<u8>]| mpp_from_header(&[&[0xFF, 0xD8][..], &segs.concat()].concat());
        assert_eq!(j(&[jfif(2, 20_000, 40_000)]), Some((0.5, 0.25)), "per cm");
        assert_eq!(j(&[jfif(1, 50_800, 25_400)]), Some((0.5, 1.0)), "per inch");
        assert_eq!(j(&[jfif(0, 20_000, 20_000)]), None, "only an aspect ratio");
        assert_eq!(j(&[vec![0xFF, 0xDA, 0, 2], jfif(2, 20_000, 40_000)]), None, "after the scan header it doesn't count");
        assert_eq!(j(&[vec![0xFF, 0xFE, 0, 5, 1, 2, 3], jfif(2, 20_000, 40_000)]), Some((0.5, 0.25)), "after a comment");
        // EXIF (big-endian here) goes before JFIF, unless it has no density
        let exif = |tags: &[(u16, u16, u32)], extra: &[u32]| {
            let mut t = [&b"MM\0*"[..], &8u32.to_be_bytes(), &(tags.len() as u16).to_be_bytes()].concat();
            tags.iter().for_each(|(tag, ty, v)| {
                t.extend_from_slice(&[&tag.to_be_bytes()[..], &ty.to_be_bytes(), &1u32.to_be_bytes()].concat());
                if *ty == 3 { t.extend_from_slice(&[(*v >> 8) as u8, *v as u8, 0, 0]) } else { t.extend_from_slice(&v.to_be_bytes()) }
            });
            t.extend_from_slice(&[0; 4]);
            extra.iter().for_each(|v| t.extend_from_slice(&v.to_be_bytes()));
            [&[0xFF, 0xE1][..], &(t.len() as u16 + 8).to_be_bytes(), b"Exif\0\0", &t].concat()
        };
        let both = [(282, 5, 50), (283, 5, 58), (296, 3, 3)];
        assert_eq!(j(&[jfif(2, 20_000, 20_000), exif(&both, &[80_000, 2, 10_000, 1])]), Some((0.25, 1.0)));
        assert_eq!(j(&[exif(&both, &[80_000, 0, 10_000, 1]), jfif(2, 20_000, 20_000)]), Some((0.5, 0.5)), "a zero denominator is skipped");
        assert_eq!(j(&[exif(&[(282, 4, 40_000), (296, 3, 3)], &[])]), Some((0.25, 0.25)), "a whole number");
        assert_eq!(j(&[exif(&[(282, 2, 40_000), (296, 3, 3)], &[])]), None, "text isn't a density");
    }

    /// A scale in a photo's header is used when it's opened.
    #[test]
    fn a_jpeg_opens_with_its_scale() {
        let d = TestDir::new("plain-density");
        let mut j = fixtures::jpeg(&fixtures::ramp(16, 8, 90));
        let (at, _) = fixtures::segment(&j, 0xE0);
        j[at + 11..at + 16].copy_from_slice(&[2, 0x4E, 0x20, 0x9C, 0x40]); // 20 000 and 40 000 per cm
        let i = PlainSource::open(&d.file("a.jpg", &j)).unwrap().info;
        assert_eq!((i.mpp_x, i.mpp_y, i.calibrated), (0.5, 0.25, true));
    }

    /// Photos taken sideways (EXIF orientation) are turned upright.
    #[test]
    fn exif_orientation() {
        let d = TestDir::new("plain-turn");
        let img = fixtures::ramp(48, 16, 90);
        let j = fixtures::jpeg(&img);
        let exif = [&b"Exif\0\0II*\0"[..], &[8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0]].concat();
        let turned = [&j[..2], &[0xFF, 0xE1, 0, exif.len() as u8 + 2], &exif, &j[2..]].concat();
        let s = PlainSource::open(&d.file("p.jpg", &turned)).unwrap();
        assert_eq!((s.info.width, s.info.height), (16, 48));
        // 6: the stored picture is turned 90° clockwise, so its left edge is on top
        let want = RgbImage::from_fn(16, 48, |x, y| *fixtures::decode(&j).get_pixel(y, 15 - x));
        assert!(s.tile(6, 0, 0, 0).unwrap() == want);
    }

    /// Transparent parts blend into white.
    #[test]
    fn half_transparent_png() {
        let img = image::RgbaImage::from_fn(2, 1, |x, _| image::Rgba([100, 200, 0, if x == 0 { 51 } else { 255 }]));
        let rgb = flatten_alpha(DynamicImage::ImageRgba8(img));
        assert_eq!(rgb.into_raw(), [224, 244, 204, 100, 200, 0]);
    }

    /// Tiles of the smaller levels, the level list and the thumbnail.
    #[test]
    fn levels_tiles_and_thumbnail() {
        let d = TestDir::new("plain-levels");
        let img = fixtures::ramp(1200, 700, 60);
        let p = d.0.join("a.png");
        img.save(&p).unwrap();
        let s = PlainSource::open(p.to_str().unwrap()).unwrap();
        // only levels a tile can fill are listed: 1200, 600 and 300, not 150
        assert_eq!(s.info.levels.iter().map(|l| (l.width, l.height, l.downsample)).collect::<Vec<_>>(), [(1200, 700, 1.0), (600, 350, 2.0), (300, 175, 4.0)]);
        assert!(s.tile(11, 3, 1, 0).unwrap() == window(&img, 768, 256, 256, 256));
        assert!(s.tile(11, 4, 2, 0).unwrap() == window(&img, 1024, 512, 176, 188));
        // 4 × smaller: the pixel at (290, 170) covers 1160…1163, 680…683
        let p = s.tile(9, 1, 0, 0).unwrap().get_pixel(290 - 256, 170).0;
        assert!(p[1].abs_diff((1161.5 * 255.0 / 1200.0) as u8) <= 1 && p[2].abs_diff((681.5 * 255.0 / 700.0) as u8) <= 1, "{p:?}");
        let t = s.associated("thumbnail").unwrap();
        assert_eq!(t.dimensions(), (512, 299));
        let p = t.get_pixel(256, 149).0;
        assert!(p[1].abs_diff(127) <= 1 && p[2].abs_diff(127) <= 1, "{p:?}");
        assert!(s.overview(600, 0).unwrap() == s.pyr.crop(1, 0, 0, 600, 350).unwrap(), "a level of that very size is used as it is");
        assert_eq!(s.overview(5000, 0).unwrap().dimensions(), (1200, 700), "never enlarged");
        assert!(max_diff(&s.overview(5000, 0).unwrap(), &img) == 0);
    }

    /// Large images go to disk; a finished pyramid is found again, an unfinished one isn't.
    #[test]
    fn disk_pyramids() {
        let d = TestDir::new("plain-disk");
        let path = d.file("big.png", b"not opened here");
        let dir = cache_dir("plain").join(cache_key(&path));
        // one row more than 64 Mpx
        let (on_disk, canvas) = level0_canvas(&path, 8192, 8193).unwrap();
        assert!(matches!(canvas, Canvas::Disk { .. }) && canvas.size() == (8192, 8193));
        assert_eq!(on_disk.as_ref().map(|b| b.path()), Some(dir.as_path()));
        assert!(cached_disk_pyramid(&path).is_none(), "not finished");
        drop(canvas);
        std::fs::write(dir.join("complete"), "8192 8193").unwrap();
        let again = level0_canvas(&path, 8192, 8193).unwrap();
        assert!(!dir.join("complete").exists(), "starting again takes the mark away");
        let (build, canvas) = again;
        drop(canvas);
        drop(build);
        assert!(!dir.exists(), "never finished: nothing stays");
        assert!(level0_canvas(&path, 1 << 18, (1 << 18) + 1).is_err(), "more than 2^36 px");
        let (on_disk, canvas) = level0_canvas(&path, 30, 20).unwrap();
        assert!(matches!(canvas, Canvas::Mem(_)) && on_disk.is_none() && !dir.exists());
    }

    /// The disk cache keeps the five most recently used pyramids (and the new one makes six).
    #[test]
    fn old_disk_pyramids_are_removed() {
        let d = TestDir::new("plain-prune");
        let at = |p: &Path, s: u64| File::options().write(true).open(p).unwrap().set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000 + s)).unwrap();
        let names = || {
            let mut v: Vec<String> = std::fs::read_dir(&d.0).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into()).collect();
            v.sort();
            v
        };
        for (i, name) in ["e", "b", "g", "a", "f"].iter().enumerate() {
            std::fs::create_dir(d.0.join(name)).unwrap();
            touch(&d.0.join(name));
            at(&d.0.join(name).join("used"), i as u64);
        }
        std::fs::write(d.0.join("file"), b"").unwrap();
        prune_disk_cache(&d.0);
        assert_eq!(names(), ["a", "b", "e", "f", "file", "g"], "five are kept");
        for (i, name) in ["c", "d"].iter().enumerate() {
            std::fs::create_dir(d.0.join(name)).unwrap();
            touch(&d.0.join(name));
            at(&d.0.join(name).join("used"), 10 + i as u64);
        }
        prune_disk_cache(&d.0);
        assert_eq!(names(), ["a", "c", "d", "f", "file", "g"], "the two used longest ago are gone");
        prune_disk_cache(&d.0.join("missing"));
    }

    #[test]
    fn sample_layouts() {
        let rgb = |v: Vec<u8>, ct, n| samples_to_rgb(DecodingResult::U8(v), ct, n, None, false);
        assert_eq!(rgb(vec![1, 99, 2, 99], ColorType::GrayA(8), 2).unwrap(), [1, 1, 1, 2, 2, 2]);
        assert_eq!(rgb(vec![1, 2, 3, 4, 5, 6, 7, 8], ColorType::Multiband { bit_depth: 8, num_samples: 4 }, 2).unwrap(), [1, 2, 3, 5, 6, 7]);
        assert_eq!(rgb(vec![0, 51, 255, 155, 9], ColorType::CMYKA(8), 1).unwrap(), [100, 80, 0]);
        assert!(rgb(vec![1, 2], ColorType::Multiband { bit_depth: 8, num_samples: 2 }, 1).is_err());
        assert!(rgb(vec![1, 2, 3, 4, 5], ColorType::RGB(8), 2).is_err(), "too few samples");
        assert_eq!(rgb(vec![1, 2, 3, 4, 5, 6, 7], ColorType::RGB(8), 2).unwrap(), [1, 2, 3, 4, 5, 6], "padding is left out");
        assert!(rgb(vec![1], ColorType::Palette(8), 1).is_err(), "no colour map");
        // an index past the end of the map is its last colour
        let map: Vec<u16> = [1u16, 2, 3, 4, 5, 6].map(|v| v << 8).into();
        assert_eq!(samples_to_rgb(DecodingResult::U8(vec![9]), ColorType::Palette(8), 1, Some(&map), false).unwrap(), [2, 4, 6]);
        assert!(samples_to_rgb(DecodingResult::F32(vec![0.5]), ColorType::Gray(32), 1, None, false).is_err());
    }
}
