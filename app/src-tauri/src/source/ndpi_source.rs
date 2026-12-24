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

    use super::super::fixtures::{decode, jpeg, long, max_diff, ndpi_dir, ramp, restart_jpeg, set, short, tiff, window, Dir, TestDir, V};

    /// Focal planes at −600, 0 and +600 nm (in that order in the file), two levels each, and the macro
    /// photo. The red of each picture is 20 + 80 × plane + 40 × level.
    fn stack() -> Vec<Dir> {
        let mut dirs = Vec::new();
        for (z, red) in [(-600, 20u8), (0, 100), (600, 180)] {
            dirs.push(ndpi_dir(&ramp(360, 600, red), 40.0, z, 15));
            dirs.push(ndpi_dir(&ramp(90, 150, red + 40), 10.0, z, 0));
        }
        // the −600 plane says something else, to see which directory the numbers come from
        set(&mut dirs[0], 282, V::Ratio(10_000, 1));
        set(&mut dirs[0], 65422, V::SLong(7));
        set(&mut dirs[0], 65423, V::SLong(8));
        dirs.push(ndpi_dir(&ramp(64, 32, 240), -1.0, 0, 0));
        dirs
    }

    fn open(d: &TestDir, dirs: &[Dir]) -> Result<NdpiSource, String> {
        NdpiSource::open(&d.file("s.ndpi", &tiff(dirs)))
    }

    /// Size, scale and offsets decide where NDPA annotations land: all from the 0 µm plane.
    #[test]
    fn metadata_is_the_nominal_planes() {
        let d = TestDir::new("ndpis-meta");
        let s = open(&d, &stack()).unwrap();
        let i = s.info();
        assert_eq!((i.format.as_str(), i.vendor.as_deref(), i.width, i.height), ("ndpi", Some("hamamatsu"), 360, 600));
        assert_eq!((i.mpp_x, i.mpp_y, i.calibrated), (0.25, 0.5, true), "40 000 and 20 000 px/cm");
        assert_eq!((i.x_offset_nm, i.y_offset_nm), (1_500_000.0, -2_500_000.0));
        assert_eq!(i.levels.iter().map(|l| (l.width, l.height, l.downsample)).collect::<Vec<_>>(), [(360, 600, 1.0), (90, 150, 4.0)]);
        assert_eq!(i.z_planes.iter().map(|z| (z.index, z.offset_nm, z.label.as_str())).collect::<Vec<_>>(), [(1, Some(-600.0), "−0.6 µm"), (0, Some(0.0), "0 µm"), (2, Some(600.0), "+0.6 µm")]);
        assert_eq!(i.associated, ["macro"]);

        // no plane at 0: the lowest one is the default, with its own numbers
        let mut two = stack();
        two.drain(2..4);
        let s = open(&d, &two).unwrap();
        assert_eq!((s.info().mpp_x, s.info().x_offset_nm, s.info().y_offset_nm), (1.0, 7.0, 8.0));
        assert_eq!(s.info().z_planes[0].index, 0);
        assert!(s.region(0, 0, 64, 64, 64, 64, 0).unwrap().get_pixel(5, 5).0[0].abs_diff(20) < 5);

        // no offset tag at all: that is the nominal plane
        let mut one = vec![ndpi_dir(&ramp(48, 32, 10), 40.0, 0, 3)];
        one[0].retain(|(t, _)| ![65422, 65423, 65424].contains(t));
        let s = open(&d, &one).unwrap();
        assert_eq!((s.info().x_offset_nm, s.info().y_offset_nm, s.info().z_planes.len()), (0.0, 0.0, 1));
        assert!(s.info().associated.is_empty() && s.associated("macro").is_err());
    }

    /// One known direction gives the scale of both; none leaves the slide uncalibrated.
    #[test]
    fn partial_calibration() {
        let d = TestDir::new("ndpis-mpp");
        let mpp = |x: Option<u32>, y: Option<u32>, unit: Option<u16>| {
            let mut dir = ndpi_dir(&ramp(48, 32, 10), 40.0, 0, 3);
            dir.retain(|(t, _)| ![282, 283, 296].contains(t));
            [(282, x), (283, y)].iter().for_each(|(t, v)| v.iter().for_each(|v| dir.push((*t, V::Ratio(*v, 1)))));
            unit.iter().for_each(|u| dir.push((296, short(*u))));
            let s = open(&d, &[dir]).unwrap();
            (s.info.mpp_x, s.info.mpp_y, s.info.calibrated)
        };
        assert_eq!(mpp(Some(40_000), None, Some(3)), (0.25, 0.25, true));
        assert_eq!(mpp(None, Some(20_000), Some(3)), (0.5, 0.5, true));
        assert_eq!(mpp(None, None, Some(3)), (1.0, 1.0, false));
        assert_eq!(mpp(Some(50_800), Some(25_400), None), (0.5, 1.0, true), "inches when no unit is given");
        assert_eq!(mpp_from_resolution(Some(200.0), Some(3)), Some(50.0), "50 µm/px is the coarsest that counts");
    }

    /// The tile URL's z picks the plane, and tiles are the same pixels as the level they come from.
    #[test]
    fn tiles_of_each_plane() {
        let d = TestDir::new("ndpis-tiles");
        let s = open(&d, &stack()).unwrap();
        let max = crate::source::dz_max_level(360, 600);
        for (z, red) in [(0, 100u8), (1, 20), (2, 180)] {
            let full = decode(&restart_jpeg(&ramp(360, 600, red), 15).0);
            let small = decode(&jpeg(&ramp(90, 150, red + 40)));
            assert!(s.tile(max, 1, 2, z).unwrap() == window(&full, 256, 512, 104, 88), "plane {z}, last tile");
            assert!(s.tile(max, 0, 1, z).unwrap() == window(&full, 0, 256, 256, 256), "plane {z}");
            assert!(s.tile(max - 2, 0, 0, z).unwrap() == small, "plane {z}, a quarter of the size");
            assert!(s.region(8, 8, 40, 40, 40, 40, z).unwrap() == window(&full, 8, 8, 40, 40));
        }
        assert!(s.tile(max, 0, 0, 3).is_err() && s.region(0, 0, 9, 9, 9, 9, 3).is_err(), "there are three planes");
        assert!(s.tile(max, 2, 0, 0).is_err() && s.tile(max + 1, 0, 0, 0).is_err());
        // in between, a tile is an average of level 0's pixels (as OpenSlide's 2 × level)
        let half = s.tile(max - 1, 0, 0, 0).unwrap();
        assert_eq!(half.dimensions(), (180, 256));
        let full = decode(&restart_jpeg(&ramp(360, 600, 100), 15).0);
        let mean = image::imageops::thumbnail(&window(&full, 0, 0, 360, 512), 180, 256);
        assert!(max_diff(&half, &mean) <= 1);
    }

    #[test]
    fn macro_photo() {
        let d = TestDir::new("ndpis-macro");
        let photo = decode(&jpeg(&ramp(64, 32, 240)));
        let s = open(&d, &stack()).unwrap();
        assert!(s.associated("macro").unwrap() == photo);
        assert!(s.associated("label").is_err());
        for (tag, v) in [(279, None), (273, None), (279, Some(0)), (279, Some((64 << 20) + 1)), (279, Some(40))] {
            let mut dirs = stack();
            dirs[6].retain(|(t, _)| *t != tag);
            v.iter().for_each(|v| dirs[6].push((tag, long(*v))));
            let s = open(&d, &dirs).unwrap();
            assert!(s.associated("macro").is_err(), "tag {tag} = {v:?}");
        }
    }

    #[test]
    fn unreadable_files_say_why() {
        let d = TestDir::new("ndpis-bad");
        let e = NdpiSource::open(d.0.join("none.ndpi").to_str().unwrap()).err().unwrap();
        assert!(e.starts_with("NDPI: "), "{e}");
        let e = open(&d, &[vec![(256, long(5))]]).err().unwrap();
        assert!(e.contains("doesn't handle"), "{e}");
    }

    /// The same hand-built file through OpenSlide: same size, scale, offsets, planes and pixels, so
    /// annotations made on the iPad and on a computer line up. (`OpenSlideSource` reads the planes other
    /// than 0 µm with ndpi.rs.)
    #[cfg(not(target_os = "ios"))]
    #[test]
    fn agrees_with_openslide() {
        use super::super::fixtures::has_openslide;
        if !has_openslide() {
            eprintln!("skipping: OpenSlide isn't fetched");
            return;
        }
        let d = TestDir::new("ndpis-openslide");
        let mut dirs = stack();
        dirs.rotate_left(2); // OpenSlide wants the 0 µm plane's directories first
        let mine = open(&d, &dirs).unwrap();
        let os = super::super::openslide::OpenSlideSource::open(d.0.join("s.ndpi").to_str().unwrap()).unwrap();
        let (a, b) = (mine.info(), os.info());
        assert_eq!((a.width, a.height, a.mpp_x, a.mpp_y, a.calibrated), (b.width, b.height, b.mpp_x, b.mpp_y, b.calibrated));
        assert_eq!((a.x_offset_nm, a.y_offset_nm), (b.x_offset_nm, b.y_offset_nm));
        assert_eq!((&a.z_planes, &a.associated, &a.vendor), (&b.z_planes, &b.associated, &b.vendor));
        assert_eq!(b.format, "openslide");
        let max = crate::source::dz_max_level(360, 600);
        for z in 0..3 {
            for (level, x, y) in [(max, 0, 0), (max, 1, 2), (max - 2, 0, 0)] {
                let diff = max_diff(&mine.tile(level, x, y, z).unwrap(), &os.tile(level, x, y, z).unwrap());
                assert!(diff <= 3, "plane {z}, level {level}, tile {x}, {y}: {diff}");
            }
        }
        assert!(os.tile(max, 0, 0, 3).is_err());
        assert!(max_diff(&mine.associated("macro").unwrap(), &os.associated("macro").unwrap()) <= 3);
        // a file with one plane, whatever its name says
        let one = d.file("one.ndpi", &tiff(&stack()[2..4]));
        let os = super::super::openslide::OpenSlideSource::open(&one).unwrap();
        assert_eq!(os.info().z_planes, [crate::source::single_plane()]);
    }
}
