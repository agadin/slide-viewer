//! The readers' file access, swapped in by build.rs for the readers that need it (bif.rs, ndpi.rs).
//!
//! In the browser (`wasm32-unknown-unknown`) there is one file: the one the student picked. Every read
//! goes to the page's `js_read(ptr, len, offset)` import, which a Web Worker answers synchronously with
//! `FileReaderSync` on `File.slice` (only the bytes asked for are read, so multi-gigabyte slides are
//! fine). On other targets (native, WASI) it is an ordinary `std::fs::File`, so the same code can be
//! tested on a Mac.

use std::io;

#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
mod imp {
    use std::io;
    use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

    unsafe extern "C" {
        /// Copy `len` bytes at `off` into `ptr`; returns the bytes copied, or -1.
        fn js_read(ptr: *mut u8, len: usize, off: f64) -> i32;
    }

    /// Size of the picked file, set by the page (`sv_open`). Each worker has its own instance.
    static SIZE: AtomicU64 = AtomicU64::new(0);

    fn size() -> u64 {
        SIZE.load(Relaxed)
    }

    pub fn set_size(n: u64) {
        SIZE.store(n, Relaxed);
    }

    /// Atomic position only so `File` is Sync like std's (the readers share it behind Arc); a worker
    /// is single-threaded.
    pub struct File {
        pos: AtomicU64,
    }

    pub struct Metadata(u64);
    impl Metadata {
        pub fn len(&self) -> u64 {
            self.0
        }
    }

    impl File {
        /// The path is ignored: the page has exactly one file open.
        pub fn open<P>(_: P) -> io::Result<File> {
            Ok(File { pos: AtomicU64::new(0) })
        }
        pub fn metadata(&self) -> io::Result<Metadata> {
            Ok(Metadata(size()))
        }
        pub fn read_exact_at(&self, buf: &mut [u8], off: u64) -> io::Result<()> {
            if buf.is_empty() {
                return Ok(());
            }
            let n = unsafe { js_read(buf.as_mut_ptr(), buf.len(), off as f64) };
            if n < 0 || n as usize != buf.len() {
                return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "short read from the picked file"));
            }
            Ok(())
        }
        fn read_some(&self, buf: &mut [u8]) -> io::Result<usize> {
            let pos = self.pos.load(Relaxed);
            let n = (buf.len() as u64).min(size().saturating_sub(pos)) as usize;
            self.read_exact_at(&mut buf[..n], pos)?;
            self.pos.store(pos + n as u64, Relaxed);
            Ok(n)
        }
    }

    impl io::Read for File {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            self.read_some(buf)
        }
    }
    impl io::Seek for File {
        fn seek(&mut self, to: io::SeekFrom) -> io::Result<u64> {
            let size = size() as i128;
            let p = match to {
                io::SeekFrom::Start(n) => n as i128,
                io::SeekFrom::End(d) => size + d as i128,
                io::SeekFrom::Current(d) => self.pos.load(Relaxed) as i128 + d as i128,
            };
            if p < 0 {
                return Err(io::Error::new(io::ErrorKind::InvalidInput, "seek before start"));
            }
            self.pos.store(p as u64, Relaxed);
            Ok(p as u64)
        }
    }
}

#[cfg(not(all(target_arch = "wasm32", target_os = "unknown")))]
mod imp {
    pub use std::fs::File;
}

pub use imp::*;

/// `read_exact_at` for whichever `File` this is (the readers `use crate::vfs::FileExt`).
pub trait FileExt {
    fn read_exact_at(&self, buf: &mut [u8], off: u64) -> io::Result<()>;
}

#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
impl FileExt for File {
    fn read_exact_at(&self, buf: &mut [u8], off: u64) -> io::Result<()> {
        File::read_exact_at(self, buf, off)
    }
}

#[cfg(all(unix, not(target_arch = "wasm32")))]
impl FileExt for File {
    fn read_exact_at(&self, buf: &mut [u8], off: u64) -> io::Result<()> {
        std::os::unix::fs::FileExt::read_exact_at(self, buf, off)
    }
}

#[cfg(target_os = "wasi")]
impl FileExt for File {
    fn read_exact_at(&self, buf: &mut [u8], off: u64) -> io::Result<()> {
        use std::io::{Read, Seek, SeekFrom};
        let mut g = self;
        g.seek(SeekFrom::Start(off))?;
        g.read_exact(buf)
    }
}

/// For the readers this spike doesn't route through the picked file (oir, pyramid, vsi): their
/// Windows branch is compiled on wasm too, and fails cleanly.
pub trait NoFileExt {
    fn seek_read(&self, buf: &mut [u8], off: u64) -> io::Result<usize>;
    fn seek_write(&self, buf: &[u8], off: u64) -> io::Result<usize>;
}
impl NoFileExt for std::fs::File {
    fn seek_read(&self, _: &mut [u8], _: u64) -> io::Result<usize> {
        Err(io::Error::other("no file access on this target"))
    }
    fn seek_write(&self, _: &[u8], _: u64) -> io::Result<usize> {
        Err(io::Error::other("no file access on this target"))
    }
}

/// Stands in for `libloading::Library`: no OpenSlide or libCZI in the browser.
pub struct Library;
#[allow(dead_code)]
impl Library {
    /// # Safety
    /// Never loads anything.
    pub unsafe fn new<P>(_: P) -> Result<Library, String> {
        Err("no dynamic libraries in the browser".into())
    }
    /// # Safety
    /// Never returns a symbol.
    pub unsafe fn get<T: Copy>(&self, _: &[u8]) -> Result<Box<T>, String> {
        Err("no dynamic libraries in the browser".into())
    }
}
