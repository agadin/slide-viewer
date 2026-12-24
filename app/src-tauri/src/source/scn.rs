//! Leica `.scn` slides OpenSlide refuses: fluorescence scans (Leica SCN400F). OpenSlide reads only
//! brightfield images ("Can't find main image"), so `.scn` tries OpenSlide first and falls back here.
//!
//! An SCN file is a BigTIFF whose first ImageDescription is XML describing a collection of images.
//! Each `<image>` has `<pixels>` with one `<dimension sizeX sizeY r [c] ifd>` per pyramid level `r`
//! (and per channel `c` for fluorescence: each channel is its own 8-bit grey IFD), a `<view>` giving
//! its place on the slide in nm, and for fluorescence `<channel index rgb name>` entries with the
//! display colour. In a z-stack every `<dimension>` also says its focal plane (`z`), and the view the distance
//! between planes (`spacingZ`, nm). The main image is the finest one; the brightfield image of the whole glass is
//! the macro. Channels are stretched (measured from the coarsest level) and added in their colours.
//! Owner: formats.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use image::{imageops::FilterType, RgbImage};

use super::bif::{merge_jpeg_tables, parse_xml, read_vec, Tiff};
use super::cache::Lru;
use super::vsi::{auto_range, composite, ChanLook};
use super::{dz_tile_rect, make_planes, LevelInfo, SlideSource, SourceInfo};

const TAG_DESCRIPTION: u16 = 270;
const TAG_TILE_WIDTH: u16 = 322;
const TAG_TILE_LENGTH: u16 = 323;
const TAG_TILE_OFFSETS: u16 = 324;
const TAG_TILE_COUNTS: u16 = 325;
const TAG_JPEG_TABLES: u16 = 347;
const TAG_COMPRESSION: u16 = 259;

/// Decoded (composited) source tiles kept per slide.
const TILE_CACHE_BYTES: usize = 192 * 1024 * 1024;
/// Largest associated image served.
const ASSOC_MAX_PX: u32 = 2048;

// ---------------------------------------------------------------- the XML

/// One pyramid level of one focal plane: its size and the IFD of each channel (one IFD for colour).
#[derive(Clone, Debug, PartialEq)]
pub struct ScnLevel {
    pub z: u32,
    pub r: u32,
    pub w: u64,
    pub h: u64,
    /// (channel index, IFD), sorted by channel; channel 0 only for colour images
    pub ifds: Vec<(u32, usize)>,
}

/// One fluorescence channel: its index, display colour and name.
#[derive(Clone, Debug, PartialEq)]
pub struct ScnChannel {
    pub index: u32,
    pub color: [f32; 3],
    pub name: String,
}

/// One `<image>` of the collection.
#[derive(Clone, Debug, PartialEq)]
pub struct ScnImage {
    pub w: u64,
    pub h: u64,
    /// nm per pixel at full resolution (from `<view sizeX>` over `<pixels sizeX>`)
    pub nm_per_px: Option<f64>,
    /// levels, by focal plane and then full resolution first
    pub levels: Vec<ScnLevel>,
    /// nm between focal planes
    pub z_spacing_nm: Option<f64>,
    /// fluorescence channels; empty for a colour (brightfield) image
    pub channels: Vec<ScnChannel>,
    /// its `<view>` on the slide: (width, height) in nm
    pub view: Option<(f64, f64)>,
}

impl ScnImage {
    pub fn fluorescence(&self) -> bool {
        !self.channels.is_empty() || self.levels.first().is_some_and(|l| l.ifds.len() > 1)
    }

    /// Its focal planes (`z` numbers, ascending) that can be shown with one slider: those with the same
    /// full-resolution size and channels as the most complete one.
    pub fn planes(&self) -> Vec<u32> {
        // the levels are sorted, so the first of each plane is its finest
        let mut tops: Vec<&ScnLevel> = Vec::new();
        for l in &self.levels {
            if tops.last().is_none_or(|t| t.z != l.z) {
                tops.push(l);
            }
        }
        let Some(best) = tops.iter().rev().max_by_key(|l| (l.w * l.h, l.ifds.len())).copied() else { return vec![] };
        tops.iter().filter(|l| (l.w, l.h) == (best.w, best.h) && l.channel_ids().eq(best.channel_ids())).map(|l| l.z).collect()
    }

    /// The image with only focal plane `z`.
    pub fn plane(&self, z: u32) -> ScnImage {
        ScnImage { levels: self.levels.iter().filter(|l| l.z == z).cloned().collect(), ..self.clone() }
    }
}

impl ScnLevel {
    fn channel_ids(&self) -> impl Iterator<Item = u32> + '_ {
        self.ifds.iter().map(|i| i.0)
    }
}

/// "#00ff00" → [0, 1, 0]
pub fn parse_rgb(s: &str) -> Option<[f32; 3]> {
    let h = s.trim().strip_prefix('#')?;
    if h.len() != 6 || !h.is_ascii() {
        return None;
    }
    let v = |i: usize| u8::from_str_radix(&h[i..i + 2], 16).ok().map(|x| x as f32 / 255.0);
    Some([v(0)?, v(2)?, v(4)?])
}

/// The images an SCN XML describes, in document order.
pub fn parse_scn_xml(xml: &str) -> Result<Vec<ScnImage>, String> {
    let els = parse_xml(xml);
    if !els.iter().any(|e| e.name == "scn" || e.name.ends_with(":scn")) {
        return Err("not a Leica SCN description".into());
    }
    // each element's nearest <image> ancestor (or itself)
    let image_of = |mut i: usize| -> Option<usize> {
        loop {
            if els[i].name == "image" {
                return Some(i);
            }
            i = els[i].parent?;
        }
    };
    let mut out: Vec<(usize, ScnImage)> = Vec::new();
    let get = |img: usize, out: &mut Vec<(usize, ScnImage)>| -> usize {
        match out.iter().position(|(k, _)| *k == img) {
            Some(p) => p,
            None => {
                out.push((img, ScnImage { w: 0, h: 0, nm_per_px: None, levels: vec![], z_spacing_nm: None, channels: vec![], view: None }));
                out.len() - 1
            }
        }
    };
    let mut view_w: HashMap<usize, f64> = HashMap::new();
    for (i, e) in els.iter().enumerate() {
        let Some(img) = image_of(i) else { continue };
        match e.name.as_str() {
            "image" => {
                get(img, &mut out);
            }
            "pixels" => {
                let p = get(img, &mut out);
                out[p].1.w = e.num("sizeX")? as u64;
                out[p].1.h = e.num("sizeY")? as u64;
            }
            "dimension" => {
                let p = get(img, &mut out);
                let r = e.num("r").unwrap_or(0.0) as u32;
                let c = e.num("c").unwrap_or(0.0) as u32;
                let z = e.num("z").unwrap_or(0.0) as u32;
                let ifd = e.num("ifd")? as usize;
                let (w, h) = (e.num("sizeX")? as u64, e.num("sizeY")? as u64);
                let levels = &mut out[p].1.levels;
                match levels.iter_mut().find(|l| l.r == r && l.z == z) {
                    Some(l) => l.ifds.push((c, ifd)),
                    None => levels.push(ScnLevel { z, r, w, h, ifds: vec![(c, ifd)] }),
                }
            }
            "view" => {
                if let Ok(w) = e.num("sizeX") {
                    view_w.insert(img, w);
                    let p = get(img, &mut out);
                    out[p].1.view = e.num("sizeY").ok().map(|h| (w, h));
                    out[p].1.z_spacing_nm = e.num("spacingZ").ok().filter(|v| v.is_finite() && *v > 0.0);
                }
            }
            "channel" => {
                let p = get(img, &mut out);
                let index = e.num("index").unwrap_or(out[p].1.channels.len() as f64) as u32;
                let color = e.attr("rgb").and_then(parse_rgb).unwrap_or([1.0; 3]);
                let name = e.attr("name").unwrap_or("").split('|').next().unwrap_or("").to_string();
                out[p].1.channels.push(ScnChannel { index, color, name });
            }
            _ => {}
        }
    }
    let mut images: Vec<ScnImage> = Vec::new();
    for (k, mut im) in out {
        im.levels.retain(|l| l.w > 0 && l.h > 0);
        if im.w == 0 || im.h == 0 || im.levels.is_empty() {
            continue;
        }
        if im.levels.iter().map(|l| l.w.max(l.h)).fold(im.w.max(im.h), u64::max) > u32::MAX as u64 {
            return Err(format!("SCN image of implausible size {} × {}", im.w, im.h));
        }
        im.levels.sort_by_key(|l| (l.z, l.r));
        for l in &mut im.levels {
            l.ifds.sort();
        }
        im.channels.sort_by_key(|c| c.index);
        im.nm_per_px = view_w.get(&k).map(|v| v / im.w as f64).filter(|v| v.is_finite() && *v > 0.0);
        images.push(im);
    }
    if images.is_empty() {
        return Err("SCN description has no images".into());
    }
    Ok(images)
}

/// Images that show part of the glass (scan areas), not a picture of the whole slide: their view is
/// clearly smaller than the largest view in the file.
pub fn scan_areas(images: &[ScnImage]) -> Vec<usize> {
    let biggest = images.iter().filter_map(|i| i.view).fold((0.0f64, 0.0f64), |a, v| (a.0.max(v.0), a.1.max(v.1)));
    (0..images.len())
        .filter(|k| match images[*k].view {
            Some((w, h)) => w < 0.9 * biggest.0 || h < 0.9 * biggest.1,
            None => true,
        })
        .collect()
}

/// The main image (the finest; the most pixels on a tie) and the macro (the coarsest colour image
/// of the whole glass), as indices.
pub fn pick_images(images: &[ScnImage]) -> (usize, Option<usize>) {
    let px = |i: &ScnImage| i.w * i.h;
    let main = (0..images.len())
        .min_by(|a, b| {
            let (ia, ib) = (&images[*a], &images[*b]);
            let (ra, rb) = (ia.nm_per_px.unwrap_or(f64::MAX), ib.nm_per_px.unwrap_or(f64::MAX));
            ra.partial_cmp(&rb).unwrap().then(px(ib).cmp(&px(ia)))
        })
        .unwrap();
    let macro_ = (0..images.len()).filter(|i| *i != main && !images[*i].fluorescence()).max_by(|a, b| {
        let (ra, rb) = (images[*a].nm_per_px.unwrap_or(0.0), images[*b].nm_per_px.unwrap_or(0.0));
        ra.partial_cmp(&rb).unwrap()
    });
    (main, macro_)
}

// ---------------------------------------------------------------- pixels

/// One level of one image, ready to read: its tile grid per channel.
struct Level {
    w: u32,
    h: u32,
    tw: u32,
    th: u32,
    /// per channel position: tile offsets, byte counts, and JPEG tables if shared
    chans: Vec<(Vec<u64>, Vec<u64>, Option<Vec<u8>>)>,
}

/// An image's pyramid: colour tiles shown as they are, or fluorescence channels composited.
struct Reader {
    tiff: Arc<Tiff>,
    levels: Vec<Level>,
    /// None: colour; Some: the channels' looks (stretch and colour), by channel position
    looks: Option<Vec<ChanLook>>,
    background: [u8; 3],
    cache: Mutex<Lru<(usize, u32, u32), Arc<RgbImage>>>,
}

impl Reader {
    /// Reads one focal plane (`img.plane(z)`). `like`: another plane of the same image, whose stretch it shares, so
    /// that brightness can be compared between planes.
    fn new(tiff: Arc<Tiff>, img: &ScnImage, cache_bytes: usize, like: Option<&Reader>) -> Result<Reader, String> {
        let mut levels = Vec::new();
        for l in &img.levels {
            // the channels' colours go by position: a level without all of them can't be used
            if !l.channel_ids().eq(img.levels[0].channel_ids()) {
                continue;
            }
            let first = l.ifds[0].1;
            let tw = tiff.uint(first, TAG_TILE_WIDTH).ok_or("SCN image is not tiled")? as u32;
            let th = tiff.uint(first, TAG_TILE_LENGTH).ok_or("SCN image is not tiled")? as u32;
            if tw == 0 || th == 0 || tw > 1 << 14 || th > 1 << 14 {
                return Err("SCN tile size out of range".into());
            }
            if let Some(c) = tiff.uint(first, TAG_COMPRESSION) {
                if c != 7 && c != 6 {
                    return Err(format!("unsupported: SCN tiles with TIFF compression {c}"));
                }
            }
            let mut chans = Vec::new();
            for (_, ifd) in &l.ifds {
                let offs = tiff.uints(*ifd, TAG_TILE_OFFSETS).ok_or("SCN image without tile offsets")?;
                let counts = tiff.uints(*ifd, TAG_TILE_COUNTS).ok_or("SCN image without tile byte counts")?;
                chans.push((offs, counts, tiff.bytes(*ifd, TAG_JPEG_TABLES)));
            }
            levels.push(Level { w: l.w as u32, h: l.h as u32, tw, th, chans });
        }
        let fluo = img.fluorescence();
        let looks = fluo.then(|| {
            let n = levels[0].chans.len();
            (0..n)
                .map(|p| {
                    let idx = img.levels[0].ifds[p].0;
                    let color = img.channels.iter().find(|c| c.index == idx).map(|c| c.color).unwrap_or([1.0; 3]);
                    ChanLook { pos: p as u32, color, lo: f32::NAN, hi: f32::NAN }
                })
                .collect()
        });
        let background = if fluo { [0; 3] } else { [255; 3] };
        let mut r = Reader { tiff, levels, looks, background, cache: Mutex::new(Lru::new(cache_bytes)) };
        match like {
            Some(o) => r.looks = o.looks.clone(),
            None => r.measure_ranges(),
        }
        Ok(r)
    }

    /// Stretch each channel to its 0.5–99.8 percentile on the coarsest level.
    fn measure_ranges(&mut self) {
        let Some(n) = self.looks.as_ref().map(|l| l.len()) else { return };
        let top = self.levels.len() - 1;
        let tiles = self.levels[top].chans.first().map(|c| c.0.len()).unwrap_or(0);
        let mut ranges = Vec::new();
        for p in 0..n {
            let mut vals = Vec::new();
            for t in 0..tiles.min(64) {
                if let Ok(img) = self.decode(top, p, t) {
                    vals.extend(img.to_luma8().into_raw().into_iter().map(|v| v as f32));
                }
            }
            ranges.push(auto_range(&vals).unwrap_or((0.0, 255.0)));
        }
        if let Some(looks) = &mut self.looks {
            for (l, (lo, hi)) in looks.iter_mut().zip(ranges) {
                l.lo = lo;
                l.hi = hi;
            }
        }
    }

    fn decode(&self, li: usize, chan: usize, t: usize) -> Result<image::DynamicImage, String> {
        let (offs, counts, tables) = &self.levels[li].chans[chan];
        let (off, len) = (*offs.get(t).ok_or("no such tile")?, *counts.get(t).ok_or("no such tile")?);
        if len == 0 || len > 64 << 20 {
            return Err("empty or oversized SCN tile".into());
        }
        let raw = read_vec(&self.tiff.file, off, len as usize)?;
        let data = match tables {
            Some(tb) => merge_jpeg_tables(tb, &raw),
            None => raw,
        };
        image::load_from_memory_with_format(&data, image::ImageFormat::Jpeg).map_err(|e| format!("SCN tile: {e}"))
    }

    /// One source tile at (col, row) of level `li`, as RGB (colour, or composited channels).
    fn tile(&self, li: usize, col: u32, row: u32) -> Result<Arc<RgbImage>, String> {
        let key = (li, col, row);
        if let Some(t) = self.cache.lock().unwrap().get(&key) {
            return Ok(t);
        }
        let lv = &self.levels[li];
        let across = lv.w.div_ceil(lv.tw);
        let t = (row * across + col) as usize;
        let img = match &self.looks {
            None => self.decode(li, 0, t)?.to_rgb8(),
            Some(looks) => {
                let mut layers = Vec::new();
                for l in looks {
                    let g = self.decode(li, l.pos as usize, t)?.to_luma8();
                    layers.push((l, g.width(), g.height(), g.into_raw().into_iter().map(|v| v as f32).collect::<Vec<f32>>()));
                }
                let (w, h) = (layers[0].1, layers[0].2);
                let refs: Vec<(&ChanLook, &[f32])> = layers.iter().filter(|x| (x.1, x.2) == (w, h)).map(|x| (x.0, x.3.as_slice())).collect();
                composite(w, h, &refs).ok_or("bad SCN composite")?
            }
        };
        let a = Arc::new(img);
        self.cache.lock().unwrap().put(key, a.clone(), a.as_raw().len() + 64);
        Ok(a)
    }

    /// Pixels (lx, ly, w, h) of level `li`; outside the image is background.
    fn read_level(&self, li: usize, lx: i64, ly: i64, w: u32, h: u32) -> Result<RgbImage, String> {
        let lv = &self.levels[li];
        let mut out = RgbImage::from_pixel(w.max(1), h.max(1), image::Rgb(self.background));
        let (x0, y0) = (lx.max(0), ly.max(0));
        let (x1, y1) = ((lx + w as i64).min(lv.w as i64), (ly + h as i64).min(lv.h as i64));
        if x1 <= x0 || y1 <= y0 {
            return Ok(out);
        }
        let (tw, th) = (lv.tw as i64, lv.th as i64);
        for row in y0 / th..=(y1 - 1) / th {
            for col in x0 / tw..=(x1 - 1) / tw {
                let t = self.tile(li, col as u32, row as u32)?;
                image::imageops::overlay(&mut out, &*t, col * tw - lx, row * th - ly);
            }
        }
        // tiles are padded past the image edge: background there
        let (ex, ey) = ((lv.w as i64 - lx).max(0), (lv.h as i64 - ly).max(0));
        if ex < w as i64 || ey < h as i64 {
            for (x, y, p) in out.enumerate_pixels_mut() {
                if x as i64 >= ex || y as i64 >= ey {
                    *p = image::Rgb(self.background);
                }
            }
        }
        Ok(out)
    }

    /// The level-0 rectangle (x, y, w, h) scaled to out_w × out_h, from the coarsest level that is
    /// still at least as fine as needed.
    fn region(&self, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32) -> Result<RgbImage, String> {
        if w <= 0 || h <= 0 || out_w == 0 || out_h == 0 {
            return Err("empty region".into());
        }
        let w0 = self.levels[0].w as f64;
        let need = (w as f64 / out_w as f64).min(h as f64 / out_h as f64).max(1.0);
        let li = (0..self.levels.len()).rev().find(|k| w0 / self.levels[*k].w as f64 <= need * 1.0001).unwrap_or(0);
        let s = w0 / self.levels[li].w as f64;
        let (lx, ly) = ((x as f64 / s).floor() as i64, (y as f64 / s).floor() as i64);
        let lw = (((x + w) as f64 / s).ceil() as i64 - lx).max(1);
        let lh = (((y + h) as f64 / s).ceil() as i64 - ly).max(1);
        if lw as u64 * lh as u64 > super::MAX_STITCH_PIXELS {
            return Err("region too large".into());
        }
        let img = self.read_level(li, lx, ly, lw as u32, lh as u32)?;
        Ok(if img.dimensions() != (out_w, out_h) { image::imageops::resize(&img, out_w, out_h, FilterType::Triangle) } else { img })
    }
}

// ---------------------------------------------------------------- the slide

pub struct ScnSource {
    info: SourceInfo,
    /// the focal planes, bottom to top
    planes: Vec<Reader>,
    /// plane index (`ZPlane::index`, 0 = the one that opens) → position in `planes`
    plane_pos: Vec<usize>,
    macro_: Option<Reader>,
}

impl ScnSource {
    pub fn open(path: &str) -> Result<ScnSource, String> {
        let tiff = Arc::new(Tiff::open(path)?);
        let xml = tiff.text(0, TAG_DESCRIPTION).ok_or("not a Leica SCN file (no description)")?;
        let images = parse_scn_xml(&xml)?;
        // several scan areas (OpenSlide refuses these when their magnifications differ): showing one
        // of them would quietly hide the others, so say so instead
        let areas = scan_areas(&images);
        if areas.len() > 1 {
            return Err(format!("unsupported: this Leica slide has {} scan areas at different magnifications, which can't be shown together yet", areas.len()));
        }
        let (mi, macro_i) = pick_images(&images);
        let im = &images[mi];
        // the middle plane opens first and sets the channels' stretch
        let zs = im.planes();
        let nominal = zs.len() / 2;
        let cache = TILE_CACHE_BYTES / zs.len();
        let middle = Reader::new(tiff.clone(), &im.plane(zs[nominal]), cache, None)?;
        let below = zs[..nominal].iter().map(|z| Reader::new(tiff.clone(), &im.plane(*z), cache, Some(&middle))).collect::<Result<Vec<_>, _>>()?;
        let above = zs[nominal + 1..].iter().map(|z| Reader::new(tiff.clone(), &im.plane(*z), cache, Some(&middle))).collect::<Result<Vec<_>, _>>()?;
        let planes: Vec<Reader> = below.into_iter().chain([middle]).chain(above).collect();
        let macro_ = macro_i.and_then(|k| {
            let m = &images[k];
            Reader::new(tiff.clone(), &m.plane(*m.planes().first()?), 32 << 20, None).ok()
        });
        let mut info = SourceInfo::basic("scn", im.w as i64, im.h as i64);
        info.vendor = Some("leica".into());
        if let Some(nm) = im.nm_per_px.filter(|v| *v < 1e6) {
            info.mpp_x = nm / 1000.0;
            info.mpp_y = nm / 1000.0;
            info.calibrated = true;
        }
        let w0 = im.w as f64;
        info.levels = planes[nominal].levels.iter().map(|l| LevelInfo { width: l.w as i64, height: l.h as i64, downsample: w0 / l.w as f64 }).collect();
        let mut plane_pos = vec![0];
        if zs.len() > 1 {
            let offsets: Vec<Option<f64>> = zs.iter().map(|z| im.z_spacing_nm.map(|d| (*z as f64 - zs[nominal] as f64) * d)).collect();
            (info.z_planes, plane_pos) = make_planes(&offsets, nominal);
        }
        if macro_.is_some() {
            info.associated = vec!["macro".to_string()];
        }
        Ok(ScnSource { info, planes, plane_pos, macro_ })
    }
}

impl ScnSource {
    fn plane(&self, z: u32) -> Result<&Reader, String> {
        self.plane_pos.get(z as usize).map(|p| &self.planes[*p]).ok_or_else(|| "no such focal plane".into())
    }
}

impl SlideSource for ScnSource {
    fn info(&self) -> &SourceInfo {
        &self.info
    }

    fn tile(&self, level: u32, x: u32, y: u32, z: u32) -> Result<RgbImage, String> {
        let (w, h) = (self.info.width, self.info.height);
        let (fx, fy, fw, fh, tw, th) = dz_tile_rect(w, h, level, x, y)?;
        self.plane(z)?.region(fx, fy, fw, fh, tw, th)
    }

    fn region(&self, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32, z: u32) -> Result<RgbImage, String> {
        self.plane(z)?.region(x, y, w, h, out_w, out_h)
    }

    fn associated(&self, name: &str) -> Result<RgbImage, String> {
        let m = self.macro_.as_ref().filter(|_| name == "macro").ok_or_else(|| format!("no associated image named {name:?}"))?;
        let (w, h) = (m.levels[0].w as i64, m.levels[0].h as i64);
        let (ow, oh) = super::fit(w, h, ASSOC_MAX_PX);
        m.region(0, 0, w, h, ow, oh)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The structure of Leica-Fluorescence-1.scn (SCN400F): a brightfield macro, a fluorescence macro,
    /// and the 3-channel main image.
    const XML: &str = r##"<?xml version="1.0"?>
<scn xmlns="http://www.leica-microsystems.com/scn/2010/10/01">
 <collection name="x" sizeX="26564529" sizeY="76734666">
  <image name="m1"><pixels sizeX="1616" sizeY="4668">
    <dimension sizeX="1616" sizeY="4668" r="0" ifd="0"/><dimension sizeX="404" sizeY="1167" r="1" ifd="1"/></pixels>
   <view sizeX="26564529" sizeY="76734666" offsetX="0" offsetY="0"/></image>
  <image name="m2"><pixels sizeX="1616" sizeY="4668">
    <dimension sizeX="1616" sizeY="4668" r="0" ifd="3"/></pixels>
   <view sizeX="26564529" sizeY="76734666" offsetX="0" offsetY="0"/>
   <scanSettings><channelSettings><channel index="0" name="405|Empty" rgb="#0000ff"/></channelSettings></scanSettings></image>
  <image name="main"><pixels sizeX="4737" sizeY="6338">
    <dimension sizeX="4737" sizeY="6338" r="0" c="0" ifd="6"/><dimension sizeX="4737" sizeY="6338" r="0" c="1" ifd="7"/>
    <dimension sizeX="1184" sizeY="1584" r="1" c="1" ifd="10"/><dimension sizeX="1184" sizeY="1584" r="1" c="0" ifd="9"/></pixels>
   <view sizeX="2368500" sizeY="3169000" offsetX="8153037" offsetY="20180503"/>
   <scanSettings><channelSettings><channel index="1" name="L5|Empty" rgb="#00ff00"/><channel index="0" name="405|Empty" rgb="#0000ff"/></channelSettings></scanSettings></image>
 </collection></scn>"##;

    #[test]
    fn parses_the_collection() {
        let imgs = parse_scn_xml(XML).unwrap();
        assert_eq!(imgs.len(), 3);
        let m = &imgs[2];
        assert_eq!((m.w, m.h), (4737, 6338));
        assert!((m.nm_per_px.unwrap() - 500.0).abs() < 1e-6, "{:?}", m.nm_per_px);
        assert_eq!(m.levels.len(), 2);
        assert_eq!(m.levels[0].ifds, vec![(0, 6), (1, 7)]);
        assert_eq!(m.levels[1].ifds, vec![(0, 9), (1, 10)], "sorted by channel");
        assert_eq!(m.channels.iter().map(|c| (c.index, c.name.as_str())).collect::<Vec<_>>(), vec![(0, "405"), (1, "L5")]);
        assert_eq!(m.channels[0].color, [0.0, 0.0, 1.0]);
        assert!(m.fluorescence() && !imgs[0].fluorescence() && imgs[1].fluorescence());
        // main: the finest; macro: the brightfield picture of the glass (not the fluorescence one)
        assert_eq!(pick_images(&imgs), (2, Some(0)));
        assert_eq!(scan_areas(&imgs), vec![2], "one scan area; the other two show the whole glass");
        // several areas at different magnifications are refused, not shown one at a time
        let mut two = imgs.clone();
        let mut extra = imgs[2].clone();
        extra.nm_per_px = Some(2000.0);
        two.push(extra);
        assert_eq!(scan_areas(&two).len(), 2);
        assert!(parse_scn_xml("<other/>").is_err());
        assert!(parse_scn_xml(r#"<scn><collection/></scn>"#).is_err());
    }

    #[test]
    fn colours() {
        assert_eq!(parse_rgb("#ff0000"), Some([1.0, 0.0, 0.0]));
        assert_eq!(parse_rgb(" #00FF00 "), Some([0.0, 1.0, 0.0]));
        assert_eq!(parse_rgb("red"), None);
        assert_eq!(parse_rgb("#fff"), None);
    }

    /// A classic little-endian TIFF: one IFD per (width, height, jpeg tile) plus the description on
    /// the first. Every IFD is one 8×8 tile.
    fn tiff(desc: &str, tiles: &[(u32, u32, Vec<u8>)]) -> Vec<u8> {
        let mut f = b"II*\0\0\0\0\0".to_vec();
        let mut desc_b = desc.as_bytes().to_vec();
        desc_b.push(0);
        let desc_off = f.len() as u32;
        f.extend(&desc_b);
        let mut data_offs = Vec::new();
        for (_, _, jpg) in tiles {
            data_offs.push(f.len() as u32);
            f.extend(jpg);
        }
        let mut prev_next: Option<usize> = None;
        for (k, (w, h, jpg)) in tiles.iter().enumerate() {
            while f.len() % 2 != 0 {
                f.push(0);
            }
            let at = f.len() as u32;
            match prev_next {
                Some(p) => f[p..p + 4].copy_from_slice(&at.to_le_bytes()),
                None => f[4..8].copy_from_slice(&at.to_le_bytes()),
            }
            let mut e: Vec<(u16, u16, u32, u32)> = vec![(256, 4, 1, *w), (257, 4, 1, *h), (259, 3, 1, 7), (322, 4, 1, 8), (323, 4, 1, 8), (324, 4, 1, data_offs[k]), (325, 4, 1, jpg.len() as u32)];
            if k == 0 {
                e.push((270, 2, desc_b.len() as u32, desc_off));
            }
            e.sort();
            f.extend((e.len() as u16).to_le_bytes());
            for (tag, ty, n, v) in e {
                f.extend(tag.to_le_bytes());
                f.extend(ty.to_le_bytes());
                f.extend(n.to_le_bytes());
                f.extend(v.to_le_bytes());
            }
            prev_next = Some(f.len());
            f.extend(0u32.to_le_bytes());
        }
        f
    }

    fn grey_jpeg(v: impl Fn(u32, u32) -> u8) -> Vec<u8> {
        let img = image::GrayImage::from_fn(8, 8, |x, y| image::Luma([v(x, y)]));
        let mut out = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 100).encode(img.as_raw(), 8, 8, image::ExtendedColorType::L8).unwrap();
        out
    }

    #[test]
    fn composites_fluorescence_channels() {
        // a 6×5 image (inside one 8×8 tile), two channels: blue (left half bright), red (top half bright)
        let xml = r##"<scn><collection><image><pixels sizeX="6" sizeY="5">
            <dimension sizeX="6" sizeY="5" r="0" c="0" ifd="0"/><dimension sizeX="6" sizeY="5" r="0" c="1" ifd="1"/></pixels>
            <view sizeX="3000" sizeY="2500"/>
            <channelSettings><channel index="0" rgb="#0000ff"/><channel index="1" rgb="#ff0000"/></channelSettings></image></collection></scn>"##;
        let f = tiff(xml, &[(6, 5, grey_jpeg(|x, _| if x < 3 { 250 } else { 5 })), (6, 5, grey_jpeg(|_, y| if y < 2 { 250 } else { 5 }))]);
        let p = std::env::temp_dir().join(format!("sv-scn-{}.scn", std::process::id()));
        std::fs::write(&p, &f).unwrap();
        let s = ScnSource::open(&p.to_string_lossy()).unwrap();
        assert_eq!((s.info().width, s.info().height), (6, 5));
        assert!((s.info().mpp_x - 0.5).abs() < 1e-9, "500 nm per pixel");
        let img = s.region(0, 0, 6, 5, 6, 5, 0).unwrap();
        let px = |x, y| img.get_pixel(x, y).0;
        assert!(px(0, 0)[0] > 200 && px(0, 0)[2] > 200, "both channels: magenta {:?}", px(0, 0));
        assert!(px(0, 4)[2] > 200 && px(0, 4)[0] < 40, "blue only {:?}", px(0, 4));
        assert!(px(5, 0)[0] > 200 && px(5, 0)[2] < 40, "red only {:?}", px(5, 0));
        assert!(px(5, 4).iter().all(|c| *c < 40), "neither: black {:?}", px(5, 4));
        // outside the image: black background (fluorescence)
        assert_eq!(s.region(4, 3, 4, 4, 4, 4, 0).unwrap().get_pixel(3, 3).0, [0, 0, 0]);
        let _ = std::fs::remove_file(&p);
    }

    use crate::source::bif::tests::{flat_jpeg, near, temp_file, tiff_file, V};

    /// A directory of 16-px JPEG tiles, each of one colour.
    fn dir(colours: &[[u8; 3]]) -> Vec<(u16, V)> {
        vec![(TAG_COMPRESSION, V::Short(7)), (TAG_TILE_WIDTH, V::Short(16)), (TAG_TILE_LENGTH, V::Short(16)), (TAG_TILE_OFFSETS, V::Tiles(colours.iter().map(|c| flat_jpeg(16, 16, *c)).collect()))]
    }

    fn open_scn(name: &str, xml: &str, mut dirs: Vec<Vec<(u16, V)>>) -> Result<ScnSource, String> {
        dirs[0].push((TAG_DESCRIPTION, V::Text(xml.into())));
        ScnSource::open(&temp_file(name, &tiff_file(true, &dirs)))
    }

    fn colour(x: u32, y: u32) -> [u8; 3] {
        [40 + 60 * x as u8, 40 + 90 * y as u8, 120]
    }

    #[test]
    fn brightfield_slide_opens() {
        // the slide: 40 × 24 px in 16-px tiles, and half size; the levels are listed small first.
        // A picture of the whole glass is the macro.
        let xml = r#"<scn><collection>
            <image><pixels sizeX="16" sizeY="32"><dimension sizeX="16" sizeY="32" r="0" ifd="0"/></pixels><view sizeX="1600000" sizeY="3200000"/></image>
            <image><pixels sizeX="40" sizeY="24"><dimension sizeX="20" sizeY="12" r="1" ifd="2"/><dimension sizeX="40" sizeY="24" r="0" ifd="1"/></pixels><view sizeX="20000" sizeY="12000"/></image>
            </collection></scn>"#;
        let tiles: Vec<[u8; 3]> = (0..6).map(|k| colour(k % 3, k / 3)).collect();
        let s = open_scn("bf.scn", xml, vec![dir(&[[220, 200, 180], [90, 80, 70]]), dir(&tiles), dir(&[[250, 10, 10], [10, 10, 250]])]).unwrap();
        let i = s.info();
        assert_eq!((i.width, i.height, i.calibrated, i.mpp_x, i.mpp_y), (40, 24, true, 0.5, 0.5));
        assert_eq!(i.levels.iter().map(|l| (l.width, l.height, l.downsample)).collect::<Vec<_>>(), vec![(40, 24, 1.0), (20, 12, 2.0)]);
        let max = crate::source::dz_max_level(40, 24);
        let t = s.tile(max, 0, 0, 0).unwrap();
        for (x, y) in [(0, 0), (15, 15), (16, 0), (31, 15), (32, 0), (39, 15), (0, 16), (31, 23), (39, 23)] {
            near(t.get_pixel(x, y), colour(x / 16, y / 16));
        }
        let t = s.tile(max - 1, 0, 0, 0).unwrap();
        near(t.get_pixel(5, 5), [250, 10, 10]);
        near(t.get_pixel(18, 5), [10, 10, 250]);
        near(s.region(0, 0, 16, 16, 9, 9, 0).unwrap().get_pixel(3, 3), colour(0, 0));
        // across the image's edge: white, not the tile's padding
        let t = s.region(30, 14, 20, 20, 20, 20, 0).unwrap();
        near(t.get_pixel(0, 0), colour(1, 0));
        near(t.get_pixel(9, 9), colour(2, 1));
        near(t.get_pixel(10, 5), [255; 3]);
        near(t.get_pixel(5, 10), [255; 3]);
        assert_eq!(i.associated, vec!["macro"]);
        let m = s.associated("macro").unwrap();
        near(m.get_pixel(8, 4), [220, 200, 180]);
        near(m.get_pixel(8, m.height() - 4), [90, 80, 70]);
        assert!(s.associated("label").is_err());
    }

    #[test]
    fn fluorescence_tiles_and_edges() {
        // 24 × 16: two tiles per channel, the 2nd half padding; green bright left, red bright right.
        // Channel numbers, not the order in the file, join pictures and colours.
        let xml = r##"<scn><image><pixels sizeX="24" sizeY="16">
            <dimension sizeX="24" sizeY="16" r="0" c="5" ifd="0"/><dimension sizeX="24" sizeY="16" r="0" c="2" ifd="1"/></pixels>
            <channel index="5" rgb="#ff0000"/><channel index="2" rgb="#00ff00"/></image></scn>"##;
        let s = open_scn("fl.scn", xml, vec![dir(&[[10; 3], [200; 3]]), dir(&[[200; 3], [10; 3]])]).unwrap();
        assert!(!s.info().calibrated, "no view size, no scale");
        let t = s.region(0, 0, 32, 16, 32, 16, 0).unwrap();
        let (l, r, out) = (t.get_pixel(8, 8).0, t.get_pixel(20, 8).0, t.get_pixel(24, 8).0);
        assert!(l[1] > 200 && l[0] < 60, "green on the left: {l:?}");
        assert!(r[0] > 200 && r[1] < 60, "red on the right: {r:?}");
        assert_eq!(out, [0; 3], "outside is black");
    }

    #[test]
    fn files_that_cant_be_shown() {
        let img = |w: u32, view: &str, ifd: u32| format!(r#"<image><pixels sizeX="{w}" sizeY="16"><dimension sizeX="{w}" sizeY="16" r="0" ifd="{ifd}"/></pixels>{view}</image>"#);
        let one = format!("<scn>{}</scn>", img(16, "", 0));
        assert!(open_scn("bad.scn", &one, vec![dir(&[[90; 3]])]).is_ok());
        let with = |tag: u16, v: V| {
            let mut d = dir(&[[90; 3]]);
            d.retain(|e| e.0 != tag);
            d.push((tag, v));
            open_scn("bad.scn", &one, vec![d]).err().unwrap_or_else(|| panic!("tag {tag}: opened"))
        };
        assert!(with(TAG_COMPRESSION, V::Short(5)).contains("compression 5"));
        for v in [0, 16385] {
            assert!(with(TAG_TILE_WIDTH, V::Long(v)).contains("tile size"));
            assert!(with(TAG_TILE_LENGTH, V::Long(v)).contains("tile size"));
        }
        assert!(open_scn("bad.scn", &format!("<scn>{}</scn>", img(16, "", 7)), vec![dir(&[[90; 3]])]).is_err(), "no such directory");
        // more tiles in the picture than in the file
        let s = open_scn("bad.scn", &format!("<scn>{}</scn>", img(32, "", 0)), vec![dir(&[[90; 3]])]).unwrap();
        assert!(s.region(0, 0, 16, 16, 16, 16, 0).is_ok());
        assert!(s.region(16, 0, 16, 16, 16, 16, 0).is_err());
        // two scan areas on one glass
        let v = |w: u32, h: u32| format!(r#"<view sizeX="{w}" sizeY="{h}"/>"#);
        let two = format!("<scn>{}{}{}</scn>", img(16, &v(1_000_000, 3_000_000), 0), img(16, &v(8000, 8000), 1), img(16, &v(4000, 4000), 2));
        let e = open_scn("two.scn", &two, vec![dir(&[[90; 3]]), dir(&[[90; 3]]), dir(&[[90; 3]])]).err().unwrap();
        assert!(e.contains("2 scan areas"), "{e}");
    }

    #[test]
    fn whole_glass_scan_area_and_main_image() {
        let im = |w: u64, h: u64, nm: f64, view: (f64, f64)| ScnImage { w, h, nm_per_px: Some(nm), levels: vec![], z_spacing_nm: None, channels: vec![], view: Some(view) };
        let glass = im(100, 300, 1e4, (1e6, 3e6));
        // a strip as wide as the glass, or as long, is still a part of it
        assert_eq!(scan_areas(&[glass.clone(), im(9, 9, 500.0, (1e6, 2.6e6)), im(9, 9, 500.0, (0.8e6, 3e6)), im(9, 9, 500.0, (0.95e6, 2.9e6))]), vec![1, 2]);
        // the same scale twice: the one with more pixels, not the longer one
        assert_eq!(pick_images(&[im(10, 100, 500.0, (1.0, 1.0)), im(60, 40, 500.0, (1.0, 1.0)), glass]).0, 1);
    }

    #[test]
    fn focal_planes_are_kept_apart() {
        // three planes, listed out of order, of a green picture: bright on the right in focus (z 4), dimmer on the
        // left below it (z 3), and nowhere above (z 6, one plane was never scanned). 1.5 µm apart.
        let dim = |z: u32, ifd: u32| format!(r#"<dimension sizeX="32" sizeY="16" r="0" z="{z}" c="0" ifd="{ifd}"/>"#);
        let xml = |view: &str| {
            format!(r##"<scn><image><pixels sizeX="32" sizeY="16">{}{}{}</pixels><view sizeX="16000" sizeY="8000"{view}/><channel index="0" rgb="#00ff00"/></image></scn>"##, dim(6, 0), dim(3, 1), dim(4, 2))
        };
        let dirs = || vec![dir(&[[10; 3], [10; 3]]), dir(&[[105; 3], [10; 3]]), dir(&[[10; 3], [200; 3]])];
        let s = open_scn("z.scn", &xml(r#" spacingZ="1500""#), dirs()).unwrap();
        let planes: Vec<(u32, Option<f64>, &str)> = s.info().z_planes.iter().map(|p| (p.index, p.offset_nm, p.label.as_str())).collect();
        assert_eq!(planes, [(1, Some(-1500.0), "−1.5 µm"), (0, Some(0.0), "0 µm"), (2, Some(3000.0), "+3 µm")]);
        // 10 to 200 in the plane that opens is black to full green, so 105 is half of it in every plane (stretched
        // on its own, the plane below would be as bright as the one in focus)
        let green = |t: &RgbImage| [t.get_pixel(8, 8).0[1], t.get_pixel(24, 8).0[1]];
        let close = |a: [u8; 2], b: [u8; 2]| assert!(a[0].abs_diff(b[0]) < 6 && a[1].abs_diff(b[1]) < 6, "{a:?}, want {b:?}");
        for (z, want) in [(0, [0, 255]), (1, [128, 0]), (2, [0, 0])] {
            close(green(&s.region(0, 0, 32, 16, 32, 16, z).unwrap()), want);
            close(green(&s.tile(crate::source::dz_max_level(32, 16), 0, 0, z).unwrap()), want);
        }
        assert!(s.region(0, 0, 32, 16, 32, 16, 3).is_err(), "no fourth plane");
        // without the distance between them the planes are only numbered
        let s = open_scn("z.scn", &xml(""), dirs()).unwrap();
        assert_eq!(s.info().z_planes.iter().map(|p| (p.offset_nm, p.label.as_str())).collect::<Vec<_>>(), [(None, "Z 1"), (None, "Z 2"), (None, "Z 3")]);
    }

    #[test]
    fn planes_that_dont_match_are_left_out() {
        let level = |z, r, w, chans: &[u32]| ScnLevel { z, r, w, h: 10, ifds: chans.iter().map(|c| (*c, 0)).collect() };
        let planes = |levels: Vec<ScnLevel>| ScnImage { w: 40, h: 10, nm_per_px: None, levels, z_spacing_nm: None, channels: vec![], view: None }.planes();
        assert_eq!(planes(vec![level(0, 0, 40, &[0, 1]), level(0, 1, 20, &[0, 1]), level(1, 0, 40, &[0, 1])]), [0, 1]);
        assert_eq!(planes(vec![level(0, 1, 20, &[0]), level(1, 0, 40, &[0]), level(2, 0, 40, &[0])]), [1, 2], "0 has no full resolution");
        assert_eq!(planes(vec![level(0, 0, 40, &[0]), level(1, 0, 40, &[0, 1]), level(2, 0, 40, &[0, 1])]), [1, 2], "0 lacks a channel");
        assert_eq!(planes(vec![level(5, 0, 40, &[0])]), [5]);
    }

    // ---- damaged files

    #[test]
    fn colour_text_that_isnt_ascii() {
        assert_eq!(parse_rgb("#é00é"), None);
        assert_eq!(parse_rgb("#€€"), None);
    }

    #[test]
    fn level_without_all_its_channels_is_left_out() {
        // level 1 has only channel 1; showing it would put its picture in channel 0's colour
        let xml = r##"<scn><image><pixels sizeX="32" sizeY="16">
            <dimension sizeX="32" sizeY="16" r="0" c="0" ifd="0"/><dimension sizeX="32" sizeY="16" r="0" c="1" ifd="1"/>
            <dimension sizeX="16" sizeY="8" r="1" c="1" ifd="2"/></pixels><view sizeX="16000" sizeY="8000"/>
            <channel index="0" rgb="#0000ff"/><channel index="1" rgb="#ff0000"/></image></scn>"##;
        let s = open_scn("chan.scn", xml, vec![dir(&[[200; 3], [10; 3]]), dir(&[[10; 3], [200; 3]]), dir(&[[200; 3]])]).unwrap();
        assert_eq!(s.info().levels.len(), 1);
        let o = s.overview(16, 0).unwrap();
        let (l, r) = (o.get_pixel(2, 2).0, o.get_pixel(13, 2).0);
        assert!(l[2] > 200 && l[0] < 60 && r[0] > 200 && r[2] < 60, "blue then red: {l:?} {r:?}");
    }

    #[test]
    fn absurd_sizes_are_errors() {
        for (w, h) in [("0", "16"), ("1e30", "1e30"), ("4294967296", "16"), ("-5", "16")] {
            // the image's size, then a level's
            for (iw, ih, lw, lh) in [(w, h, "16", "16"), ("16", "16", w, h)] {
                let xml = format!(r#"<scn><image><pixels sizeX="{iw}" sizeY="{ih}"><dimension sizeX="{lw}" sizeY="{lh}" r="0" ifd="0"/></pixels></image></scn>"#);
                assert!(open_scn("size.scn", &xml, vec![dir(&[[90; 3]])]).is_err(), "{iw} × {ih}, level {lw} × {lh}");
            }
        }
    }

    /// Leica-Fluorescence-1.scn from the OpenSlide test data, when present.
    #[test]
    #[ignore]
    fn real_fluorescence_scn() {
        let p = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../test-data/formats/Leica__Leica-Fluorescence-1.scn");
        if !p.exists() {
            eprintln!("skipping: {} not present", p.display());
            return;
        }
        let s = ScnSource::open(&p.to_string_lossy()).unwrap();
        let i = s.info();
        assert_eq!((i.width, i.height), (4737, 6338));
        assert!(i.calibrated && (i.mpp_x - 0.5).abs() < 1e-9, "{}", i.mpp_x);
        assert_eq!(i.levels.len(), 4);
        assert_eq!(i.associated, vec!["macro".to_string()]);
        let o = s.overview(512, 0).unwrap();
        let lit = o.pixels().filter(|p| p.0.iter().any(|c| *c > 60)).count() as f64 / (o.width() * o.height()) as f64;
        assert!(lit > 0.05, "overview nearly black ({:.1}% lit)", lit * 100.0);
        let m = s.associated("macro").unwrap();
        assert!(m.height() > m.width(), "the glass slide is portrait");
        if let Ok(d) = std::env::var("SCN_DUMP") {
            o.save(format!("{d}/scn_fl_overview.png")).unwrap();
            m.save(format!("{d}/scn_fl_macro.png")).unwrap();
        }
    }
}
