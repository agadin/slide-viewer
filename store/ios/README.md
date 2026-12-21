# iPad App Store screenshots

`out/1.png` … `out/5.png` are the App Store screenshots (2752 × 2064, the 13-inch iPad size; App Store
Connect scales them down for smaller iPads). They are drawn by `frame.html?n=1..5` around the screen grabs
in `raw/`, which come from the iPad Pro 13-inch simulator (`xcrun simctl io <device> screenshot`) showing
only the public OpenSlide sample `Aperio__JP2K-33003-1.svs`. Never put course slides here: these are public.

The iPad frame is drawn in CSS (no Apple device artwork). To render again:

    C="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    for n in 1 2 3 4 5; do
      "$C" --headless=new --hide-scrollbars --allow-file-access-from-files --force-device-scale-factor=1 \
        --window-size=2752,2064 --screenshot="$PWD/out/tmp.png" "file://$PWD/frame.html?n=$n"
      ffmpeg -y -i out/tmp.png -vf format=rgb24 out/$n.png   # App Store wants no alpha
    done; rm out/tmp.png

The raw grabs had the status bar's "◀ Slide Viewer" back link and the window resize corner painted over
(`drawbox` in ffmpeg).

## iPhone

`out-phone/1.png` … `out-phone/5.png` are the iPhone screenshots (1206 × 2622, the 6.3-inch size App Store Connect asks for; App Store
Connect scales them down for smaller iPhones), drawn by `frame-phone.html?n=1..5` around the grabs in
`raw-phone/`. Those come from the iPhone 17 Pro simulator with a clean status bar
(`xcrun simctl status_bar <device> override --time 9:41 --batteryState charged --batteryLevel 100`) showing
only the bundled public sample slide (`app/src-tauri/samples`). Render them like the iPad ones, with
`frame-phone.html`, `--window-size=1320,2868` and `out-phone/`, then scale to 1206 × 2622 (`ffmpeg -vf scale=1206:2622:flags=lanczos,format=rgb24`).
