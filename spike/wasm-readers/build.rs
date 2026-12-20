//! Copies the desktop readers (app/src-tauri/src/source + slide.rs) into gen/ with the small changes the
//! browser needs, so app/ itself never changes for the spike. Every change must find its text: when the
//! app's code moves on, the build fails here instead of quietly building something else.

use std::fs;
use std::path::{Path, PathBuf};

fn patch(s: &mut String, file: &str, from: &str, to: &str) {
    let n = s.matches(from).count();
    assert!(n > 0, "build.rs: {file}: expected text not found: {from:?}");
    *s = s.replace(from, to);
}

fn main() {
    let here = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let app = here.join("../../app/src-tauri/src");
    let gen_dir = here.join("gen");
    let _ = fs::remove_dir_all(&gen_dir);
    fs::create_dir_all(gen_dir.join("source")).unwrap();
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed={}", app.join("source").display());
    println!("cargo:rerun-if-changed={}", app.join("slide.rs").display());

    let mut files: Vec<(PathBuf, PathBuf)> = vec![(app.join("slide.rs"), gen_dir.join("slide.rs"))];
    for e in fs::read_dir(app.join("source")).unwrap() {
        let p = e.unwrap().path();
        if p.extension().is_some_and(|x| x == "rs") {
            files.push((p.clone(), gen_dir.join("source").join(p.file_name().unwrap())));
        }
    }

    for (src, dst) in files {
        let name = src.file_name().unwrap().to_string_lossy().into_owned();
        let mut s = fs::read_to_string(&src).unwrap();
        match name.as_str() {
            // the two readers the iPad test uses read the picked file through vfs
            "bif.rs" | "ndpi.rs" => {
                patch(&mut s, &name, "use std::fs::File;", "use crate::vfs::File;");
                patch(&mut s, &name, "#[cfg(unix)]", "#[cfg(all())]");
                patch(&mut s, &name, "use std::os::unix::fs::FileExt;", "use crate::vfs::FileExt;");
                patch(&mut s, &name, "#[cfg(windows)]", "#[cfg(any())]");
            }
            // the rest still build, and fail cleanly in the browser
            "oir.rs" | "pyramid.rs" | "vsi.rs" => {
                patch(&mut s, &name, "#[cfg(windows)]", "#[cfg(not(unix))]");
                patch(&mut s, &name, "use std::os::windows::fs::FileExt;", "use crate::vfs::NoFileExt as FileExt;");
            }
            "slide.rs" | "czi.rs" => patch(&mut s, &name, "use libloading::Library;", "use crate::vfs::Library;"),
            _ => {}
        }
        if name == "ndpi.rs" {
            // NdpiZStack as a whole-slide NDPI reader: single-plane files too, size from the file
            // (expect_w == 0), and a size() accessor
            patch(&mut s, &name, "if planes.len() < 2 {", "if planes.is_empty() || (planes.len() < 2 && expect_w != 0) {");
            patch(
                &mut s,
                &name,
                "if l0.width as i64 != expect_w || l0.height as i64 != expect_h {",
                "if expect_w != 0 && (l0.width as i64 != expect_w || l0.height as i64 != expect_h) {",
            );
            patch(
                &mut s,
                &name,
                "            width: expect_w as u32,\n            height: expect_h as u32,",
                "            width: planes[0].levels[0].width,\n            height: planes[0].levels[0].height,",
            );
            patch(
                &mut s,
                &name,
                "    /// Focal offsets in nm, ascending",
                "    pub fn size(&self) -> (u32, u32) {\n        (self.width, self.height)\n    }\n\n    /// Focal offsets in nm, ascending",
            );
        }
        write(&dst, &s);
    }
}

fn write(p: &Path, s: &str) {
    fs::write(p, s).unwrap();
}
