use std::time::Instant;
use wasm_readers_spike::source::ndpi::NdpiZStack;
fn main() {
    for p in std::env::args().skip(1) {
        let t = Instant::now();
        match NdpiZStack::open(&p, 0, 0) {
            Err(e) => println!("FAIL {p}: {e}"),
            Ok(None) => println!("NONE {p}: layout not handled"),
            Ok(Some(z)) => {
                let (w, h) = z.size();
                let open_ms = t.elapsed().as_millis();
                let s = 1024.0 / w.max(h) as f64;
                let t = Instant::now();
                let ov = z.region(0, 0, 0, w as i64, h as i64, (w as f64 * s) as u32, (h as f64 * s) as u32);
                let ov_ms = t.elapsed().as_millis();
                let t = Instant::now();
                let full = z.region(0, w as i64 / 2, h as i64 / 2, 512, 512, 512, 512);
                let full_ms = t.elapsed().as_millis();
                let name = p.rsplit('/').next().unwrap();
                if let Ok(i) = &ov { let _ = i.save(format!("/out/{name}-overview.png")); }
                if let Ok(i) = &full { let _ = i.save(format!("/out/{name}-full.png")); }
                println!("{p}: {w}x{h} planes {:?}  open {open_ms}ms  overview {ov_ms}ms {}  full-res 512px {full_ms}ms {}",
                    z.offsets_nm(), ov.is_ok(), full.as_ref().map(|_| "ok".to_string()).unwrap_or_else(|e| e.clone()));
            }
        }
    }
}
