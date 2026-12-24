//! Hamamatsu NDPI focal planes (z-stacks), read directly from the TIFF directories.
//!
//! OpenSlide only exposes the plane at z offset 0. An NDPI z-stack stores every plane as its own
//! set of IFDs (tag 65424 = focal-plane offset in nm, 65421 = source lens). Each full-size level
//! is ONE baseline JPEG with restart markers; tag 65426 lists where every restart interval starts
//! (relative to the strip). An interval is `DRI` MCUs of one MCU row, and the rows divide into a
//! whole number of intervals, so a column of intervals stacked vertically is a valid JPEG of its
//! own: we copy the header, patch the SOF size, concatenate the intervals with renumbered RST
//! markers and decode that "block". Blocks are LRU-cached. Small levels without 65426 are
//! decoded whole.
//!
//! It also reads whole single-plane slides for `NdpiSource` (ndpi_source.rs), where OpenSlide
//! isn't available (iOS): `open(path, 0, 0)` takes the size from the file.
//!
//! Limits: classic TIFF offsets only (files < 4 GiB); bigger files fall back to one plane.
//! Owner: formats builder.

use std::fs::File;
use std::sync::{Arc, Mutex};

use image::{imageops::FilterType, RgbImage};

use super::cache::Lru;

const TAG_WIDTH: u16 = 256;
const TAG_HEIGHT: u16 = 257;
const TAG_STRIP_OFFSETS: u16 = 273;
const TAG_STRIP_BYTES: u16 = 279;
const TAG_SOURCE_LENS: u16 = 65421;
const TAG_Z_OFFSET: u16 = 65424;
const TAG_MCU_STARTS: u16 = 65426;
const TAG_MCU_STARTS_HIGH: u16 = 65432;

/// MCU rows per decoded block (×8 or ×16 px).
const BLOCK_MCU_ROWS: u32 = 32;
const BLOCK_CACHE_BYTES: usize = 160 * 1024 * 1024;
/// Largest level decoded whole (levels without restart offsets).
const MAX_WHOLE_PIXELS: u64 = 64 * 1024 * 1024;

fn read_at(f: &File, buf: &mut [u8], off: u64) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        f.read_exact_at(buf, off).map_err(|e| e.to_string())
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        let mut done = 0;
        while done < buf.len() {
            let n = f.seek_read(&mut buf[done..], off + done as u64).map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("unexpected end of file".into());
            }
            done += n;
        }
        Ok(())
    }
}

fn read_vec(f: &File, off: u64, len: usize) -> Result<Vec<u8>, String> {
    // before allocating: a damaged length can ask for gigabytes, and a failed allocation ends the app
    if off.saturating_add(len as u64) > f.metadata().map_err(|e| e.to_string())?.len() {
        return Err("unexpected end of file".into());
    }
    let mut v = vec![0u8; len];
    read_at(f, &mut v, off)?;
    Ok(v)
}

// ---------------------------------------------------------------- TIFF directory parsing

/// One IFD entry: type, count, and the 4-byte value/offset field.
#[derive(Clone, Copy, Debug)]
struct Entry {
    ty: u16,
    count: u32,
    value: u32,
}

#[derive(Debug, Default)]
struct Ifd {
    entries: Vec<(u16, Entry)>,
}

impl Ifd {
    fn get(&self, tag: u16) -> Option<Entry> {
        self.entries.iter().find(|(t, _)| *t == tag).map(|(_, e)| *e)
    }
    fn u32(&self, tag: u16) -> Option<u32> {
        let e = self.get(tag)?;
        (e.count == 1).then_some(match e.ty {
            3 => e.value & 0xffff,
            _ => e.value,
        })
    }
    fn i32(&self, tag: u16) -> Option<i32> {
        self.get(tag).filter(|e| e.count == 1).map(|e| e.value as i32)
    }
    fn f32(&self, tag: u16) -> Option<f32> {
        self.get(tag).filter(|e| e.count == 1 && e.ty == 11).map(|e| f32::from_bits(e.value))
    }
}

fn parse_ifds(f: &File, file_len: u64) -> Result<Vec<Ifd>, String> {
    let head = read_vec(f, 0, 8)?;
    if &head[0..4] != b"II*\0" {
        return Err("not a little-endian classic TIFF".into());
    }
    let mut off = u32::from_le_bytes(head[4..8].try_into().unwrap()) as u64;
    let mut out = Vec::new();
    while off != 0 && off + 2 <= file_len && out.len() < 256 {
        let n = u16::from_le_bytes(read_vec(f, off, 2)?.try_into().unwrap()) as usize;
        let body = read_vec(f, off + 2, n * 12 + 4)?;
        let mut ifd = Ifd::default();
        for k in 0..n {
            let e = &body[k * 12..k * 12 + 12];
            let tag = u16::from_le_bytes([e[0], e[1]]);
            let ty = u16::from_le_bytes([e[2], e[3]]);
            let count = u32::from_le_bytes(e[4..8].try_into().unwrap());
            let value = u32::from_le_bytes(e[8..12].try_into().unwrap());
            ifd.entries.push((tag, Entry { ty, count, value }));
        }
        off = u32::from_le_bytes(body[n * 12..n * 12 + 4].try_into().unwrap()) as u64;
        out.push(ifd);
    }
    Ok(out)
}

fn read_u32_array(f: &File, e: Entry) -> Result<Vec<u32>, String> {
    if e.ty != 4 && e.ty != 13 {
        return Err("unexpected tag type".into());
    }
    if e.count == 1 {
        return Ok(vec![e.value]);
    }
    let raw = read_vec(f, e.value as u64, e.count as usize * 4)?;
    Ok(raw.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().unwrap())).collect())
}

// ---------------------------------------------------------------- JPEG header

/// The header of a level's JPEG (SOI … end of SOS) and what we need to cut it into blocks.
#[derive(Clone, Debug)]
pub struct JpegHeader {
    pub bytes: Vec<u8>,
    /// offset of the SOF height field (width follows)
    pub sof_size_pos: usize,
    pub mcu_w: u32,
    pub mcu_h: u32,
    /// restart interval in MCUs (0 = none)
    pub restart: u32,
}

/// Parse a baseline JPEG header up to (and including) the SOS segment.
pub fn parse_jpeg_header(b: &[u8]) -> Result<JpegHeader, String> {
    if !b.starts_with(&[0xFF, 0xD8]) {
        return Err("no JPEG SOI".into());
    }
    let mut i = 2;
    let (mut sof, mut mcu, mut restart) = (None, None, 0u32);
    while i + 4 <= b.len() {
        if b[i] != 0xFF {
            return Err("bad JPEG marker".into());
        }
        let m = b[i + 1];
        let len = u16::from_be_bytes([b[i + 2], b[i + 3]]) as usize;
        if len < 2 || i + 2 + len > b.len() {
            return Err("truncated JPEG header".into());
        }
        let seg = &b[i + 4..i + 2 + len];
        match m {
            0xC0 | 0xC1 => {
                // P, Y, X, Nf, then (id, HV, Tq) × Nf
                let nf = *seg.get(5).ok_or("bad JPEG frame header")? as usize;
                if seg.len() < 6 + nf * 3 {
                    return Err("bad JPEG frame header".into());
                }
                let (mut hmax, mut vmax) = (1u32, 1u32);
                for c in 0..nf {
                    let hv = seg[6 + c * 3 + 1];
                    hmax = hmax.max((hv >> 4) as u32);
                    vmax = vmax.max((hv & 15) as u32);
                }
                sof = Some(i + 5);
                mcu = Some((8 * hmax, 8 * vmax));
            }
            0xC2 | 0xC3 | 0xC5..=0xC7 | 0xC9..=0xCB | 0xCD..=0xCF => return Err("not a baseline JPEG".into()),
            0xDD if seg.len() < 2 => return Err("bad JPEG restart interval".into()),
            0xDD => restart = u16::from_be_bytes([seg[0], seg[1]]) as u32,
            0xDA => {
                let (sof_size_pos, (mcu_w, mcu_h)) = (sof.ok_or("JPEG without SOF")?, mcu.unwrap());
                return Ok(JpegHeader { bytes: b[..i + 2 + len].to_vec(), sof_size_pos, mcu_w, mcu_h, restart });
            }
            _ => {}
        }
        i += 2 + len;
    }
    Err("JPEG header without SOS".into())
}

/// Assemble a JPEG of `w` × `h` from a header and restart intervals (each without its trailing
/// RST marker). Intervals are joined with RST0…RST7 in sequence.
pub fn assemble_jpeg(h: &JpegHeader, w: u32, ht: u32, intervals: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::with_capacity(h.bytes.len() + intervals.iter().map(|v| v.len() + 2).sum::<usize>() + 2);
    out.extend_from_slice(&h.bytes);
    out[h.sof_size_pos..h.sof_size_pos + 2].copy_from_slice(&(ht as u16).to_be_bytes());
    out[h.sof_size_pos + 2..h.sof_size_pos + 4].copy_from_slice(&(w as u16).to_be_bytes());
    for (k, iv) in intervals.iter().enumerate() {
        if k > 0 {
            out.extend_from_slice(&[0xFF, 0xD0 + ((k - 1) % 8) as u8]);
        }
        out.extend_from_slice(iv);
    }
    out.extend_from_slice(&[0xFF, 0xD9]);
    out
}

/// Drop a trailing RSTn / EOI marker from an interval's bytes.
fn strip_marker(mut v: Vec<u8>) -> Vec<u8> {
    let n = v.len();
    if n >= 2 && v[n - 2] == 0xFF && ((0xD0..=0xD7).contains(&v[n - 1]) || v[n - 1] == 0xD9) {
        v.truncate(n - 2);
    }
    v
}

fn decode_jpeg(bytes: &[u8]) -> Result<RgbImage, String> {
    image::load_from_memory_with_format(bytes, image::ImageFormat::Jpeg).map(|i| i.to_rgb8()).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------- planes and levels

#[derive(Debug)]
struct Restart {
    header: JpegHeader,
    starts: Vec<u32>,
    /// interval width in px, intervals per MCU row, MCU rows
    iw: u32,
    cols: u32,
    rows: u32,
}

#[derive(Debug)]
struct Level {
    width: u32,
    height: u32,
    strip_off: u64,
    strip_len: u64,
    restart: Option<Restart>,
}

#[derive(Debug)]
struct Plane {
    z_nm: f64,
    /// full resolution first
    levels: Vec<Level>,
}

/// The focal planes of an NDPI file (only built when there are at least two).
pub struct NdpiZStack {
    file: File,
    width: u32,
    height: u32,
    planes: Vec<Plane>,
    blocks: Mutex<Lru<(usize, usize, u32, u32), Arc<RgbImage>>>,
    /// Shrink with an area average instead of Triangle (`set_area_average`).
    area_average: bool,
}

impl NdpiZStack {
    /// Read the plane layout. `expect_w`/`expect_h` is OpenSlide's level-0 size: `Ok(None)` when the
    /// file has a single plane, a different size or a layout this reader doesn't handle, so the caller
    /// keeps OpenSlide's single plane. With `expect_w == 0` (no OpenSlide) the size comes from the file
    /// and one plane is enough.
    pub fn open(path: &str, expect_w: i64, expect_h: i64) -> Result<Option<NdpiZStack>, String> {
        let file = File::open(path).map_err(|e| e.to_string())?;
        let len = file.metadata().map_err(|e| e.to_string())?.len();
        if len > u32::MAX as u64 {
            return Ok(None); // NDPI's 64-bit offset extension is not handled here
        }
        let ifds = parse_ifds(&file, len)?;
        let mut planes: Vec<Plane> = Vec::new();
        for ifd in &ifds {
            let Some(lens) = ifd.f32(TAG_SOURCE_LENS) else { continue };
            if lens <= 0.0 || ifd.get(TAG_MCU_STARTS_HIGH).is_some() {
                continue; // macro (-1) / map (-2), or >4 GiB offsets
            }
            let z = ifd.i32(TAG_Z_OFFSET).unwrap_or(0) as f64;
            let (Some(w), Some(h), Some(so), Some(sb)) =
                (ifd.u32(TAG_WIDTH), ifd.u32(TAG_HEIGHT), ifd.u32(TAG_STRIP_OFFSETS), ifd.u32(TAG_STRIP_BYTES))
            else {
                continue;
            };
            let restart = match ifd.get(TAG_MCU_STARTS) {
                Some(e) => {
                    let starts = read_u32_array(&file, e)?;
                    let head_len = (*starts.first().unwrap_or(&0) as usize).min(sb as usize).min(1 << 20);
                    let header = parse_jpeg_header(&read_vec(&file, so as u64, head_len)?)?;
                    let mcus_per_row = w.div_ceil(header.mcu_w);
                    let rows = h.div_ceil(header.mcu_h);
                    if header.restart == 0 || mcus_per_row % header.restart != 0 {
                        return Ok(None);
                    }
                    let cols = mcus_per_row / header.restart;
                    if cols as u64 * rows as u64 != starts.len() as u64 {
                        return Ok(None);
                    }
                    Some(Restart { iw: header.restart * header.mcu_w, header, starts, cols, rows })
                }
                None => None,
            };
            let level = Level { width: w, height: h, strip_off: so as u64, strip_len: sb as u64, restart };
            match planes.iter_mut().find(|p| p.z_nm == z) {
                Some(p) => p.levels.push(level),
                None => planes.push(Plane { z_nm: z, levels: vec![level] }),
            }
        }
        if planes.is_empty() || (planes.len() < 2 && expect_w != 0) {
            return Ok(None);
        }
        for p in planes.iter_mut() {
            p.levels.sort_by(|a, b| b.width.cmp(&a.width));
            let l0 = &p.levels[0];
            if expect_w != 0 && (l0.width as i64 != expect_w || l0.height as i64 != expect_h) {
                return Ok(None);
            }
            // the full-resolution level must be readable in pieces
            if l0.restart.is_none() && l0.width as u64 * l0.height as u64 > MAX_WHOLE_PIXELS {
                return Ok(None);
            }
        }
        planes.sort_by(|a, b| a.z_nm.total_cmp(&b.z_nm));
        Ok(Some(NdpiZStack {
            file,
            width: planes[0].levels[0].width,
            height: planes[0].levels[0].height,
            planes,
            blocks: Mutex::new(Lru::new(BLOCK_CACHE_BYTES)),
            area_average: false,
        }))
    }

    /// Serve OpenSlide's NDPI levels. Between the native levels (1, 4, 16, 64) OpenSlide adds 2×, 8×,
    /// … (and one 2× below the coarsest) by decoding the JPEGs at reduced size (libjpeg DCT scaling),
    /// then resizes from the nearest. An area average down to that level matches the scaled decode to
    /// ~0.3 per channel, where resizing straight from the native level differs by 1–2.4. `NdpiSource`
    /// turns it on; the desktop's extra focal planes (`OpenSlideSource`) are unchanged.
    pub fn set_area_average(&mut self, on: bool) {
        self.area_average = on;
    }

    /// Full-resolution size (of the first plane; every plane has the same).
    pub fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    /// The native levels of `plane` (index into `offsets_nm`), full resolution first.
    pub fn level_sizes(&self, plane: usize) -> Vec<(u32, u32)> {
        self.planes.get(plane).map(|p| p.levels.iter().map(|l| (l.width, l.height)).collect()).unwrap_or_default()
    }

    /// Focal offsets in nm, ascending (the order `region`'s `plane` refers to).
    pub fn offsets_nm(&self) -> Vec<f64> {
        self.planes.iter().map(|p| p.z_nm).collect()
    }

    /// One block of a level: a column of restart intervals `col`, MCU rows from `rb * BLOCK_MCU_ROWS`.
    fn block(&self, plane: usize, level: usize, col: u32, rb: u32) -> Result<Arc<RgbImage>, String> {
        let key = (plane, level, col, rb);
        if let Some(b) = self.blocks.lock().unwrap().get(&key) {
            return Ok(b);
        }
        let l = &self.planes[plane].levels[level];
        let img = match &l.restart {
            Some(r) => {
                let r0 = rb * BLOCK_MCU_ROWS;
                let r1 = (r0 + BLOCK_MCU_ROWS).min(r.rows);
                let bw = r.iw.min(l.width - col * r.iw);
                let bh = ((r1 - r0) * r.header.mcu_h).min(l.height - r0 * r.header.mcu_h);
                let n = r.starts.len();
                let mut ivs = Vec::with_capacity((r1 - r0) as usize);
                for row in r0..r1 {
                    let idx = (row * r.cols + col) as usize;
                    let s = r.starts[idx] as u64;
                    let e = if idx + 1 < n { r.starts[idx + 1] as u64 } else { l.strip_len };
                    if e <= s || e > l.strip_len {
                        return Err("bad NDPI restart offsets".into());
                    }
                    ivs.push(strip_marker(read_vec(&self.file, l.strip_off + s, (e - s) as usize)?));
                }
                let jpeg = assemble_jpeg(&r.header, bw, bh, &ivs);
                let img = decode_jpeg(&jpeg)?;
                if img.dimensions() != (bw, bh) {
                    image::imageops::crop_imm(&img, 0, 0, bw.min(img.width()), bh.min(img.height())).to_image()
                } else {
                    img
                }
            }
            None => {
                let raw = read_vec(&self.file, l.strip_off, l.strip_len as usize)?;
                let mut img = decode_jpeg(&raw)?;
                if img.dimensions() != (l.width, l.height) {
                    img = image::imageops::resize(&img, l.width, l.height, FilterType::Triangle);
                }
                img
            }
        };
        let img = Arc::new(img);
        self.blocks.lock().unwrap().put(key, img.clone(), img.as_raw().len() + 64);
        Ok(img)
    }

    /// Pixels (lx, ly, lw, lh) of a level, white outside the image.
    fn read_level(&self, plane: usize, level: usize, lx: i64, ly: i64, lw: u32, lh: u32) -> Result<RgbImage, String> {
        let l = &self.planes[plane].levels[level];
        let mut out = RgbImage::from_pixel(lw.max(1), lh.max(1), image::Rgb([255, 255, 255]));
        let x0 = lx.max(0) as u32;
        let y0 = ly.max(0) as u32;
        let x1 = ((lx + lw as i64).max(0) as u32).min(l.width);
        let y1 = ((ly + lh as i64).max(0) as u32).min(l.height);
        if x1 <= x0 || y1 <= y0 {
            return Ok(out);
        }
        let (bw, bh) = match &l.restart {
            Some(r) => (r.iw, BLOCK_MCU_ROWS * r.header.mcu_h),
            None => (l.width, l.height),
        };
        for rb in y0 / bh..=(y1 - 1) / bh {
            for col in x0 / bw..=(x1 - 1) / bw {
                let b = self.block(plane, level, col, rb)?;
                image::imageops::overlay(&mut out, &*b, (col * bw) as i64 - lx, (rb * bh) as i64 - ly);
            }
        }
        Ok(out)
    }

    /// The level-0 rectangle (x, y, w, h) of `plane` (index into `offsets_nm`) scaled to out_w × out_h.
    pub fn region(&self, plane: usize, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32) -> Result<RgbImage, String> {
        let p = self.planes.get(plane).ok_or("no such focal plane")?;
        if w <= 0 || h <= 0 || out_w == 0 || out_h == 0 {
            return Err("empty region".into());
        }
        let need = (w as f64 / out_w as f64).min(h as f64 / out_h as f64).max(1.0);
        // coarsest level that is still at least as fine as needed
        let mut best = 0;
        for (i, l) in p.levels.iter().enumerate() {
            let ds = self.width as f64 / l.width as f64;
            if ds <= need * 1.0001 {
                best = i;
            }
        }
        let l = &p.levels[best];
        let (dsx, dsy) = (self.width as f64 / l.width as f64, self.height as f64 / l.height as f64);
        let lx = (x as f64 / dsx).floor() as i64;
        let ly = (y as f64 / dsy).floor() as i64;
        let lw = (((x + w) as f64 / dsx).ceil() as i64 - lx).max(1) as u32;
        let lh = (((y + h) as f64 / dsy).ceil() as i64 - ly).max(1) as u32;
        if lw as u64 * lh as u64 > super::MAX_STITCH_PIXELS {
            return Err("region too large".into());
        }
        let mut img = self.read_level(plane, best, lx, ly, lw, lh)?;
        if self.area_average {
            // OpenSlide's in-between level: this one shrunk by k, as libjpeg's scaled decode would.
            // OpenSlide offers k = 2, 4, 8 while the level's size divides by k (VMS104's coarsest,
            // 682 × 344, only 2; VMS469's 496 × 480 all three), up to the next native level.
            let ds = self.width as f64 / l.width as f64;
            let next = p.levels.get(best + 1).map(|n| (self.width as f64 / n.width as f64 / ds).round() as u32).unwrap_or(u32::MAX);
            let mut k = 1u32;
            while k * 2 <= 8.min(next) && l.width % (k * 2) == 0 && l.height % (k * 2) == 0 && ds * (k * 2) as f64 <= need * 1.0001 {
                k *= 2;
            }
            if k > 1 {
                img = image::imageops::thumbnail(&img, lw.div_ceil(k), lh.div_ceil(k));
            }
        }
        Ok(if img.dimensions() == (out_w, out_h) { img } else { image::imageops::resize(&img, out_w, out_h, FilterType::Triangle) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Header parsing + reassembly round-trips a real baseline JPEG (one interval). Multi-interval
    /// files are covered by the real-slide test, which compares against OpenSlide.
    #[test]
    fn restart_blocks_reassemble() {
        let img = RgbImage::from_fn(64, 32, |x, y| image::Rgb([(x * 4) as u8, (y * 8) as u8, 100]));
        let mut jpg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpg, 95)
            .encode(img.as_raw(), 64, 32, image::ExtendedColorType::Rgb8)
            .unwrap();
        let h = parse_jpeg_header(&jpg).unwrap();
        assert!(h.mcu_w == 8 || h.mcu_w == 16);
        assert_eq!(&h.bytes[h.sof_size_pos..h.sof_size_pos + 4], &[0, 32, 0, 64]);
        // the single "interval" is everything after the header minus EOI
        let body = strip_marker(jpg[h.bytes.len()..].to_vec());
        let again = assemble_jpeg(&h, 64, 32, &[body]);
        assert_eq!(decode_jpeg(&again).unwrap(), decode_jpeg(&jpg).unwrap());
    }

    #[test]
    fn marker_stripping() {
        assert_eq!(strip_marker(vec![1, 2, 0xFF, 0xD3]), vec![1, 2]);
        assert_eq!(strip_marker(vec![1, 2, 0xFF, 0xD9]), vec![1, 2]);
        assert_eq!(strip_marker(vec![1, 0xFF, 0x00]), vec![1, 0xFF, 0x00]);
        let h = JpegHeader { bytes: vec![0xFF, 0xD8, 0, 0, 0, 0, 0], sof_size_pos: 3, mcu_w: 8, mcu_h: 8, restart: 1 };
        let j = assemble_jpeg(&h, 16, 8, &[vec![1], vec![2], vec![3]]);
        assert_eq!(&j[3..7], &[0, 8, 0, 16]);
        assert_eq!(&j[7..], &[1, 0xFF, 0xD0, 2, 0xFF, 0xD1, 3, 0xFF, 0xD9]);
    }

    use super::super::fixtures::{decode, jpeg, long, max_diff, ndpi_dir, ramp, restart_jpeg, set, tiff, window, Dir, TestDir, V};

    /// Two focal planes; level 0 is 360 × 600 in restart intervals of 120 × 8 px (three columns, and
    /// three blocks of 32 rows), level 1 is 90 × 150 as a plain JPEG. The red of each picture is
    /// 20 + 80 × plane + 40 × level, plane 0 being the lower one.
    fn two_planes() -> Vec<Dir> {
        let level = |z: i32, red: u8| [ndpi_dir(&ramp(360, 600, red), 40.0, z, 15), ndpi_dir(&ramp(90, 150, red + 40), 10.0, z, 0)];
        [level(600, 100), level(-600, 20)].concat()
    }

    fn open(d: &TestDir, dirs: &[Dir], w: i64, h: i64) -> Option<NdpiZStack> {
        NdpiZStack::open(&d.file("t.ndpi", &tiff(dirs)), w, h).unwrap()
    }

    /// Full resolution, across the borders of intervals, blocks and the slide: the same pixels as
    /// decoding the whole JPEG at once, and white outside the slide.
    #[test]
    fn full_resolution_reads_are_exact() {
        let d = TestDir::new("ndpi-exact");
        // 357 × 597: the last interval column and the last row are cut by the edge
        let img = ramp(357, 597, 60);
        let whole = decode(&restart_jpeg(&img, 15).0);
        assert!(max_diff(&whole, &img) <= 4, "the test file itself");
        let z = open(&d, &[ndpi_dir(&img, 40.0, 0, 15)], 0, 0).unwrap();
        assert_eq!(z.size(), (357, 597));
        for (x, y, w, h) in [(0, 0, 357, 597), (100, 250, 50, 20), (119, 255, 2, 2), (120, 256, 1, 1), (239, 511, 118, 86), (-10, -20, 40, 50), (350, 590, 20, 30), (-5, 250, 367, 10), (400, 10, 8, 8), (10, 597, 8, 8), (-8, 0, 8, 8)] {
            let r = z.region(0, x, y, w, h, w as u32, h as u32).unwrap();
            assert!(r == window(&whole, x, y, w as u32, h as u32), "{w} × {h} at {x}, {y}");
        }
        for (w, h, ow, oh) in [(0, 5, 5, 5), (5, 0, 5, 5), (-1, 5, 5, 5), (5, 5, 0, 5), (5, 5, 5, 0)] {
            assert!(z.region(0, 0, 0, w, h, ow, oh).is_err(), "{w} × {h} → {ow} × {oh}");
        }
        assert!(z.region(1, 0, 0, 8, 8, 8, 8).is_err(), "there is one plane");
    }

    /// Each focal plane shows its own picture, and zooming out by 4 switches to the smaller level.
    #[test]
    fn planes_and_levels() {
        let d = TestDir::new("ndpi-planes");
        let z = open(&d, &two_planes(), 360, 600).unwrap();
        assert_eq!(z.offsets_nm(), [-600.0, 600.0], "bottom to top, whatever the order in the file");
        assert_eq!(z.level_sizes(1), [(360, 600), (90, 150)]);
        assert_eq!(z.level_sizes(2), []);
        for (plane, red) in [(0, 20u8), (1, 100)] {
            let full = decode(&restart_jpeg(&ramp(360, 600, red), 15).0);
            let small = decode(&jpeg(&ramp(90, 150, red + 40)));
            assert!(z.region(plane, 200, 300, 64, 64, 64, 64).unwrap() == window(&full, 200, 300, 64, 64));
            assert!(z.region(plane, 120, 200, 120, 200, 30, 50).unwrap() == window(&small, 30, 50, 30, 50), "4 ×: the small level as it is");
            assert!(z.region(plane, -40, 560, 80, 80, 20, 20).unwrap() == window(&small, -10, 140, 20, 20), "4 × at the corner");
            // 2 ×: too coarse in the small level, so level 0 is shrunk
            let half = z.region(plane, 120, 200, 120, 200, 60, 100).unwrap();
            for (i, j) in [(0, 0), (59, 99), (20, 70)] {
                let p = half.get_pixel(i, j).0;
                let want = [red as f64, (120.0 + i as f64 * 2.0 + 0.5) * 255.0 / 360.0, (200.0 + j as f64 * 2.0 + 0.5) * 255.0 / 600.0];
                assert!((0..3).all(|c| (p[c] as f64 - want[c]).abs() < 5.0), "{p:?} at {i}, {j}, expected {want:?}");
            }
            // the two directions differ: the finer one decides
            let p = z.region(plane, 0, 0, 80, 80, 20, 40).unwrap();
            assert!(p.get_pixel(3, 3).0[0].abs_diff(red) < 5);
            let p = z.region(plane, 0, 0, 80, 80, 40, 20).unwrap();
            assert!(p.get_pixel(3, 3).0[0].abs_diff(red) < 5);
        }
        // enlarged: still level 0
        assert_eq!(z.region(0, 0, 0, 10, 10, 40, 40).unwrap().dimensions(), (40, 40));
        // a slide-sized read is refused before it is tried
        assert!(z.region(0, 0, 0, 8192, 8193, 8192, 8193).is_err());
        // and the rectangle is widened to whole small-level pixels: 2…6 touches two of them
        let p = z.region(0, 354, 0, 8, 8, 2, 2).unwrap();
        let small = decode(&jpeg(&ramp(90, 150, 60)));
        let want = image::imageops::resize(&window(&small, 88, 0, 3, 2), 2, 2, FilterType::Triangle);
        assert_eq!(p, want);
    }

    /// Which files are a focal stack this reader serves; the rest stay with OpenSlide's single plane.
    #[test]
    fn layouts_that_are_left_to_openslide() {
        let d = TestDir::new("ndpi-layouts");
        let a = ndpi_dir(&ramp(48, 32, 10), 40.0, 0, 3);
        let b = ndpi_dir(&ramp(48, 32, 90), 40.0, 500, 3);
        assert!(open(&d, &[a.clone(), b.clone()], 48, 32).is_some());
        assert!(open(&d, &[a.clone(), b.clone()], 48, 33).is_none(), "another height than OpenSlide's");
        assert!(open(&d, &[a.clone(), b.clone()], 47, 32).is_none(), "another width than OpenSlide's");
        assert!(open(&d, std::slice::from_ref(&a), 48, 32).is_none(), "one plane: nothing to add");
        assert_eq!(open(&d, std::slice::from_ref(&a), 0, 0).unwrap().offsets_nm(), [0.0], "one plane is enough without OpenSlide");
        assert!(open(&d, &[vec![(256, long(5))]], 0, 0).is_none(), "no Hamamatsu tags");

        // the macro photo (lens −1), the scan map (−2) and an unset lens are not focal planes
        for lens in [-1.0, -2.0, 0.0] {
            let photo = ndpi_dir(&ramp(48, 32, 90), lens, 500, 3);
            assert_eq!(open(&d, &[a.clone(), photo], 0, 0).unwrap().offsets_nm(), [0.0]);
        }
        // tag 65432 marks offsets beyond 4 GB
        let mut high = b.clone();
        set(&mut high, 65432, long(1));
        assert_eq!(open(&d, &[a.clone(), high], 0, 0).unwrap().offsets_nm(), [0.0]);
        // a directory without a picture is skipped
        for tag in [256, 257, 273, 279] {
            let mut bare = b.clone();
            bare.retain(|(t, _)| *t != tag);
            assert_eq!(open(&d, &[a.clone(), bare], 0, 0).unwrap().offsets_nm(), [0.0], "without tag {tag}");
        }

        // a restart table that doesn't fit the picture
        let (data, starts) = restart_jpeg(&ramp(48, 32, 10), 3);
        let mut short_list = a.clone();
        set(&mut short_list, 65426, V::Long(starts[..7].to_vec()));
        assert!(open(&d, &[short_list], 0, 0).is_none());
        let dri = data.windows(4).position(|w| w == [0xFF, 0xDD, 0, 4]).unwrap();
        for n in [0u8, 4] {
            let mut j = data.clone();
            j[dri + 5] = n;
            let mut dir = a.clone();
            set(&mut dir, 273, V::Data(vec![j]));
            assert!(open(&d, &[dir], 0, 0).is_none(), "restart interval {n} in rows of 6");
        }

        // full resolution in one piece is only for small slides (64 Mpx)
        let plain = |w: u32, h: u32| {
            let mut dir = ndpi_dir(&ramp(48, 32, 10), 40.0, 0, 0);
            set(&mut dir, 256, long(w));
            set(&mut dir, 257, long(h));
            open(&d, &[dir], 0, 0)
        };
        assert!(plain(8192, 8192).is_some());
        assert!(plain(8192, 8193).is_none());
    }

    /// Over 4 GB the offsets in the file no longer fit, so the planes would be read from the wrong places.
    #[cfg(unix)] // a file with a hole takes no disk space there
    #[test]
    fn files_over_4_gb_are_left_alone() {
        let d = TestDir::new("ndpi-4gb");
        let p = d.file("big.ndpi", &tiff(&[ndpi_dir(&ramp(48, 32, 10), 40.0, 0, 3)]));
        for (len, opens) in [(u32::MAX as u64, true), (1 << 32, false), (5 << 30, false)] {
            std::fs::OpenOptions::new().write(true).open(&p).unwrap().set_len(len).unwrap();
            assert_eq!(NdpiZStack::open(&p, 0, 0).unwrap().is_some(), opens, "{len} bytes");
        }
    }

    /// `set_area_average`: OpenSlide's in-between levels (2 ×, 4 ×, 8 ×) are averages of whole squares.
    #[test]
    fn area_average_levels() {
        let d = TestDir::new("ndpi-average");
        let open_plain = |w: u32, h: u32| {
            // fine stripes, which an average and a Triangle resize treat differently
            let img = RgbImage::from_fn(w, h, |x, y| image::Rgb([if x % 4 == 0 { 250 } else { 10 }, if y % 4 == 1 { 240 } else { 20 }, 80]));
            let mut z = open(&d, &[ndpi_dir(&img, 40.0, 0, 0)], 0, 0).unwrap();
            let plain = |z: &NdpiZStack, k: i64| z.region(0, 0, 0, 64, 64, 64 / k as u32, 64 / k as u32).unwrap();
            let before: Vec<_> = [2, 4, 8, 16].map(|k| plain(&z, k)).into();
            z.set_area_average(true);
            let after: Vec<_> = [2, 4, 8, 16].map(|k| plain(&z, k)).into();
            (decode(&jpeg(&img)), before, after)
        };
        let mean = |img: &RgbImage, k: u32| {
            RgbImage::from_fn(img.width() / k, img.height() / k, |x, y| {
                image::Rgb([0, 1, 2].map(|c| ((0..k * k).map(|i| img.get_pixel(x * k + i % k, y * k + i / k).0[c] as u32).sum::<u32>() as f64 / (k * k) as f64).round() as u8))
            })
        };
        let (whole, before, after) = open_plain(64, 64);
        for (i, k) in [2, 4, 8].into_iter().enumerate() {
            assert!(max_diff(&after[i], &mean(&whole, k)) <= 1, "{k} ×");
            assert_ne!(after[i], before[i], "{k} × without it");
        }
        // 16 ×: averaged to 8 × (the most libjpeg does), then resized
        assert_eq!(after[3], image::imageops::resize(&after[2], 4, 4, FilterType::Triangle));
        // a size that doesn't divide has no such level
        for (w, h) in [(65, 64), (64, 65)] {
            let (_, before, after) = open_plain(w, h);
            assert_eq!(before, after, "{w} × {h}");
        }
        // 68 divides by 4, not by 8
        let (whole, _, after) = open_plain(68, 68);
        let quarter = mean(&whole, 4);
        assert!(max_diff(&after[1], &window(&quarter, 0, 0, 16, 16)) <= 1);
        let want = image::imageops::resize(&window(&quarter, 0, 0, 16, 16), 8, 8, FilterType::Triangle);
        assert!(max_diff(&after[2], &want) <= 1, "8 × comes from the 4 × level");
    }

    /// A block read once is kept: the same place again doesn't go back to the file.
    #[test]
    fn blocks_are_cached() {
        let d = TestDir::new("ndpi-cache");
        let z = open(&d, &[ndpi_dir(&ramp(48, 32, 10), 40.0, 0, 3)], 0, 0).unwrap();
        let first = z.region(0, 0, 0, 20, 20, 20, 20).unwrap();
        std::fs::OpenOptions::new().write(true).open(d.0.join("t.ndpi")).unwrap().set_len(0).unwrap();
        assert_eq!(z.region(0, 0, 0, 20, 20, 20, 20).unwrap(), first);
        assert!(z.region(0, 24, 0, 20, 20, 20, 20).is_err(), "the other column was never read");
    }

    /// A strip that isn't the size the directory says is fitted to it, so levels stay aligned.
    #[test]
    fn a_small_level_of_another_size_is_stretched() {
        let d = TestDir::new("ndpi-stretch");
        let mut dir = ndpi_dir(&ramp(40, 20, 10), 40.0, 0, 0);
        set(&mut dir, 256, long(80));
        set(&mut dir, 257, long(40));
        let z = open(&d, &[dir], 0, 0).unwrap();
        let r = z.region(0, 0, 0, 80, 40, 80, 40).unwrap();
        assert!(r.get_pixel(79, 39).0[1] > 240 && r.get_pixel(40, 20).0[1].abs_diff(127) < 8, "{:?}", r.get_pixel(40, 20));
    }

    /// Restart offsets that go backwards, or past the end of the strip, are an error, not garbage.
    #[test]
    fn bad_restart_offsets() {
        let d = TestDir::new("ndpi-starts");
        let img = ramp(48, 32, 10);
        let (data, good) = restart_jpeg(&img, 3);
        let read = |starts: Vec<u32>| {
            let mut dir = ndpi_dir(&img, 40.0, 0, 3);
            set(&mut dir, 65426, V::Long(starts));
            open(&d, &[dir], 0, 0).unwrap().region(0, 0, 0, 48, 32, 48, 32)
        };
        assert!(read(good.clone()).is_ok());
        for (i, v) in [(3, good[2]), (3, good[2] - 1), (7, data.len() as u32), (7, data.len() as u32 + 1), (4, data.len() as u32 + 1)] {
            let mut s = good.clone();
            s[i] = v;
            assert_eq!(read(s).unwrap_err(), "bad NDPI restart offsets", "start {i} = {v}");
        }
    }

    /// JPEG headers, byte by byte.
    #[test]
    fn jpeg_headers() {
        let sof = |marker: u8, sampling: [u8; 3]| {
            let mut v = vec![0xFF, marker, 0, 17, 8, 0, 100, 0, 200, 3];
            (0..3).for_each(|i| v.extend_from_slice(&[i as u8 + 1, sampling[i], 0]));
            v
        };
        let sos: &[u8] = &[0xFF, 0xDA, 0, 12, 3, 1, 0, 2, 0, 3, 0, 0, 63, 0];
        let soi: &[u8] = &[0xFF, 0xD8];
        // 4:2:0, 4:2:2 and 4:4:4: MCUs of 16 × 16, 16 × 8 and 8 × 8 px; also 8 × 16
        for (sampling, mcu) in [([0x22, 0x11, 0x11], (16, 16)), ([0x21, 0x11, 0x11], (16, 8)), ([0x11, 0x11, 0x11], (8, 8)), ([0x11, 0x12, 0x11], (8, 16))] {
            let file = [soi, &[0xFF, 0xE0, 0, 4, 9, 9], &sof(0xC0, sampling), &[0xFF, 0xDD, 0, 4, 1, 2], sos, &[7, 7, 7]].concat();
            let h = parse_jpeg_header(&file).unwrap();
            assert_eq!((h.mcu_w, h.mcu_h, h.restart), (mcu.0, mcu.1, 258));
            assert_eq!(h.bytes, file[..file.len() - 3], "up to the end of the scan header");
            assert_eq!(h.bytes[h.sof_size_pos..h.sof_size_pos + 4], [0, 100, 0, 200]);
            assert_eq!(parse_jpeg_header(&h.bytes).unwrap().bytes, h.bytes, "nothing after the scan header");
            for n in 0..h.bytes.len() {
                assert!(parse_jpeg_header(&file[..n]).is_err(), "cut after {n} bytes");
            }
        }
        assert_eq!(parse_jpeg_header(&[soi, &sof(0xC1, [0x11; 3]), sos].concat()).unwrap().restart, 0);
        // progressive, lossless and arithmetic-coded pictures can't be cut up
        for m in [0xC2, 0xC3, 0xC5, 0xC7, 0xC9, 0xCB, 0xCD, 0xCF] {
            assert_eq!(parse_jpeg_header(&[soi, &sof(m, [0x11; 3]), sos].concat()).unwrap_err(), "not a baseline JPEG");
        }
        assert!(parse_jpeg_header(&[soi, sos].concat()).is_err(), "no size");
        assert!(parse_jpeg_header(&[soi, &[0, 0], sos].concat()).is_err(), "no marker");
        // segments shorter than what they must hold
        for bad in [&[0xFF, 0xC0, 0, 5, 8, 0, 1][..], &[0xFF, 0xC0, 0, 8, 8, 0, 1, 0, 1, 3], &[0xFF, 0xDD, 0, 2], &[0xFF, 0xDD, 0, 3, 1], &[0xFF, 0xE0, 0, 0], &[0xFF, 0xE0, 0, 1]] {
            assert!(parse_jpeg_header(&[soi, bad, sos].concat()).is_err(), "{bad:?}");
        }
        // three components announced, with room for one or two and a bit
        for n in 6..15u8 {
            let bad = [&[0xFF, 0xC0, 0, n + 2, 8, 0, 1, 0, 1, 3][..], &vec![0x11; n as usize - 6]].concat();
            assert_eq!(parse_jpeg_header(&[soi, &bad, sos].concat()).unwrap_err(), "bad JPEG frame header", "{n} bytes");
        }
    }

    #[test]
    fn markers_at_the_end_of_an_interval() {
        assert!(strip_marker(vec![0xFF, 0xD0]).is_empty());
        assert_eq!(strip_marker(vec![5, 0xFF, 0xD7]), [5]);
        assert_eq!(strip_marker(vec![5, 0xFF, 0xD8]), [5, 0xFF, 0xD8]);
        assert_eq!(strip_marker(vec![5, 0xFE, 0xD0]), [5, 0xFE, 0xD0], "data, not a marker");
        assert_eq!(strip_marker(vec![0xD0]), [0xD0]);
        // the markers count 0…7 and start again
        let h = JpegHeader { bytes: vec![0xFF, 0xD8, 0, 0, 0, 0], sof_size_pos: 2, mcu_w: 8, mcu_h: 8, restart: 1 };
        let j = assemble_jpeg(&h, 300, 700, &vec![vec![]; 10]);
        assert_eq!(j[2..6], [2, 188, 1, 44], "700 high, 300 wide, big-endian");
        assert_eq!(j[6..].chunks(2).map(|c| c[1]).collect::<Vec<_>>(), [0xD0, 0xD1, 0xD2, 0xD3, 0xD4, 0xD5, 0xD6, 0xD7, 0xD0, 0xD9]);
    }

    /// An offset near the top of the range must not wrap round and pass the length check.
    #[test]
    fn a_length_past_the_end_is_an_error() {
        let p = std::env::temp_dir().join(format!("sv-ndpi-len-{}", std::process::id()));
        std::fs::write(&p, [7u8; 10]).unwrap();
        let f = File::open(&p).unwrap();
        assert_eq!(read_vec(&f, 6, 4).unwrap(), [7; 4]);
        assert!(read_vec(&f, 7, 4).is_err());
        // refused by the length check itself, before allocating (the read would fail too, but later)
        assert_eq!(read_vec(&f, u64::MAX - 1, 4).unwrap_err(), "unexpected end of file");
        let _ = std::fs::remove_file(&p);
    }

    /// Files cut short, and every byte outside the pixels set to 0 and 255: an error or a picture, never a
    /// crash (the released app stops on a panic).
    #[test]
    fn damaged_files_never_crash() {
        let d = TestDir::new("ndpi-damaged");
        let level = |z, name| [ndpi_dir(&ramp(48, 32, name), 40.0, z, 3), ndpi_dir(&ramp(24, 16, name), 20.0, z, 0)];
        let good = tiff(&[level(0, 10), level(500, 90)].concat());
        let read = |bytes: &[u8]| {
            let p = d.file("d.ndpi", bytes);
            if let Ok(Some(z)) = NdpiZStack::open(&p, 0, 0) {
                let _ = z.region(0, 0, 0, 48, 32, 48, 32);
                let _ = z.region(0, 0, 0, 48, 32, 24, 16);
            }
        };
        for n in (0..good.len()).step_by(37) {
            read(&good[..n]);
        }
        // the start of the file, the size and scan segments of the first level's JPEG, and the first two
        // directories with the level between them
        let at = |i: usize, w: &[u8]| i + good[i..].windows(w.len()).position(|x| x == w).unwrap();
        let first = at(0, &[0xFF, 0xD8, 0xFF]);
        let second = at(first + 2, &[0xFF, 0xD8, 0xFF]);
        let (sof, dri) = (at(first, &[0xFF, 0xC0]), at(first, &[0xFF, 0xDD, 0, 4]));
        let directory = first + restart_jpeg(&ramp(48, 32, 10), 3).0.len();
        for i in (0..8).chain(sof..sof + 19).chain(dri..dri + 20).chain(directory..second) {
            for v in [0, 255] {
                let mut bad = good.clone();
                bad[i] = v;
                read(&bad);
            }
        }
        let mut other = good.clone();
        other[2] = 43;
        assert!(NdpiZStack::open(&d.file("b.ndpi", &other), 0, 0).is_err(), "BigTIFF");
    }

    /// A real NDPI z-stack (VMS469: 9 planes, -0.8…+0.8 µm), read-only. The 0 µm plane read
    /// here must match what OpenSlide returns for the same rectangle.
    #[test]
    #[ignore]
    fn real_ndpi_z_stack() {
        let p = std::env::var("NDPI_ZSTACK").unwrap_or("/Users/alexandergadin/vscode/micro-speed-grader/images/VMS469.ndpi".into());
        let p = p.as_str();
        if !std::path::Path::new(p).exists() {
            eprintln!("skipping: {p} not present");
            return;
        }
        let os = crate::slide::Slide::open(p).unwrap();
        let (w, h) = (os.levels[0].0, os.levels[0].1);
        let z = NdpiZStack::open(p, w, h).unwrap().expect("z-stack");
        let offs = z.offsets_nm();
        assert!(offs.len() >= 2, "{offs:?}");
        let zero = offs.iter().position(|o| *o == 0.0).expect("plane at 0");
        // full resolution, a rectangle crossing interval and block borders
        let (x, y) = (w / 2 - 300, h / 2 - 140);
        let mine = z.region(zero, x, y, 600, 280, 600, 280).unwrap();
        let theirs = os.read_region(x, y, 0, 600, 280).unwrap();
        let mut diff = 0u64;
        for (a, b) in mine.as_raw().iter().zip(theirs.as_raw()) {
            diff += (*a as i32 - *b as i32).unsigned_abs() as u64;
        }
        let mean = diff as f64 / mine.as_raw().len() as f64;
        eprintln!("{p}: planes {offs:?}, mean abs diff vs OpenSlide at 0 µm: {mean:.3}");
        assert!(mean < 3.0, "mean abs diff {mean}");
        if let Ok(dir) = std::env::var("NDPI_DUMP") {
            mine.save(format!("{dir}/z_mine.png")).unwrap();
            theirs.save(format!("{dir}/z_openslide.png")).unwrap();
            z.region(0, x, y, 600, 280, 600, 280).unwrap().save(format!("{dir}/z_bottom.png")).unwrap();
        }
        // another plane differs, but not wildly
        let other = z.region(0, x, y, 600, 280, 600, 280).unwrap();
        assert_ne!(other, mine);
        // a zoomed-out read uses a lower level
        let small = z.region(zero, 0, 0, w, h, 256, 256).unwrap();
        assert_eq!(small.dimensions(), (256, 256));
    }
}
