//! Native check: open each slide with the spike readers and save an overview and a full-resolution
//! crop from the middle. `cargo run --release --example render -- <out dir> <slide>…`
use std::time::Instant;
use wasm_readers_spike::Slide;
fn main() {
    let mut args = std::env::args().skip(1);
    let out = args.next().expect("out dir");
    for p in args {
        let t = Instant::now();
        match Slide::open(&p, "", 64 << 20) {
            Err(e) => println!("FAIL {p}: {e}"),
            Ok(s) => {
                let open_ms = t.elapsed().as_millis();
                let (w, h) = s.size();
                let k = 1024.0 / w.max(h) as f64;
                let t = Instant::now();
                let ov = s.region(0, 0, w as i64, h as i64, (w as f64 * k) as u32, (h as f64 * k) as u32);
                let ov_ms = t.elapsed().as_millis();
                let t = Instant::now();
                let crop = s.region(w as i64 / 2, h as i64 / 2, 512, 512, 512, 512);
                let crop_ms = t.elapsed().as_millis();
                let name = p.rsplit('/').next().unwrap().replace(' ', "_");
                let _ = ov.as_ref().map(|i| i.save(format!("{out}/{name}-overview.png")));
                let _ = crop.as_ref().map(|i| i.save(format!("{out}/{name}-full.png")));
                println!("OK   {name}: {}  open {open_ms}ms  overview {ov_ms}ms {}  crop {crop_ms}ms {}", s.info_json(),
                    ov.err().unwrap_or("ok".into()), crop.err().unwrap_or("ok".into()));
            }
        }
    }
}
