use std::time::Instant;
use wasm_readers_spike::source;
fn main() {
    source::cache::set_cache_dir("/cache".into());
    for p in std::env::args().skip(1) {
        let t = Instant::now();
        match source::open_source(&p, 0) {
            Err(e) => println!("FAIL {p}: {}", e.chars().take(160).collect::<String>()),
            Ok(s) => {
                let i = s.info();
                let open_ms = t.elapsed().as_millis();
                let t = Instant::now();
                let ov = s.overview(512, 0);
                let ov_ms = t.elapsed().as_millis();
                let max = source::dz_max_level(i.width, i.height);
                let t = Instant::now();
                let tile = s.tile(max, 0, 0, 0);
                let tile_ms = t.elapsed().as_millis();
                let name = p.rsplit('/').next().unwrap().replace(' ', "_");
                if let Ok(img) = &ov { let _ = img.save(format!("/out/{name}.png")); }
                println!("OK   {p}: {}x{}  open {open_ms}ms  overview {} {ov_ms}ms  full-res tile {} {tile_ms}ms",
                    i.width, i.height,
                    ov.as_ref().map(|i| format!("{}x{}", i.width(), i.height())).unwrap_or_else(|e| format!("ERR {e}")),
                    tile.as_ref().map(|i| format!("{}x{}", i.width(), i.height())).unwrap_or_else(|e| format!("ERR {e}")));
            }
        }
    }
}
