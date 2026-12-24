//! Small shared helpers for the backends: a byte-budgeted LRU, the tile-caching wrapper every
//! opened source goes through, and the app cache directory (for plain-image disk pyramids and
//! extracted CZI attachments).
//! Owner: formats builder.

use std::collections::HashMap;
use std::hash::Hash;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

use image::RgbImage;

use super::{SlideSource, SourceInfo};

// ---------------------------------------------------------------- cache directory

static CACHE_DIR: OnceLock<PathBuf> = OnceLock::new();

/// Called once at startup (lib.rs setup) with the app cache dir. Before that (and in tests)
/// the backends use `<temp>/slide-viewer-cache`.
pub fn set_cache_dir(dir: PathBuf) {
    let _ = CACHE_DIR.set(dir);
}

/// Root of the backend caches; `sub` is created if missing.
pub fn cache_dir(sub: &str) -> PathBuf {
    let base = CACHE_DIR.get().cloned().unwrap_or_else(|| std::env::temp_dir().join("slide-viewer-cache"));
    let d = base.join(sub);
    let _ = std::fs::create_dir_all(&d);
    d
}

/// FNV-1a 64 of a string: stable across runs (cache keys).
pub fn fnv64(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// A cache key for a file that changes when the file does (path + size + mtime).
pub fn file_key(path: &str) -> String {
    let meta = std::fs::metadata(path).ok();
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    let mtime = meta
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{:016x}", fnv64(&format!("{path}\u{0}{size}\u{0}{mtime}")))
}

/// The folder of a disk pyramid while it is being built. Unless it is `finish`ed it is removed again, so an
/// image that fails half-way doesn't leave gigabytes behind. Declare it before the canvas writing into it:
/// Windows can't delete a file that is still open, and locals are dropped last to first.
pub struct BuildDir {
    dir: PathBuf,
    done: bool,
}

impl BuildDir {
    pub fn new(dir: PathBuf) -> Result<BuildDir, String> {
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_file(dir.join("complete"));
        Ok(BuildDir { dir, done: false })
    }

    pub fn path(&self) -> &Path {
        &self.dir
    }

    /// The pyramid of a w × h image is complete: keep it.
    pub fn finish(mut self, w: u32, h: u32) -> Result<(), String> {
        std::fs::write(self.dir.join("complete"), format!("{w} {h}")).map_err(|e| e.to_string())?;
        self.done = true;
        Ok(())
    }
}

impl Drop for BuildDir {
    fn drop(&mut self) {
        if !self.done {
            let _ = std::fs::remove_dir_all(&self.dir);
            // the file's own folder too, when no other plane of it is there (only an empty one can go)
            if let Some(p) = self.dir.parent() {
                let _ = std::fs::remove_dir(p);
            }
        }
    }
}

// ---------------------------------------------------------------- LRU

/// Least-recently-used map with a cost budget (e.g. bytes). Eviction is O(n), which is fine
/// for the few hundred entries the tile caches hold.
pub struct Lru<K, V> {
    map: HashMap<K, (V, u64, usize)>,
    tick: u64,
    used: usize,
    budget: usize,
}

impl<K: Hash + Eq + Clone, V: Clone> Lru<K, V> {
    pub fn new(budget: usize) -> Self {
        Lru { map: HashMap::new(), tick: 0, used: 0, budget }
    }

    pub fn get(&mut self, k: &K) -> Option<V> {
        self.tick += 1;
        let t = self.tick;
        self.map.get_mut(k).map(|e| {
            e.1 = t;
            e.0.clone()
        })
    }

    pub fn put(&mut self, k: K, v: V, cost: usize) {
        if cost > self.budget {
            return;
        }
        self.tick += 1;
        if let Some(old) = self.map.insert(k, (v, self.tick, cost)) {
            self.used -= old.2;
        }
        self.used += cost;
        while self.used > self.budget {
            let Some(oldest) = self.map.iter().min_by_key(|(_, e)| e.1).map(|(k, _)| k.clone()) else { break };
            if let Some(e) = self.map.remove(&oldest) {
                self.used -= e.2;
            }
        }
    }

    pub fn len(&self) -> usize {
        self.map.len()
    }

    pub fn used(&self) -> usize {
        self.used
    }
}

// ---------------------------------------------------------------- tile-caching wrapper

/// Per-slide tile cache budget (decoded RGB). Frontend tiles are also cached by the webview,
/// so this mainly serves `region`/`overview` stitching and re-requests after a filter change.
pub const TILE_CACHE_BYTES: usize = 96 * 1024 * 1024;

/// Wraps a backend and remembers its recent Deep-Zoom tiles.
pub struct CachedSource {
    inner: Arc<dyn SlideSource>,
    tiles: Mutex<Lru<(u32, u32, u32, u32), Arc<RgbImage>>>,
}

impl CachedSource {
    pub fn new(inner: Arc<dyn SlideSource>) -> CachedSource {
        CachedSource { inner, tiles: Mutex::new(Lru::new(TILE_CACHE_BYTES)) }
    }
}

impl SlideSource for CachedSource {
    fn info(&self) -> &SourceInfo {
        self.inner.info()
    }

    fn tile(&self, level: u32, x: u32, y: u32, z: u32) -> Result<RgbImage, String> {
        let key = (level, x, y, z);
        if let Some(t) = self.tiles.lock().unwrap().get(&key) {
            return Ok((*t).clone());
        }
        let t = self.inner.tile(level, x, y, z)?;
        let cost = t.as_raw().len() + 64;
        self.tiles.lock().unwrap().put(key, Arc::new(t.clone()), cost);
        Ok(t)
    }

    fn associated(&self, name: &str) -> Result<RgbImage, String> {
        self.inner.associated(name)
    }

    fn region(&self, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32, z: u32) -> Result<RgbImage, String> {
        self.inner.region(x, y, w, h, out_w, out_h, z)
    }

    fn overview(&self, max_px: u32, z: u32) -> Result<RgbImage, String> {
        self.inner.overview(max_px, z)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lru_evicts_least_recent() {
        let mut l: Lru<u32, u32> = Lru::new(3);
        l.put(1, 10, 1);
        l.put(2, 20, 1);
        l.put(3, 30, 1);
        assert_eq!(l.get(&1), Some(10)); // 2 is now the oldest
        l.put(4, 40, 1);
        assert_eq!(l.get(&2), None);
        assert_eq!(l.get(&1), Some(10));
        assert_eq!(l.len(), 3);
        l.put(5, 50, 10); // larger than the budget: ignored
        assert_eq!(l.get(&5), None);
        l.put(1, 11, 2); // replace grows cost, evicts the oldest (3)
        assert_eq!(l.used(), 3);
        assert_eq!(l.get(&3), None);
    }

    #[test]
    fn keys_are_stable() {
        assert_eq!(fnv64(""), 0xcbf29ce484222325);
        assert_ne!(fnv64("a"), fnv64("b"));
        assert_eq!(file_key("/nonexistent/x"), file_key("/nonexistent/x"));
    }

    use super::super::fixtures::TestDir;
    use std::sync::atomic::{AtomicU32, Ordering};

    #[test]
    fn unfinished_builds_are_removed() {
        let d = TestDir::new("cache-build");
        let (file, plane) = (d.0.join("file"), d.0.join("file").join("z0"));
        let other = d.0.join("file").join("z1");
        std::fs::create_dir_all(&plane).unwrap();
        std::fs::write(plane.join("complete"), "1 1").unwrap();
        let b = BuildDir::new(plane.clone()).unwrap();
        assert!(b.path() == plane && !plane.join("complete").exists(), "an older mark goes first");
        std::fs::write(plane.join("L0.rgb"), [0; 9]).unwrap();
        std::fs::create_dir(&other).unwrap();
        drop(b);
        assert!(!plane.exists() && other.exists(), "only the unfinished plane goes");
        std::fs::remove_dir(&other).unwrap();
        drop(BuildDir::new(plane.clone()).unwrap());
        assert!(!file.exists() && d.0.exists(), "and the file's folder with its last plane");
        BuildDir::new(plane.clone()).unwrap().finish(30, 20).unwrap();
        assert_eq!(std::fs::read_to_string(plane.join("complete")).unwrap(), "30 20", "a finished one stays");
    }

    #[test]
    fn lru_budget() {
        let mut l: Lru<&str, u32> = Lru::new(100);
        l.put("full", 1, 100);
        assert_eq!((l.get(&"full"), l.len(), l.used()), (Some(1), 1, 100), "exactly the budget fits");
        l.put("a", 2, 60);
        assert_eq!((l.get(&"full"), l.len(), l.used()), (None, 1, 60));
        l.put("b", 3, 40);
        l.put("c", 4, 70); // a and b have to go
        assert_eq!((l.get(&"a"), l.get(&"b"), l.get(&"c"), l.used()), (None, None, Some(4), 70));
        l.put("c", 5, 10); // replaced by something smaller
        assert_eq!((l.get(&"c"), l.len(), l.used()), (Some(5), 1, 10));
    }

    /// FNV-1a test vectors from its reference page (isthe.com/chongo/tech/comp/fnv).
    #[test]
    fn fnv_vectors() {
        assert_eq!(fnv64("a"), 0xaf63dc4c8601ec8c);
        assert_eq!(fnv64("foobar"), 0x85944171f73967e8);
    }

    /// The disk cache's key follows the file: another size, time or path is another picture.
    #[test]
    fn file_key_follows_the_file() {
        let d = TestDir::new("cache-key");
        let p = d.file("a.tif", b"12345");
        let time = |s: u64| std::fs::File::options().write(true).open(&p).unwrap().set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(s)).unwrap();
        time(1_700_000_000);
        let first = file_key(&p);
        assert_eq!(first, file_key(&p));
        time(1_700_000_002);
        assert_ne!(first, file_key(&p), "changed later");
        d.file("a.tif", b"123456");
        time(1_700_000_000);
        assert_ne!(first, file_key(&p), "another size");
        d.file("a.tif", b"54321");
        time(1_700_000_000);
        assert_eq!(first, file_key(&p));
        let q = d.file("b.tif", b"12345");
        std::fs::File::options().write(true).open(&q).unwrap().set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000)).unwrap();
        assert_ne!(first, file_key(&q));
        assert!(cache_dir("test-made").is_dir() && cache_dir("test-made").ends_with("test-made"));
        let _ = std::fs::remove_dir(cache_dir("test-made"));
    }

    /// Counts what reaches the backend; each answer is a different picture.
    struct Counting(SourceInfo, AtomicU32);
    impl SlideSource for Counting {
        fn info(&self) -> &SourceInfo {
            &self.0
        }
        fn tile(&self, level: u32, x: u32, y: u32, z: u32) -> Result<RgbImage, String> {
            let n = self.1.fetch_add(1, Ordering::SeqCst);
            if level == 9 { Err(format!("call {n}")) } else { Ok(RgbImage::from_pixel(2, 1, image::Rgb([level as u8 * 16 + x as u8, y as u8, z as u8]))) }
        }
        fn associated(&self, name: &str) -> Result<RgbImage, String> {
            Err(format!("asked for {name}"))
        }
        fn region(&self, x: i64, y: i64, w: i64, h: i64, out_w: u32, out_h: u32, z: u32) -> Result<RgbImage, String> {
            Err(format!("region {x} {y} {w} {h} {out_w} {out_h} {z}"))
        }
        fn overview(&self, max_px: u32, z: u32) -> Result<RgbImage, String> {
            Err(format!("overview {max_px} {z}"))
        }
    }

    /// Every tile is read once, and no two places share an entry; everything else goes straight through.
    #[test]
    fn cached_tiles() {
        let inner = Arc::new(Counting(SourceInfo::basic("counting", 7, 8), AtomicU32::new(0)));
        let c = CachedSource::new(inner.clone());
        for _ in 0..2 {
            for (level, x, y, z) in [(1, 2, 3, 4), (2, 1, 3, 4), (1, 3, 2, 4), (1, 2, 4, 3)] {
                assert_eq!(c.tile(level, x, y, z).unwrap().get_pixel(1, 0).0, [(level * 16 + x) as u8, y as u8, z as u8]);
            }
        }
        assert_eq!(inner.1.load(Ordering::SeqCst), 4);
        assert_eq!(c.tiles.lock().unwrap().used(), 4 * (6 + 64), "6 bytes of pixels and the entry itself");
        // a failed read isn't remembered: the next try may work
        assert_eq!(c.tile(9, 0, 0, 0).unwrap_err(), "call 4");
        assert_eq!(c.tile(9, 0, 0, 0).unwrap_err(), "call 5");
        assert_eq!(c.info().format, "counting");
        assert_eq!(c.associated("macro").unwrap_err(), "asked for macro");
        assert_eq!(c.region(1, 2, 3, 4, 5, 6, 7).unwrap_err(), "region 1 2 3 4 5 6 7");
        assert_eq!(c.overview(8, 9).unwrap_err(), "overview 8 9");
        assert_eq!(c.tiles.lock().unwrap().budget, 100_663_296, "96 MB per slide");
    }
}
