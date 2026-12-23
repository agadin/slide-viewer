//! Generic file helpers behind the file commands in lib.rs. Shared (foundation); builders call
//! these but should not need to change them.

use std::path::{Path, PathBuf};

/// Crash-safe write: write to a temp file next to the target, flush it to disk, then rename over it.
/// With `keep_backup`, the previous version is kept as `<file>.bak` (itself replaced atomically, so a
/// crash mid-backup never leaves a truncated .bak either). At every moment the target is either the
/// old file or the new one, never a partial write, even on power loss.
pub fn write_atomic(path: &str, contents: &[u8], keep_backup: bool) -> Result<(), String> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let target = PathBuf::from(path);
    let parent = target.parent().map(Path::to_path_buf);
    if let Some(parent) = &parent {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| format!("{path}: {e}"))?;
        }
    }
    // unique per write, so two writes to one file never share (and truncate) a temp file
    let sibling = |suffix: &str| {
        let mut s = target.clone().into_os_string();
        s.push(format!(".{}-{}{suffix}", std::process::id(), SEQ.fetch_add(1, Ordering::Relaxed)));
        PathBuf::from(s)
    };
    let write_synced = |p: &Path, data: &[u8]| -> std::io::Result<()> {
        let mut f = std::fs::File::create(p)?;
        f.write_all(data)?;
        f.sync_all() // F_FULLFSYNC on macOS
    };
    let tmp = sibling(".tmp-write");
    if let Err(e) = write_synced(&tmp, contents) {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("{path}: {e}"));
    }
    if keep_backup && target.is_file() {
        let mut bak = target.clone().into_os_string();
        bak.push(".bak");
        let bak_tmp = sibling(".bak-tmp");
        match std::fs::read(&target).and_then(|old| write_synced(&bak_tmp, &old)) {
            Ok(()) => {
                if std::fs::rename(&bak_tmp, PathBuf::from(bak)).is_err() {
                    let _ = std::fs::remove_file(&bak_tmp);
                }
            }
            Err(_) => {
                let _ = std::fs::remove_file(&bak_tmp);
            }
        }
    }
    std::fs::rename(&tmp, &target).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{path}: {e}")
    })?;
    // make the rename itself durable (best effort; not possible on Windows)
    #[cfg(unix)]
    if let Some(parent) = &parent {
        let dir = if parent.as_os_str().is_empty() { Path::new(".") } else { parent.as_path() };
        if let Ok(d) = std::fs::File::open(dir) {
            let _ = d.sync_all();
        }
    }
    Ok(())
}

/// Can we create files in `dir`? (Tries a real temp file: permission bits lie on network shares.)
pub fn dir_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".slide-viewer-probe-{}", std::process::id()));
    match std::fs::write(&probe, b"") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// FNV-1a 64: a stable hash (std's hasher isn't guaranteed stable across Rust versions).
pub fn stable_hash(s: &str) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in s.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

/// `<slide>.ndpa` next to the slide, e.g. VMS104.ndpi → VMS104.ndpi.ndpa
pub fn primary_annotation_path(slide_path: &str) -> String {
    format!("{slide_path}.ndpa")
}

/// Where a slide's annotations go when its folder is read-only:
/// `<fallback_dir>/<hash of the slide's folder>/<slide file name>.ndpa`.
pub fn fallback_annotation_path(fallback_dir: &Path, slide_path: &str) -> String {
    let p = Path::new(slide_path);
    let folder = p.parent().map(|d| d.to_string_lossy().to_string()).unwrap_or_default();
    let name = p.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "slide".into());
    fallback_dir
        .join(format!("{:016x}", stable_hash(&folder)))
        .join(format!("{name}.ndpa"))
        .to_string_lossy()
        .to_string()
}

/// When the file was last changed, ms since the Unix epoch (None: no such file, or unknown).
pub fn modified_ms(path: &Path) -> Option<u64> {
    let t = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(t.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64)
}

/// Keep an annotation file the student chose not to use, under a new name beside `app_copy` (the slide's file
/// in the app's data folder): `VMS104.ndpi.ndpa` → `VMS104.ndpi (set aside 1).ndpa`. The app's own copy is
/// moved there; any other file (the one next to the slide) is copied and left as it is. A copy with the same
/// contents already there is used again. Never writes over a file.
pub fn set_aside(from: &Path, app_copy: &Path) -> std::io::Result<PathBuf> {
    let contents = std::fs::read(from)?;
    let dir = app_copy.parent().unwrap_or(Path::new("."));
    let stem = app_copy.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "slide".into());
    std::fs::create_dir_all(dir)?;
    for n in 1..10_000 {
        let to = dir.join(format!("{stem} (set aside {n}).ndpa"));
        if to.exists() {
            if std::fs::read(&to)? != contents {
                continue;
            }
        } else {
            write_atomic(&to.to_string_lossy(), &contents, false).map_err(std::io::Error::other)?;
        }
        if from == app_copy {
            std::fs::remove_file(from)?;
        }
        return Ok(to);
    }
    Err(std::io::Error::other("too many copies set aside"))
}

/// iPad: where a picked slide's annotations go. The picker hands over a copy in the app's temporary folder,
/// and the app's folders move whenever the app is updated, so the folder can't be part of the key (as it is
/// in fallback_annotation_path): `<fallback_dir>/picked/<slide file name>.ndpa`. Two picked slides with the
/// same file name share it, which the course's unique VMS names make unlikely.
///
/// If there is none yet, the newest `<fallback_dir>/<any>/<name>.ndpa` (from builds that keyed by folder) is
/// copied in first, so annotations made before this change come back. The old files are left alone.
pub fn picked_annotation_path(fallback_dir: &Path, slide_path: &str) -> String {
    let name = Path::new(slide_path).file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "slide".into());
    let file = format!("{name}.ndpa");
    let target = fallback_dir.join("picked").join(&file);
    if !target.exists() {
        let newest = std::fs::read_dir(fallback_dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_name() != "picked")
            .map(|e| e.path().join(&file))
            .filter_map(|p| std::fs::metadata(&p).and_then(|m| m.modified()).ok().map(|t| (t, p)))
            .max_by_key(|(t, _)| *t);
        if let Some((_, old)) = newest {
            if std::fs::create_dir_all(fallback_dir.join("picked")).is_ok() {
                let _ = std::fs::copy(&old, &target);
            }
        }
    }
    target.to_string_lossy().to_string()
}

/// iPad: the Files picker hands over a copy in a temporary "<bundle id>-Inbox" folder, which iOS may empty
/// and which moves when the app is updated. Move that copy into `keep_dir` (the app's Documents folder,
/// shown in Files ▸ On My iPad ▸ Slide Viewer) so the slide can be opened again from Recently Opened.
/// A file of the same name and size already there is that slide again: the new copy is dropped. Any other
/// path (not from an Inbox folder) is returned unchanged, so this does nothing on the desktop.
/// Copy a bundled sample to `to` unless a file of the same size is already there (a copy the user
/// deleted comes back; one left from an earlier run is reused, with its annotations).
pub fn copy_sample(from: &Path, to: &Path) -> std::io::Result<PathBuf> {
    use std::fs;
    let size = fs::metadata(from)?.len();
    if fs::metadata(to).map(|m| m.len() == size).unwrap_or(false) {
        return Ok(to.to_path_buf());
    }
    if let Some(dir) = to.parent() {
        fs::create_dir_all(dir)?;
    }
    let part = to.with_extension("part");
    fs::copy(from, &part)?;
    fs::rename(&part, to)?;
    Ok(to.to_path_buf())
}

pub fn keep_picked(path: &Path, keep_dir: &Path) -> std::io::Result<PathBuf> {
    let from_inbox = path.parent().and_then(|d| d.file_name()).map(|n| n.to_string_lossy().ends_with("-Inbox")).unwrap_or(false);
    if !from_inbox || path.starts_with(keep_dir) {
        return Ok(path.to_path_buf());
    }
    let name = path.file_name().map(PathBuf::from).unwrap_or_else(|| PathBuf::from("slide"));
    std::fs::create_dir_all(keep_dir)?;
    let size = std::fs::metadata(path)?.len();
    let stem = name.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let ext = name.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
    for n in 1..1000 {
        let dest = if n == 1 { keep_dir.join(&name) } else { keep_dir.join(format!("{stem} {n}{ext}")) };
        match std::fs::metadata(&dest) {
            Ok(m) if m.len() == size => {
                let _ = std::fs::remove_file(path);
                return Ok(dest);
            }
            Ok(_) => continue,
            Err(_) => {
                if std::fs::rename(path, &dest).is_err() {
                    std::fs::copy(path, &dest)?;
                    let _ = std::fs::remove_file(path);
                }
                return Ok(dest);
            }
        }
    }
    Ok(path.to_path_buf())
}

/// Decode a percent-encoded header value (the frontend sends paths with encodeURIComponent).
pub fn percent_decode(s: &str) -> Result<String, String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3).ok_or("bad percent-encoding")?;
            out.push(u8::from_str_radix(hex, 16).map_err(|_| "bad percent-encoding")?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| "path is not UTF-8".to_string())
}

#[cfg(test)]
mod tests {

    #[test]
    fn picked_annotations_survive_the_app_moving() {
        let dir = std::env::temp_dir().join(format!("sv-picked-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let ann = dir.join("annotations");
        // two earlier builds, each keyed by the (moving) temporary folder
        std::fs::create_dir_all(ann.join("aaaa")).unwrap();
        std::fs::create_dir_all(ann.join("bbbb")).unwrap();
        std::fs::write(ann.join("aaaa/VMS104.ndpi.ndpa"), "old").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(ann.join("bbbb/VMS104.ndpi.ndpa"), "newer").unwrap();
        std::fs::write(ann.join("bbbb/VMS105.ndpi.ndpa.bak"), "backup only").unwrap();

        let p = picked_annotation_path(&ann, "/private/var/mobile/Containers/Data/Application/X/tmp/Inbox/VMS104.ndpi");
        assert_eq!(p, ann.join("picked").join("VMS104.ndpi.ndpa").to_string_lossy());
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "newer", "the newest earlier file is brought over");
        assert!(ann.join("aaaa/VMS104.ndpi.ndpa").exists(), "old files are left alone");

        // the app moved again: same file name, same place
        std::fs::write(&p, "edited").unwrap();
        let q = picked_annotation_path(&ann, "/private/var/mobile/Containers/Data/Application/Y/tmp/Inbox/VMS104.ndpi");
        assert_eq!(q, p);
        assert_eq!(std::fs::read_to_string(&q).unwrap(), "edited", "an existing picked file is never replaced");

        // nothing earlier: just the path, no file
        let r = picked_annotation_path(&ann, "/x/VMS105.ndpi");
        assert!(!Path::new(&r).exists(), "a .bak alone isn't brought over");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_sample_slide_is_copied_once() {
        let dir = std::env::temp_dir().join(format!("sv-sample-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("CMU-1-Small-Region.svs");
        std::fs::write(&src, "sample").unwrap();
        let to = dir.join("Documents/Sample - CMU-1-Small-Region.svs");
        assert_eq!(copy_sample(&src, &to).unwrap(), to);
        assert_eq!(std::fs::read(&to).unwrap(), b"sample");
        // already there: left alone (its annotations sit beside it). Other contents of the same length show
        // a second copy; the file times can't, because macOS keeps them when it copies.
        std::fs::write(&to, "SAMPLE").unwrap();
        assert_eq!(copy_sample(&src, &to).unwrap(), to);
        assert_eq!(std::fs::read(&to).unwrap(), b"SAMPLE", "an existing copy isn't copied over");
        // another size (an incomplete or older copy): replaced
        std::fs::write(&to, "sam").unwrap();
        copy_sample(&src, &to).unwrap();
        assert_eq!(std::fs::read(&to).unwrap(), b"sample");
        // deleted by the user: copied again
        std::fs::remove_file(&to).unwrap();
        copy_sample(&src, &to).unwrap();
        assert!(to.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn picked_slides_move_into_the_app_folder() {
        let dir = std::env::temp_dir().join(format!("sv-keep-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let inbox = dir.join("tmp/edu.x.slideviewer-Inbox");
        let docs = dir.join("Documents");
        std::fs::create_dir_all(&inbox).unwrap();
        std::fs::write(inbox.join("VMS104.ndpi"), "slide").unwrap();
        let kept = keep_picked(&inbox.join("VMS104.ndpi"), &docs).unwrap();
        assert_eq!(kept, docs.join("VMS104.ndpi"));
        assert!(!inbox.join("VMS104.ndpi").exists(), "moved, not copied");

        // picked again (same file): the kept copy is reused and the new one dropped
        std::fs::write(inbox.join("VMS104.ndpi"), "slide").unwrap();
        assert_eq!(keep_picked(&inbox.join("VMS104.ndpi"), &docs).unwrap(), docs.join("VMS104.ndpi"));
        assert!(!inbox.join("VMS104.ndpi").exists());

        // another file with the same name: kept beside it
        std::fs::write(inbox.join("VMS104.ndpi"), "other slide").unwrap();
        assert_eq!(keep_picked(&inbox.join("VMS104.ndpi"), &docs).unwrap(), docs.join("VMS104 2.ndpi"));

        // anything not from an Inbox folder is left where it is (the desktop)
        let plain = dir.join("slides/VMS105.ndpi");
        std::fs::create_dir_all(plain.parent().unwrap()).unwrap();
        std::fs::write(&plain, "x").unwrap();
        assert_eq!(keep_picked(&plain, &docs).unwrap(), plain);
        assert!(plain.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    use super::*;

    #[test]
    fn decode_paths() {
        assert_eq!(percent_decode("%2FUsers%2Fa%20b%2F%C3%A9.png").unwrap(), "/Users/a b/é.png");
        assert!(percent_decode("%2").is_err());
    }

    #[test]
    fn annotation_paths() {
        assert_eq!(primary_annotation_path("/a/VMS104.ndpi"), "/a/VMS104.ndpi.ndpa");
        let f = fallback_annotation_path(Path::new("/data/annotations"), "/ro/VMS104.ndpi");
        // <fallback dir>/<hash of the slide's folder>/<slide>.ndpa, checked by components so the test holds
        // with Windows' "\" separators as well as "/"
        let p = Path::new(&f);
        assert_eq!(p.file_name().and_then(|n| n.to_str()), Some("VMS104.ndpi.ndpa"), "{f}");
        assert_eq!(p.parent().and_then(|d| d.parent()), Some(Path::new("/data/annotations")), "{f}");
        assert_eq!(p.parent().and_then(|d| d.file_name()).map(|n| n.len()), Some(16), "hash folder: {f}");
        assert_eq!(f, fallback_annotation_path(Path::new("/data/annotations"), "/ro/VMS104.ndpi"));
        assert_ne!(f, fallback_annotation_path(Path::new("/data/annotations"), "/other/VMS104.ndpi"));
    }

    #[test]
    fn atomic_write_failure_leaves_the_file_alone() {
        let dir = std::env::temp_dir().join(format!("sv-files-fail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("a.ndpa");
        let ps = p.to_string_lossy().to_string();
        write_atomic(&ps, b"original", true).unwrap();
        // a crash mid-write leaves a stray temp file: later writes must not care
        std::fs::write(dir.join("a.ndpa.tmp-write"), b"half").unwrap();
        // the target path is a directory: the rename fails, nothing is lost, no temp files remain
        let blocked = dir.join("b.ndpa");
        std::fs::create_dir_all(blocked.join("x")).unwrap();
        assert!(write_atomic(&blocked.to_string_lossy(), b"new", true).is_err());
        assert!(blocked.join("x").is_dir());
        write_atomic(&ps, b"second", true).unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"second");
        assert_eq!(std::fs::read(dir.join("a.ndpa.bak")).unwrap(), b"original");
        let names: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        assert!(!names.iter().any(|n| n.contains("-tmp") || (n.contains(".tmp-write") && n != "a.ndpa.tmp-write")), "{names:?}");
        #[cfg(unix)]
        {
            // a read-only folder: the write fails and the old file is untouched
            use std::os::unix::fs::PermissionsExt;
            let ro = dir.join("ro");
            std::fs::create_dir_all(&ro).unwrap();
            let rp = ro.join("c.ndpa");
            std::fs::write(&rp, b"keep").unwrap();
            std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o555)).unwrap();
            // root can write anyway: found out without dir_writable, which is being tested here
            let probe = ro.join("probe");
            let root = std::fs::write(&probe, b"").is_ok();
            let _ = std::fs::remove_file(&probe);
            let writable = dir_writable(&ro);
            let r = write_atomic(&rp.to_string_lossy(), b"lost?", true);
            std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(writable, root, "dir_writable of a read-only folder");
            if !root {
                assert!(r.is_err());
                assert_eq!(std::fs::read(&rp).unwrap(), b"keep");
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn files_not_chosen_are_set_aside() {
        let dir = std::env::temp_dir().join(format!("sv-aside-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (slide, app) = (dir.join("slides").join("A.ndpi.ndpa"), dir.join("app").join("A.ndpi.ndpa"));
        std::fs::create_dir_all(slide.parent().unwrap()).unwrap();
        std::fs::write(&slide, "slide").unwrap();
        // the slide's file is copied (the app folder is made when needed)
        let first = set_aside(&slide, &app).unwrap();
        assert_eq!(first, dir.join("app").join("A.ndpi (set aside 1).ndpa"));
        assert_eq!((std::fs::read(&first).unwrap(), std::fs::read(&slide).unwrap()), (b"slide".to_vec(), b"slide".to_vec()));
        assert_eq!(set_aside(&slide, &app).unwrap(), first, "the same contents aren't kept twice");
        // the app's copy is moved, under a name of its own
        std::fs::write(&app, "app").unwrap();
        let second = set_aside(&app, &app).unwrap();
        assert_eq!(second, dir.join("app").join("A.ndpi (set aside 2).ndpa"));
        assert_eq!((std::fs::read(&second).unwrap(), std::fs::read(&first).unwrap()), (b"app".to_vec(), b"slide".to_vec()));
        assert!(!app.exists());
        assert!(set_aside(&app, &app).is_err(), "nothing there to keep");
        assert!(modified_ms(&slide).unwrap() > 1_600_000_000_000);
        assert_eq!(modified_ms(&app), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_keeps_backup() {
        let dir = std::env::temp_dir().join(format!("sv-files-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let p = dir.join("a.ndpa");
        let ps = p.to_string_lossy().to_string();
        write_atomic(&ps, b"one", true).unwrap();
        write_atomic(&ps, b"two", true).unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"two");
        assert_eq!(std::fs::read(dir.join("a.ndpa.bak")).unwrap(), b"one");
        assert!(dir_writable(&dir));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "dir_writable leaves nothing behind");
        assert!(!dir_writable(&dir.join("missing")), "a folder that isn't there");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_without_backup() {
        let dir = std::env::temp_dir().join(format!("sv-files-nobak-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let p = dir.join("a.ndpa");
        let bak = dir.join("a.ndpa.bak");
        let ps = p.to_string_lossy().to_string();
        write_atomic(&ps, b"one", false).unwrap();
        write_atomic(&ps, b"two", false).unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"two");
        assert!(!bak.exists(), "no .bak unless one is asked for");
        // one made earlier isn't touched
        std::fs::write(&bak, b"earlier").unwrap();
        write_atomic(&ps, b"three", false).unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"three");
        assert_eq!(std::fs::read(&bak).unwrap(), b"earlier");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "no temp files left");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
