//! Mean and 99th-percentile per-channel difference between two images of the same size, e.g. the
//! same region from two backends (`BACKEND=… inspect`):
//!   cargo run --release --example diff -- <a.png> <b.png>
fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    if a.len() != 2 {
        eprintln!("usage: diff <a.png> <b.png>");
        std::process::exit(2);
    }
    let (x, y) = (image::open(&a[0]).unwrap().to_rgb8(), image::open(&a[1]).unwrap().to_rgb8());
    assert_eq!(x.dimensions(), y.dimensions(), "sizes differ");
    let mut d: Vec<u8> = x.as_raw().iter().zip(y.as_raw()).map(|(p, q)| p.abs_diff(*q)).collect();
    let mean = d.iter().map(|v| *v as f64).sum::<f64>() / d.len() as f64;
    d.sort_unstable();
    println!("mean {mean:.2}  p99 {}  max {}", d[d.len() * 99 / 100], d[d.len() - 1]);
}
