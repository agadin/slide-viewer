//! OpenSlide backend: .ndpi .svs .tif/.tiff (tiled) .scn .mrxs .vms .vmu .bif .svslide, DICOM.
//! Owner: formats builder. Wraps the FFI in `crate::slide`.
//!
//! NDPI z-stacks: OpenSlide serves the plane at 0 µm; the other focal planes are read directly
//! from the file by `ndpi.rs`. Plane index 0 is always the nominal (0 µm) plane.
//!
//! Scanned area: some formats (Leica `.scn`, MIRAX) put level 0 in the coordinates of the whole
//! glass slide, and only part of it was scanned (`openslide.bounds-*`). Leica-1.scn is 53130 ×
//! 153470 px of which the tissue region is 36832 × 38432. Showing all of it opened the slide as a
//! speck in a mostly blank strip (and the browser thumbnail likewise), so the image is cropped to
//! the bounds (`Crop`). To keep annotation positions where they were before the crop (nm from the
//! centre of the full level 0), the crop's shift goes into `x_offset_nm`/`y_offset_nm`.

use image::{imageops::FilterType, RgbImage};

use super::ndpi::NdpiZStack;
use super::plain::MAX_PLAUSIBLE_MPP;
use super::{dz_tile_rect, make_planes, single_plane, LevelInfo, SlideSource, SourceInfo};
use crate::slide::Slide;

pub struct OpenSlideSource {
    slide: Slide,
    info: SourceInfo,
    /// extra NDPI focal planes, and for each `ZPlane::index` its position in `zstack.offsets_nm()`
    zstack: Option<(NdpiZStack, Vec<usize>)>,
    /// level-0 position of this image's (0, 0): the top-left of `openslide.bounds-*`, else (0, 0)
    origin: (i64, i64),
}

/// The part of level 0 the app shows: (x, y, w, h) in level-0 pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Crop {
    pub x: i64,
    pub y: i64,
    pub w: i64,
    pub h: i64,
}

impl Crop {
    /// The scanned area from OpenSlide's `bounds-{x,y,width,height}` properties, clamped to
    /// level 0. The whole of level 0 when there are no bounds or they don't make sense.
    pub fn from_bounds(width: i64, height: i64, bounds: [Option<f64>; 4]) -> Crop {
        let full = Crop { x: 0, y: 0, w: width, h: height };
        let [Some(bx), Some(by), Some(bw), Some(bh)] = bounds else { return full };
        let (x0, y0) = ((bx.round() as i64).clamp(0, width), (by.round() as i64).clamp(0, height));
        let (x1, y1) = (((bx + bw).round() as i64).min(width), ((by + bh).round() as i64).min(height));
        if x1 - x0 < 1 || y1 - y0 < 1 {
            return full;
        }
        Crop { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
    }

    /// nm to add to the image's offsets so NDPA positions (nm from the image centre + offset)
    /// stay relative to the centre of the full level 0: (x + w/2 − width/2) · mpp · 1000.
    pub fn centre_shift_nm(&self, width: i64, height: i64, mpp_x: f64, mpp_y: f64) -> (f64, f64) {
        (
            (self.x as f64 + self.w as f64 / 2.0 - width as f64 / 2.0) * mpp_x * 1000.0,
            (self.y as f64 + self.h as f64 / 2.0 - height as f64 / 2.0) * mpp_y * 1000.0,
        )
    }
}

impl OpenSlideSource {
    pub fn open(path: &str) -> Result<OpenSlideSource, String> {
        let slide = Slide::open(path)?;
        let (full_w, full_h) = (slide.levels[0].0, slide.levels[0].1);
        let crop = Crop::from_bounds(
            full_w,
            full_h,
            ["openslide.bounds-x", "openslide.bounds-y", "openslide.bounds-width", "openslide.bounds-height"].map(|k| slide.property_f64(k)),
        );
        let (width, height) = (crop.w, crop.h);
        // generic TIFFs report their dpi as mpp: 72 dpi (352 µm/px) is not a calibration
        let mx = slide.property_f64("openslide.mpp-x").filter(|v| *v > 0.0 && *v <= MAX_PLAUSIBLE_MPP);
        let my = slide.property_f64("openslide.mpp-y").filter(|v| *v > 0.0 && *v <= MAX_PLAUSIBLE_MPP);
        let calibrated = mx.is_some() || my.is_some();
        let (mpp_x, mpp_y) = match (mx, my) {
            (Some(x), Some(y)) => (x, y),
            (Some(x), None) => (x, x),
            (None, Some(y)) => (y, y),
            (None, None) => (1.0, 1.0),
        };
        let vendor = slide.property("openslide.vendor");
        let mut zstack = None;
        let mut z_planes = vec![single_plane()];
        if vendor.as_deref() == Some("hamamatsu") && path.to_lowercase().ends_with(".ndpi") {
            // a z-stack reader failure never blocks opening the slide: it just stays one plane
            if let Ok(Some(z)) = NdpiZStack::open(path, width, height) {
                let offs = z.offsets_nm();
                if let Some(nominal) = offs.iter().position(|o| *o == 0.0) {
                    let (planes, pos) = make_planes(&offs.iter().map(|o| Some(*o)).collect::<Vec<_>>(), nominal);
                    z_planes = planes;
                    zstack = Some((z, pos));
                }
            }
        }
        let (shift_x, shift_y) = crop.centre_shift_nm(full_w, full_h, mpp_x, mpp_y);
        let cropped = (crop.w, crop.h) != (full_w, full_h);
        let info = SourceInfo {
            time_points: vec![],
            series: vec![],
            series_index: 0,
            series_kind: "Image".into(),
            format: "openslide".into(),
            vendor,
            width,
            height,
            mpp_x,
            mpp_y,
            calibrated,
            x_offset_nm: slide.property_f64("hamamatsu.XOffsetFromSlideCentre").unwrap_or(0.0) + shift_x,
            y_offset_nm: slide.property_f64("hamamatsu.YOffsetFromSlideCentre").unwrap_or(0.0) + shift_y,
            levels: slide
                .levels
                .iter()
                .map(|&(w, h, d)| match cropped {
                    false => LevelInfo { width: w, height: h, downsample: d },
                    true => LevelInfo { width: (crop.w as f64 / d).ceil() as i64, height: (crop.h as f64 / d).ceil() as i64, downsample: d },
                })
                .collect(),
            z_planes,
            associated: slide.associated_names(),
        };
        Ok(OpenSlideSource { slide, info, zstack, origin: (crop.x, crop.y) })
    }

    /// level-0 rect → out_w × out_h using the best native level
    fn read_scaled(&self, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32, z: u32) -> Result<RgbImage, String> {
        if z != 0 {
            if let Some((zs, pos)) = &self.zstack {
                let plane = *pos.get(z as usize).ok_or("no such focal plane")?;
                return zs.region(plane, x, y, w, h, out_w, out_h);
            }
        }
        let ds = (w as f64 / out_w as f64).min(h as f64 / out_h as f64).max(1.0);
        let best = self.slide.best_level_for_downsample(ds);
        let lds = self.slide.levels[best].2;
        let rw = (w as f64 / lds).ceil().max(1.0) as i64;
        let rh = (h as f64 / lds).ceil().max(1.0) as i64;
        let img = self.slide.read_region(x + self.origin.0, y + self.origin.1, best, rw, rh)?;
        Ok(if rw as u32 != out_w || rh as u32 != out_h {
            image::imageops::resize(&img, out_w, out_h, FilterType::Triangle)
        } else {
            img
        })
    }
}

impl SlideSource for OpenSlideSource {
    fn info(&self) -> &SourceInfo {
        &self.info
    }

    fn tile(&self, level: u32, x: u32, y: u32, z: u32) -> Result<RgbImage, String> {
        let (fx, fy, fw, fh, tw, th) = dz_tile_rect(self.info.width, self.info.height, level, x, y)?;
        self.read_scaled(fx, fy, fw, fh, tw, th, z)
    }

    fn associated(&self, name: &str) -> Result<RgbImage, String> {
        self.slide.read_associated(name)
    }

    fn region(&self, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32, z: u32) -> Result<RgbImage, String> {
        if w <= 0 || h <= 0 || out_w == 0 || out_h == 0 {
            return Err("empty region".into());
        }
        self.read_scaled(x, y, w, h, out_w, out_h, z)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    /// Leica-1.scn: level 0 is the whole glass (53130 × 153470) and the scan is one region.
    #[test]
    fn crops_to_scanned_bounds() {
        let b = [Some(10778.0), Some(35096.0), Some(36832.0), Some(38432.0)];
        assert_eq!(Crop::from_bounds(53130, 153470, b), Crop { x: 10778, y: 35096, w: 36832, h: 38432 });
        // no bounds, partial bounds, or nonsense: the whole image
        let full = Crop { x: 0, y: 0, w: 1000, h: 500 };
        assert_eq!(Crop::from_bounds(1000, 500, [None; 4]), full);
        assert_eq!(Crop::from_bounds(1000, 500, [Some(1.0), Some(2.0), None, Some(3.0)]), full);
        assert_eq!(Crop::from_bounds(1000, 500, [Some(2000.0), Some(0.0), Some(10.0), Some(10.0)]), full);
        assert_eq!(Crop::from_bounds(1000, 500, [Some(10.0), Some(20.0), Some(0.0), Some(10.0)]), full);
        assert_eq!(Crop::from_bounds(1000, 500, [Some(10.0), Some(20.0), Some(10.0), Some(0.0)]), full);
        assert_eq!(Crop::from_bounds(1000, 500, [Some(10.0), Some(600.0), Some(10.0), Some(10.0)]), full);
        assert_eq!(Crop::from_bounds(1000, 500, [Some(10.0), Some(20.0), Some(1.0), Some(1.0)]), Crop { x: 10, y: 20, w: 1, h: 1 });
        // bounds running past level 0 are clamped
        assert_eq!(Crop::from_bounds(1000, 500, [Some(900.0), Some(-5.0), Some(500.0), Some(100.0)]), Crop { x: 900, y: 0, w: 100, h: 95 });
    }

    /// A point keeps its NDPA position (nm from the full level 0's centre) after the crop.
    #[test]
    fn crop_keeps_annotation_positions() {
        let (w, h, mpp) = (53130i64, 153470i64, 0.5);
        let c = Crop::from_bounds(w, h, [Some(10778.0), Some(35096.0), Some(36832.0), Some(38432.0)]);
        let (sx, sy) = c.centre_shift_nm(w, h, mpp, mpp);
        // coords.ts imageToNm on the cropped image, and the same pixel on the full level 0
        let (px, py) = (1234.0, 5678.0);
        let cropped = ((px - c.w as f64 / 2.0) * mpp * 1000.0 + sx, (py - c.h as f64 / 2.0) * mpp * 1000.0 + sy);
        let full = ((px + c.x as f64 - w as f64 / 2.0) * mpp * 1000.0, (py + c.y as f64 - h as f64 / 2.0) * mpp * 1000.0);
        assert!((cropped.0 - full.0).abs() < 1e-6 && (cropped.1 - full.1).abs() < 1e-6, "{cropped:?} {full:?}");
        assert_eq!(Crop::from_bounds(w, h, [None; 4]).centre_shift_nm(w, h, mpp, mpp), (0.0, 0.0));
    }

    /// Renders tiles from a real slide when one is present (`cargo test -- --ignored`).
    /// Uses MSG's images folder read-only.
    #[test]
    #[ignore]
    fn renders_real_slide_tile() {
        let p = "/Users/alexandergadin/vscode/micro-speed-grader/images/VMS104.ndpi";
        if !Path::new(p).exists() {
            eprintln!("skipping: {p} not present");
            return;
        }
        let s = OpenSlideSource::open(p).expect("open");
        let max = super::super::dz_max_level(s.info.width, s.info.height);
        let full = s.tile(max, 10, 10, 0).unwrap();
        assert_eq!((full.width(), full.height()), (256, 256));
        assert!(s.info.calibrated && s.info.vendor.as_deref() == Some("hamamatsu"));
        assert_eq!(s.info.z_planes.len(), 1);
        assert!(s.info.associated.iter().any(|a| a == "macro"));
        let o = s.overview(512, 0).unwrap();
        assert!(o.width() <= 512 && o.height() <= 512);
    }

    /// VMS469 is a 9-plane NDPI z-stack: all planes are listed and every plane serves tiles.
    #[test]
    #[ignore]
    fn real_ndpi_focal_planes() {
        let p = "/Users/alexandergadin/vscode/micro-speed-grader/images/VMS469.ndpi";
        if !Path::new(p).exists() {
            eprintln!("skipping: {p} not present");
            return;
        }
        let s = OpenSlideSource::open(p).expect("open");
        let zp = &s.info.z_planes;
        assert_eq!(zp.len(), 9, "{zp:?}");
        assert_eq!(zp[4].index, 0);
        assert_eq!(zp[4].offset_nm, Some(0.0));
        assert_eq!(zp[0].label, "−0.8 µm");
        let max = super::super::dz_max_level(s.info.width, s.info.height);
        let (cx, cy) = ((s.info.width / 2 / 256) as u32, (s.info.height / 2 / 256) as u32);
        let t0 = s.tile(max, cx, cy, 0).unwrap();
        for z in 1..9 {
            let t = s.tile(max, cx, cy, z).unwrap();
            assert_eq!(t.dimensions(), t0.dimensions());
        }
        assert!(s.tile(max, cx, cy, 9).is_err());
        let low = s.tile(max - 6, 0, 0, 3).unwrap();
        assert!(low.width() > 0);
    }

    use super::super::fixtures::{decode, has_openslide, jpeg, long, max_diff, ndpi_dir, ramp, restart_jpeg, set, short, tiff, tiled_dir, window, TestDir, V};

    fn no_openslide() -> bool {
        let none = !has_openslide();
        if none {
            eprintln!("skipping: OpenSlide isn't fetched");
        }
        none
    }

    /// Regions at the scale of a level are that level's pixels, white outside the slide.
    #[test]
    fn regions_of_a_small_slide() {
        if no_openslide() {
            return;
        }
        let d = TestDir::new("os-regions");
        let (full, small) = (ramp(360, 600, 60), ramp(90, 150, 160));
        let file = d.file("a.ndpi", &tiff(&[ndpi_dir(&full, 40.0, 0, 15), ndpi_dir(&small, 10.0, 0, 0)]));
        let s = OpenSlideSource::open(&file).unwrap();
        let (full, small) = (decode(&restart_jpeg(&full, 15).0), decode(&jpeg(&small)));
        assert_eq!((s.info.width, s.info.height, s.info.levels[0].downsample), (360, 600, 1.0));
        for (x, y, w, h) in [(0, 0, 360, 600), (100, 250, 50, 20), (-10, -20, 40, 50), (350, 590, 20, 30)] {
            let r = s.region(x, y, w, h, w as u32, h as u32, 0).unwrap();
            assert!(max_diff(&r, &window(&full, x, y, w as u32, h as u32)) <= 3, "{w} × {h} at {x}, {y}");
        }
        assert!(max_diff(&s.region(120, 200, 120, 200, 30, 50, 0).unwrap(), &window(&small, 30, 50, 30, 50)) <= 3, "4 ×: the small level");
        // the finer direction decides; and enlarging starts from full resolution
        for (w, h, ow, oh) in [(80, 80, 20, 80), (80, 80, 80, 20), (20, 20, 80, 80)] {
            let r = s.region(0, 0, w, h, ow, oh, 0).unwrap();
            assert_eq!(r.dimensions(), (ow, oh));
            assert!(r.get_pixel(ow / 2, oh / 2).0[0].abs_diff(60) < 5, "{w} × {h} → {ow} × {oh}");
        }
        for (w, h, ow, oh) in [(0, 5, 5, 5), (5, 0, 5, 5), (-1, 5, 5, 5), (5, -1, 5, 5), (5, 5, 0, 5), (5, 5, 5, 0)] {
            assert!(s.region(0, 0, w, h, ow, oh, 0).is_err(), "{w} × {h} → {ow} × {oh}");
        }
        assert!(s.associated("macro").is_err());
    }

    /// The scale is the file's own; an implausible one (72 dpi) isn't a calibration.
    #[test]
    fn scale_from_the_file() {
        if no_openslide() {
            return;
        }
        let d = TestDir::new("os-scale");
        let mpp = |x: Option<u32>, y: Option<u32>| {
            let mut dir = ndpi_dir(&ramp(48, 32, 10), 40.0, 0, 3);
            dir.retain(|(t, _)| ![282, 283].contains(t));
            [(282, x), (283, y)].iter().for_each(|(t, v)| v.iter().for_each(|v| set(&mut dir, *t, V::Ratio(*v, 1))));
            let i = OpenSlideSource::open(&d.file("m.ndpi", &tiff(&[dir]))).unwrap().info;
            (i.mpp_x, i.mpp_y, i.calibrated)
        };
        assert_eq!(mpp(Some(40_000), Some(20_000)), (0.25, 0.5, true));
        assert_eq!(mpp(None, None), (1.0, 1.0, false));
        assert_eq!(mpp(Some(28), Some(28)), (1.0, 1.0, false), "357 µm/px");
        assert_eq!(mpp(Some(200), Some(200)), (50.0, 50.0, true), "50 µm/px is the coarsest that counts");
    }

    /// Leica: level 0 is the whole glass (400 × 800 px here) and the scan (128 × 96 px, at 100, 300) a part of
    /// it. The scan is what's shown, and the offsets keep annotations measured from the middle of the glass.
    #[test]
    fn a_scanned_area_on_the_glass() {
        if no_openslide() {
            return;
        }
        let d = TestDir::new("os-leica");
        let xml = r#"<?xml version="1.0"?><scn xmlns="http://www.leica-microsystems.com/scn/2010/10/01"><collection name="c" sizeX="200000" sizeY="400000">
<image name="macro"><creationDate>2020-01-01T00:00:00Z</creationDate><device model="Leica SCN400" version="1"/>
<pixels sizeX="40" sizeY="80"><dimension sizeX="40" sizeY="80" r="0" ifd="0"/></pixels><view sizeX="200000" sizeY="400000" offsetX="0" offsetY="0" spacingZ="0"/>
<scanSettings><objectiveSettings><objective>1</objective></objectiveSettings><illuminationSettings><numericalAperture>0.05</numericalAperture><illuminationSource>brightfield</illuminationSource></illuminationSettings></scanSettings></image>
<image name="main"><creationDate>2020-01-01T00:00:00Z</creationDate><device model="Leica SCN400" version="1"/>
<pixels sizeX="128" sizeY="96"><dimension sizeX="128" sizeY="96" r="0" ifd="1"/><dimension sizeX="32" sizeY="24" r="1" ifd="2"/></pixels><view sizeX="64000" sizeY="48000" offsetX="50000" offsetY="150000" spacingZ="0"/>
<scanSettings><objectiveSettings><objective>20</objective></objectiveSettings><illuminationSettings><numericalAperture>0.4</numericalAperture><illuminationSource>brightfield</illuminationSource></illuminationSettings></scanSettings></image></collection></scn>"#;
        let ((mut photo, _), (mut main, seen), (mut low, small)) = (tiled_dir(&ramp(40, 80, 200), 16), tiled_dir(&ramp(128, 96, 60), 32), tiled_dir(&ramp(32, 24, 120), 32));
        photo.push((270, V::Ascii(xml.into())));
        for (dir, res) in [(&mut photo, 2000), (&mut main, 20_000), (&mut low, 5000)] {
            dir.extend([(258, V::Short(vec![8; 3])), (277, short(3)), (284, short(1)), (254, long(0)), (282, V::Ratio(res, 1)), (283, V::Ratio(res, 1)), (296, short(3))]);
        }
        let s = OpenSlideSource::open(&d.file("a.scn", &tiff(&[photo, main, low]))).unwrap();
        let i = &s.info;
        assert_eq!((i.vendor.as_deref(), i.width, i.height, i.mpp_x, i.mpp_y), (Some("leica"), 128, 96, 0.5, 0.5));
        // the scan's middle is (164, 348), the glass's (200, 400): −36 and −52 px of 500 nm
        assert_eq!((i.x_offset_nm, i.y_offset_nm), (-18_000.0, -26_000.0));
        assert_eq!(i.levels.iter().map(|l| (l.width, l.height, l.downsample)).collect::<Vec<_>>(), [(128, 96, 1.0), (32, 24, 4.0)]);
        assert_eq!(i.z_planes, [single_plane()]);
        assert!(max_diff(&s.tile(7, 0, 0, 0).unwrap(), &seen) <= 3, "the scan, from its own corner");
        assert!(max_diff(&s.region(10, 20, 30, 40, 30, 40, 0).unwrap(), &window(&seen, 10, 20, 30, 40)) <= 3);
        assert!(max_diff(&s.tile(5, 0, 0, 0).unwrap(), &small) <= 3);
        assert_eq!(s.associated("macro").unwrap().dimensions(), (40, 80));
    }
}
