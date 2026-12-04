#!/usr/bin/env bash
# Upload converted tiles (web-tiles/, from the webexport example) to the web demo's private R2 bucket.
#
#   web/upload-tiles.sh [tiles dir]          default: <repo>/web-tiles
#
# Keys come from web/.env.r2 (gitignored; see web/.env.r2.example): an R2 API token with Object Read & Write
# on the bucket only. rclone reads them from the environment, so they never go into a config file or the
# command line. Safe to rerun: only new or changed files are sent. Never deletes anything in the bucket.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/.." && pwd)"
src="${1:-$repo/web-tiles}"
env_file="$here/.env.r2"

command -v rclone >/dev/null || { echo "needs rclone (brew install rclone)" >&2; exit 1; }
[ -f "$env_file" ] || { echo "missing $env_file: copy web/.env.r2.example and fill it in" >&2; exit 1; }
[ -f "$src/catalog.json" ] || { echo "$src has no catalog.json: run the webexport example first" >&2; exit 1; }
set -a; . "$env_file"; set +a
for v in R2_ACCOUNT_ID R2_ACCESS_KEY_ID R2_SECRET_ACCESS_KEY R2_BUCKET; do
  [ -n "${!v:-}" ] || { echo "$v is empty in $env_file" >&2; exit 1; }
done

# an rclone remote defined only in this process's environment
export RCLONE_CONFIG_R2DEMO_TYPE=s3
export RCLONE_CONFIG_R2DEMO_PROVIDER=Cloudflare
export RCLONE_CONFIG_R2DEMO_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID"
export RCLONE_CONFIG_R2DEMO_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY"
export RCLONE_CONFIG_R2DEMO_ENDPOINT="https://$R2_ACCOUNT_ID.r2.cloudflarestorage.com"
export RCLONE_CONFIG_R2DEMO_NO_CHECK_BUCKET=true   # a bucket-scoped token can't list buckets

files=$(find "$src" -type f | wc -l | tr -d ' ')
echo "Uploading $files files ($(du -sh "$src" | cut -f1)) from $src to r2:$R2_BUCKET"
# tiles first, catalog.json last, so the site never lists a slide whose tiles aren't there yet
rclone copy "$src" "r2demo:$R2_BUCKET" --exclude /catalog.json \
  --transfers 64 --checkers 64 --size-only --fast-list --stats 30s --stats-one-line
rclone copy "$src/catalog.json" "r2demo:$R2_BUCKET" --stats-one-line
echo "Checking..."
rclone check "$src" "r2demo:$R2_BUCKET" --one-way --size-only --fast-list --checkers 64 2>&1 | tail -3
echo "Done."
