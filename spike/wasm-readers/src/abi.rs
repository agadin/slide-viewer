//! What the iPad test page's Web Worker calls (plain C ABI, no wasm-bindgen). Each worker has its own
//! instance and opens the same picked file. Results (JSON, RGBA pixels or an error message) go into one
//! buffer the worker reads with `sv_result_ptr` / `sv_result_len`.

use std::cell::RefCell;

use crate::{vfs, Slide};

thread_local! {
    static SLIDE: RefCell<Option<Slide>> = const { RefCell::new(None) };
    static RESULT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

fn set_result(v: Vec<u8>) {
    RESULT.with(|r| *r.borrow_mut() = v);
}

fn fail(e: String) -> i32 {
    set_result(e.into_bytes());
    -1
}

fn rgba(img: image::RgbImage) -> i32 {
    let (w, h) = img.dimensions();
    let mut v = Vec::with_capacity(w as usize * h as usize * 4);
    for p in img.pixels() {
        v.extend_from_slice(&[p[0], p[1], p[2], 255]);
    }
    set_result(v);
    // w and h are at most a few thousand
    ((w as i32) << 16) | h as i32
}

#[unsafe(no_mangle)]
pub extern "C" fn sv_result_ptr() -> *const u8 {
    RESULT.with(|r| r.borrow().as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn sv_result_len() -> usize {
    RESULT.with(|r| r.borrow().len())
}

/// Install a panic hook that leaves the message in the result buffer (the call then traps).
#[unsafe(no_mangle)]
pub extern "C" fn sv_init() {
    std::panic::set_hook(Box::new(|info| set_result(format!("panic: {info}").into_bytes())));
}

/// Open the picked file. `kind`: 1 = NDPI, 2 = SVS, 0 = try both. `cache_mb`: decoded tiles to keep.
/// 0 on success (result = info JSON), -1 on failure (result = message).
#[unsafe(no_mangle)]
pub extern "C" fn sv_open(size: f64, kind: u32, cache_mb: u32) -> i32 {
    vfs::set_size(size as u64);
    let kind = match kind {
        1 => "ndpi",
        2 => "svs",
        _ => "",
    };
    match Slide::open("picked", kind, (cache_mb as usize) << 20) {
        Ok(s) => {
            set_result(s.info_json().into_bytes());
            SLIDE.with(|c| *c.borrow_mut() = Some(s));
            0
        }
        Err(e) => fail(e),
    }
}

fn with_slide(f: impl FnOnce(&Slide) -> Result<image::RgbImage, String>) -> i32 {
    SLIDE.with(|c| match c.borrow().as_ref() {
        None => fail("no slide open".into()),
        Some(s) => match f(s) {
            Ok(img) => rgba(img),
            Err(e) => fail(e),
        },
    })
}

/// One Deep-Zoom tile as RGBA: returns (width << 16) | height, or -1.
#[unsafe(no_mangle)]
pub extern "C" fn sv_tile(level: u32, x: u32, y: u32) -> i32 {
    with_slide(|s| s.dz_tile(level, x, y))
}

/// A full-resolution rectangle scaled to out_w × out_h, as RGBA (the overview uses it).
#[unsafe(no_mangle)]
pub extern "C" fn sv_region(x: f64, y: f64, w: f64, h: f64, out_w: u32, out_h: u32) -> i32 {
    with_slide(|s| s.region(x as i64, y as i64, w as i64, h as i64, out_w, out_h))
}
