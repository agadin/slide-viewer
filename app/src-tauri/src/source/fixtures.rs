//! Small hand-built slide files for the reader tests: a TIFF writer and JPEGs with restart markers,
//! put together byte by byte from the TIFF and JPEG layouts (no reader code used), so the tests need
//! no sample slides and run everywhere, CI included.

use std::path::{Path, PathBuf};

use image::{Rgb, RgbImage};

/// A folder of its own per test, removed when the test ends.
pub struct TestDir(pub PathBuf);

impl TestDir {
    pub fn new(tag: &str) -> TestDir {
        let d = std::env::temp_dir().join(format!("sv-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        TestDir(d)
    }
    /// Write a file and return its path.
    pub fn file(&self, name: &str, bytes: &[u8]) -> String {
        let p = self.0.join(name);
        std::fs::write(&p, bytes).unwrap();
        p.to_str().unwrap().to_string()
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The value of one TIFF tag.
#[derive(Clone)]
pub enum V {
    Short(Vec<u16>),
    Long(Vec<u32>),
    SLong(i32),
    Float(f32),
    Ratio(u32, u32),
    Ascii(String),
    Undefined(Vec<u8>),
    /// image data written elsewhere in the file: the tag holds where each piece starts (LONG)
    Data(Vec<Vec<u8>>),
}

pub fn short(v: u16) -> V {
    V::Short(vec![v])
}
pub fn long(v: u32) -> V {
    V::Long(vec![v])
}

pub type Dir = Vec<(u16, V)>;

/// Replace or add a tag.
pub fn set(dir: &mut Dir, tag: u16, v: V) {
    dir.retain(|(t, _)| *t != tag);
    dir.push((tag, v));
}

/// A little-endian classic TIFF: header, then per directory its data, its out-of-line values and the
/// directory itself.
pub fn tiff(dirs: &[Dir]) -> Vec<u8> {
    let mut f: Vec<u8> = b"II*\0\0\0\0\0".to_vec();
    let mut link = 4; // where the offset of the next directory goes
    for d in dirs {
        let mut d = d.clone();
        d.sort_by_key(|(t, _)| *t);
        let mut entries: Vec<u8> = Vec::new();
        for (tag, v) in &d {
            let (ty, count, bytes): (u16, usize, Vec<u8>) = match v {
                V::Short(v) => (3, v.len(), v.iter().flat_map(|x| x.to_le_bytes()).collect()),
                V::Long(v) => (4, v.len(), v.iter().flat_map(|x| x.to_le_bytes()).collect()),
                V::SLong(v) => (9, 1, v.to_le_bytes().to_vec()),
                V::Float(v) => (11, 1, v.to_le_bytes().to_vec()),
                V::Ratio(n, d) => (5, 1, [n.to_le_bytes(), d.to_le_bytes()].concat()),
                V::Ascii(s) => (2, s.len() + 1, [s.as_bytes(), &[0]].concat()),
                V::Undefined(v) => (7, v.len(), v.clone()),
                V::Data(parts) => {
                    let mut at = Vec::new();
                    for p in parts {
                        at.extend_from_slice(&(f.len() as u32).to_le_bytes());
                        f.extend_from_slice(p);
                    }
                    (4, parts.len(), at)
                }
            };
            entries.extend_from_slice(&tag.to_le_bytes());
            entries.extend_from_slice(&ty.to_le_bytes());
            entries.extend_from_slice(&(count as u32).to_le_bytes());
            if bytes.len() <= 4 {
                let mut b = bytes;
                b.resize(4, 0);
                entries.extend_from_slice(&b);
            } else {
                if f.len() % 2 == 1 {
                    f.push(0);
                }
                entries.extend_from_slice(&(f.len() as u32).to_le_bytes());
                f.extend_from_slice(&bytes);
            }
        }
        if f.len() % 2 == 1 {
            f.push(0);
        }
        let here = (f.len() as u32).to_le_bytes();
        f[link..link + 4].copy_from_slice(&here);
        f.extend_from_slice(&(d.len() as u16).to_le_bytes());
        f.extend_from_slice(&entries);
        link = f.len();
        f.extend_from_slice(&[0; 4]);
    }
    f
}

/// A baseline JPEG (4:4:4, so its MCUs are 8 × 8 px).
pub fn jpeg(img: &RgbImage) -> Vec<u8> {
    let mut j = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut j, 100).encode(img.as_raw(), img.width(), img.height(), image::ExtendedColorType::Rgb8).unwrap();
    j
}

pub fn decode(j: &[u8]) -> RgbImage {
    image::load_from_memory_with_format(j, image::ImageFormat::Jpeg).unwrap().to_rgb8()
}

/// (position of the first byte of segment `marker`, position after it)
pub fn segment(j: &[u8], marker: u8) -> (usize, usize) {
    let mut i = 2;
    loop {
        let end = i + 2 + u16::from_be_bytes([j[i + 2], j[i + 3]]) as usize;
        if j[i + 1] == marker {
            return (i, end);
        }
        i = end;
    }
}

/// One JPEG cut into restart intervals of `mcus` MCUs (8 × 8 px each), as NDPI stores its levels, and
/// where each interval starts. An interval stands on its own, so each is encoded as a small JPEG and
/// its compressed data copied.
pub fn restart_jpeg(img: &RgbImage, mcus: u32) -> (Vec<u8>, Vec<u32>) {
    let (w, h) = img.dimensions();
    assert_eq!(w.div_ceil(8) % mcus, 0, "a row must be a whole number of intervals");
    let iw = mcus * 8;
    let (mut out, mut starts) = (Vec::new(), Vec::new());
    for row in 0..h.div_ceil(8) {
        for col in 0..w.div_ceil(iw) {
            // past the edge the last column/row is repeated, as encoders do
            let cell = RgbImage::from_fn(iw, 8, |x, y| *img.get_pixel((col * iw + x).min(w - 1), (row * 8 + y).min(h - 1)));
            let j = jpeg(&cell);
            let data = segment(&j, 0xDA).1;
            if starts.is_empty() {
                let (sof, _) = segment(&j, 0xC0);
                let sos = segment(&j, 0xDA).0;
                out.extend_from_slice(&j[..sos]);
                out[sof + 5..sof + 7].copy_from_slice(&(h as u16).to_be_bytes());
                out[sof + 7..sof + 9].copy_from_slice(&(w as u16).to_be_bytes());
                out.extend_from_slice(&[0xFF, 0xDD, 0, 4]);
                out.extend_from_slice(&(mcus as u16).to_be_bytes());
                out.extend_from_slice(&j[sos..data]);
            } else {
                out.extend_from_slice(&[0xFF, 0xD0 + ((starts.len() - 1) % 8) as u8]);
            }
            starts.push(out.len() as u32);
            out.extend_from_slice(&j[data..j.len() - 2]);
        }
    }
    out.extend_from_slice(&[0xFF, 0xD9]);
    (out, starts)
}

/// A picture where every pixel says where it is: red names the picture, green rises to the right and
/// blue downwards (both 0–255 over the whole picture).
pub fn ramp(w: u32, h: u32, name: u8) -> RgbImage {
    RgbImage::from_fn(w, h, |x, y| Rgb([name, (x * 255 / w.max(2)) as u8, (y * 255 / h.max(2)) as u8]))
}

/// Largest difference of any channel.
pub fn max_diff(a: &RgbImage, b: &RgbImage) -> u8 {
    assert_eq!(a.dimensions(), b.dimensions());
    a.as_raw().iter().zip(b.as_raw()).map(|(p, q)| p.abs_diff(*q)).max().unwrap_or(0)
}

/// `img` placed on a white w × h canvas with its (x, y) at the canvas's top-left.
pub fn window(img: &RgbImage, x: i64, y: i64, w: u32, h: u32) -> RgbImage {
    RgbImage::from_fn(w, h, |i, j| {
        let (sx, sy) = (x + i as i64, y + j as i64);
        if sx >= 0 && sy >= 0 && sx < img.width() as i64 && sy < img.height() as i64 { *img.get_pixel(sx as u32, sy as u32) } else { Rgb([255, 255, 255]) }
    })
}

/// One tiled level (JPEG tiles of `tile` × `tile`), and its picture as the tiles decode to it.
pub fn tiled_dir(img: &RgbImage, tile: u32) -> (Dir, RgbImage) {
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

/// Whether OpenSlide was fetched into this source tree (tools/fetch-openslide.sh; CI always does).
/// Looks at the folders, not at the code that loads it, so a loading bug can't skip its own tests.
pub fn has_openslide() -> bool {
    ["frameworks", "lib"].iter().any(|d| {
        std::fs::read_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join(d)).is_ok_and(|r| r.flatten().any(|e| e.file_name().to_string_lossy().contains("openslide")))
    })
}

/// The small public Aperio slide the iPad app ships with.
pub fn sample_svs() -> String {
    concat!(env!("CARGO_MANIFEST_DIR"), "/samples/CMU-1-Small-Region.svs").to_string()
}

/// One image directory of an NDPI: the size, one JPEG strip and the Hamamatsu tags.
/// `mcus` > 0 cuts the JPEG into restart intervals and lists them (tag 65426).
pub fn ndpi_dir(img: &RgbImage, lens: f32, z_nm: i32, mcus: u32) -> Dir {
    let (data, starts) = if mcus > 0 { restart_jpeg(img, mcus) } else { (jpeg(img), vec![]) };
    let mut d = vec![
        (256, long(img.width())),
        (257, long(img.height())),
        (258, V::Short(vec![8, 8, 8])),
        (259, short(7)),
        (262, short(6)),
        (271, V::Ascii("Hamamatsu".into())),
        (277, short(3)),
        (278, long(img.height())),
        (279, long(data.len() as u32)),
        (273, V::Data(vec![data])),
        (282, V::Ratio(40_000, 1)),
        (283, V::Ratio(20_000, 1)),
        (296, short(3)),
        (65420, long(1)),
        (65421, V::Float(lens)),
        (65422, V::SLong(1_500_000)),
        (65423, V::SLong(-2_500_000)),
        (65424, V::SLong(z_nm)),
    ];
    if mcus > 0 {
        d.push((65426, V::Long(starts)));
    }
    d
}
