//! Hamamatsu `.ndpi` without OpenSlide: the whole slide read by `NdpiZStack` (ndpi.rs), with the
//! metadata OpenSlide would report. Used where OpenSlide can't be loaded (iOS); the desktop keeps
//! OpenSlide first (`backends_for`). Owner: formats builder.
//!
//! What it must match for NDPA files to line up with NDP.view2 and MSG:
//! - size: the full-resolution level of the nominal (0 µm) plane;
//! - mpp: from the TIFF resolution of that level (ResolutionUnit cm → 10000 / XResolution µm/px),
//!   as OpenSlide's `openslide.mpp-x/y`;
//! - offsets: tags 65422 / 65423 (`hamamatsu.XOffsetFromSlideCentre` / `YOffsetFromSlideCentre`, nm).
//!
//! Limits (same as `NdpiZStack`): classic TIFF offsets only, so files over 4 GiB don't open.

use image::RgbImage;

use super::bif::{read_vec, Tiff};
use super::ndpi::NdpiZStack;
use super::plain::MAX_PLAUSIBLE_MPP;
use super::{dz_tile_rect, make_planes, LevelInfo, SlideSource, SourceInfo};

const TAG_WIDTH: u16 = 256;
const TAG_STRIP_OFFSETS: u16 = 273;
const TAG_STRIP_BYTES: u16 = 279;
const TAG_X_RESOLUTION: u16 = 282;
const TAG_Y_RESOLUTION: u16 = 283;
const TAG_RESOLUTION_UNIT: u16 = 296;
const TAG_SOURCE_LENS: u16 = 65421;
const TAG_X_OFFSET: u16 = 65422;
const TAG_Y_OFFSET: u16 = 65423;
const TAG_Z_OFFSET: u16 = 65424;

/// Largest macro image decoded (it's one JPEG strip, usually ~1.5k × 0.6k).
const MAX_MACRO_BYTES: u64 = 64 << 20;

pub struct NdpiSource {
    z: NdpiZStack,
    info: SourceInfo,
    /// for each `ZPlane::index`, its position in `z.offsets_nm()`
    pos: Vec<usize>,
    tiff: Tiff,
    /// the macro image's IFD (source lens −1)
    macro_ifd: Option<usize>,
}

fn f32_tag(t: &Tiff, ifd: usize, tag: u16) -> Option<f32> {
    let b = t.bytes(ifd, tag)?;
    (b.len() == 4).then(|| f32::from_le_bytes(b[..4].try_into().unwrap()))
}

fn i32_tag(t: &Tiff, ifd: usize, tag: u16) -> Option<i32> {
    let b = t.bytes(ifd, tag)?;
    (b.len() == 4).then(|| i32::from_le_bytes(b[..4].try_into().unwrap()))
}

/// µm per pixel from a resolution tag: ResolutionUnit 3 = cm, 2 = inch (OpenSlide's rule).
pub fn mpp_from_resolution(res: Option<f64>, unit: Option<u64>) -> Option<f64> {
    let r = res.filter(|r| *r > 0.0)?;
    let mpp = match unit.unwrap_or(2) {
        3 => 10_000.0 / r,
        2 => 25_400.0 / r,
        _ => return None,
    };
    (mpp > 0.0 && mpp <= MAX_PLAUSIBLE_MPP).then_some(mpp)
}

impl NdpiSource {
    pub fn open(path: &str) -> Result<NdpiSource, String> {
        let mut z = match NdpiZStack::open(path, 0, 0) {
            Ok(Some(z)) => z,
            Ok(None) => return Err("NDPI layout this reader doesn't handle (e.g. a file over 4 GB)".into()),
            Err(e) => return Err(format!("NDPI: {e}")),
        };
        z.set_area_average(true);
        let tiff = Tiff::open(path)?;
        let (width, height) = z.size();
        // metadata from the full-resolution IFD of the nominal plane (else any full-resolution one)
        let lens_ifds: Vec<usize> = (0..tiff.ifds.len()).filter(|&i| f32_tag(&tiff, i, TAG_SOURCE_LENS).is_some_and(|l| l > 0.0)).collect();
        let full = |i: &usize| tiff.uint(*i, TAG_WIDTH) == Some(width as u64);
        let meta = lens_ifds
            .iter()
            .copied()
            .find(|i| full(i) && i32_tag(&tiff, *i, TAG_Z_OFFSET).unwrap_or(0) == 0)
            .or_else(|| lens_ifds.iter().copied().find(full))
            .ok_or("NDPI without a full-resolution image")?;
        let unit = tiff.uint(meta, TAG_RESOLUTION_UNIT);
        let mx = mpp_from_resolution(tiff.rational(meta, TAG_X_RESOLUTION), unit);
        let my = mpp_from_resolution(tiff.rational(meta, TAG_Y_RESOLUTION), unit);
        let calibrated = mx.is_some() || my.is_some();
        let (mpp_x, mpp_y) = match (mx, my) {
            (Some(x), Some(y)) => (x, y),
            (Some(x), None) => (x, x),
            (None, Some(y)) => (y, y),
            (None, None) => (1.0, 1.0),
        };
        let macro_ifd = (0..tiff.ifds.len()).find(|&i| f32_tag(&tiff, i, TAG_SOURCE_LENS) == Some(-1.0));

        let offs = z.offsets_nm();
        let nominal = offs.iter().position(|o| *o == 0.0).unwrap_or(0);
        let (z_planes, pos) = make_planes(&offs.iter().map(|o| Some(*o)).collect::<Vec<_>>(), nominal);
        let info = SourceInfo {
            format: "ndpi".into(),
            vendor: Some("hamamatsu".into()),
            width: width as i64,
            height: height as i64,
            mpp_x,
            mpp_y,
            calibrated,
            x_offset_nm: i32_tag(&tiff, meta, TAG_X_OFFSET).unwrap_or(0) as f64,
            y_offset_nm: i32_tag(&tiff, meta, TAG_Y_OFFSET).unwrap_or(0) as f64,
            levels: z
                .level_sizes(pos[0])
                .into_iter()
                .map(|(w, h)| LevelInfo { width: w as i64, height: h as i64, downsample: width as f64 / w as f64 })
                .collect(),
            z_planes,
            associated: macro_ifd.map(|_| vec!["macro".to_string()]).unwrap_or_default(),
            time_points: vec![],
            series: vec![],
            series_index: 0,
            series_kind: "Image".into(),
        };
        Ok(NdpiSource { z, info, pos, tiff, macro_ifd })
    }

    fn plane(&self, z: u32) -> Result<usize, String> {
        self.pos.get(z as usize).copied().ok_or_else(|| "no such focal plane".into())
    }
}

impl SlideSource for NdpiSource {
    fn info(&self) -> &SourceInfo {
        &self.info
    }

    fn tile(&self, level: u32, x: u32, y: u32, z: u32) -> Result<RgbImage, String> {
        let (fx, fy, fw, fh, tw, th) = dz_tile_rect(self.info.width, self.info.height, level, x, y)?;
        self.z.region(self.plane(z)?, fx, fy, fw, fh, tw, th)
    }

    fn region(&self, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32, z: u32) -> Result<RgbImage, String> {
        self.z.region(self.plane(z)?, x, y, w, h, out_w, out_h)
    }

    fn associated(&self, name: &str) -> Result<RgbImage, String> {
        let i = match (name, self.macro_ifd) {
            ("macro", Some(i)) => i,
            _ => return Err(format!("no associated image named {name:?}")),
        };
        let (Some(off), Some(len)) = (self.tiff.uint(i, TAG_STRIP_OFFSETS), self.tiff.uint(i, TAG_STRIP_BYTES)) else {
            return Err("NDPI macro without a strip".into());
        };
        if len == 0 || len > MAX_MACRO_BYTES {
            return Err("NDPI macro of implausible size".into());
        }
        let raw = read_vec(&self.tiff.file, off, len as usize)?;
        image::load_from_memory_with_format(&raw, image::ImageFormat::Jpeg).map(|i| i.to_rgb8()).map_err(|e| format!("NDPI macro: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolution_units() {
        // 4.4e4 px/cm = 0.2273 µm/px (a 40× NDPI)
        let m = mpp_from_resolution(Some(44_000.0), Some(3)).unwrap();
        assert!((m - 0.22727).abs() < 1e-4, "{m}");
        assert!((mpp_from_resolution(Some(25_400.0), Some(2)).unwrap() - 1.0).abs() < 1e-9);
        assert_eq!(mpp_from_resolution(Some(25_400.0), None), Some(1.0), "no unit means inches");
        assert_eq!(mpp_from_resolution(Some(0.0), Some(3)), None);
        assert_eq!(mpp_from_resolution(None, Some(3)), None);
        assert_eq!(mpp_from_resolution(Some(100.0), Some(1)), None, "unit 1 has no absolute size");
        // 72 dpi is a screen default, not a calibration
        assert_eq!(mpp_from_resolution(Some(72.0), Some(2)), None);
    }
}
