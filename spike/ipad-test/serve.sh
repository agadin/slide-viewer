#!/usr/bin/env bash
# Serve dist/ to devices on this Wi-Fi network (the iPad must be on the same network). Ctrl-C stops it.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PORT="${PORT:-8642}"
IP="$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo localhost)"
echo "On the iPad, open: http://$IP:$PORT/"
exec python3 -m http.server "$PORT" --bind 0.0.0.0 --directory "$HERE/dist"
