#!/usr/bin/env bash
# Store files on TapeRelay with the tools you already have: AWS CLI, rclone and restic, through a Spool gateway.
# Every step checks its own result. Usage:
#   export SPOOL_ENDPOINT=https://spoolhq.xyz   # or http://localhost:9000 for `spool dev`
#   export SPOOL_ACCESS_KEY=... SPOOL_SECRET_KEY=... SPOOL_BUCKET=...
#   ./quickstart.sh
set -euo pipefail
: "${SPOOL_ENDPOINT:?set SPOOL_ENDPOINT}" "${SPOOL_ACCESS_KEY:?}" "${SPOOL_SECRET_KEY:?}" "${SPOOL_BUCKET:?}"

# The AWS tools read these. when_required: newer SDKs add a checksum trailer some proxies refuse; Spool accepts both.
export AWS_ACCESS_KEY_ID=$SPOOL_ACCESS_KEY AWS_SECRET_ACCESS_KEY=$SPOOL_SECRET_KEY AWS_DEFAULT_REGION=us-east-1
export AWS_ENDPOINT_URL=$SPOOL_ENDPOINT AWS_REQUEST_CHECKSUM_CALCULATION=when_required
unset AWS_SESSION_TOKEN AWS_PROFILE

work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir -p "$work/photos"
for i in 1 2 3; do head -c $((300000 * i)) /dev/urandom > "$work/photos/photo-$i.jpg"; done
head -c 5000000 /dev/urandom > "$work/video.mp4"
ok() { printf '  \033[32mok\033[0m  %s\n' "$1"; }
prefix="quickstart-$(date +%s)"

if command -v aws >/dev/null; then
  echo "AWS CLI"
  aws s3 cp "$work/video.mp4" "s3://$SPOOL_BUCKET/$prefix/video.mp4" --only-show-errors
  aws s3 cp "s3://$SPOOL_BUCKET/$prefix/video.mp4" "$work/video.back" --only-show-errors
  cmp -s "$work/video.mp4" "$work/video.back" && ok "5 MB file up and back, byte for byte"
  aws s3 sync "$work/photos" "s3://$SPOOL_BUCKET/$prefix/photos" --only-show-errors
  [ "$(aws s3 ls "s3://$SPOOL_BUCKET/$prefix/photos/" | wc -l)" -eq 3 ] && ok "folder synced (3 files)"
  [ -z "$(aws s3 sync "$work/photos" "s3://$SPOOL_BUCKET/$prefix/photos" --dryrun)" ] && ok "second sync uploads nothing"
  url=$(aws s3 presign "s3://$SPOOL_BUCKET/$prefix/photos/photo-1.jpg" --expires-in 600)
  curl -sf "$url" -o "$work/presigned" && cmp -s "$work/presigned" "$work/photos/photo-1.jpg" && ok "presigned link works without keys"
else echo "AWS CLI not installed, skipped"; fi

if command -v rclone >/dev/null; then
  echo "rclone"
  export RCLONE_CONFIG_SPOOL_TYPE=s3 RCLONE_CONFIG_SPOOL_PROVIDER=Other RCLONE_CONFIG_SPOOL_ENDPOINT=$SPOOL_ENDPOINT
  export RCLONE_CONFIG_SPOOL_ACCESS_KEY_ID=$SPOOL_ACCESS_KEY RCLONE_CONFIG_SPOOL_SECRET_ACCESS_KEY=$SPOOL_SECRET_KEY
  export RCLONE_CONFIG_SPOOL_FORCE_PATH_STYLE=true
  rclone copy "$work/photos" "spool:$SPOOL_BUCKET/$prefix/rclone" -q
  rclone check "$work/photos" "spool:$SPOOL_BUCKET/$prefix/rclone" -q && ok "rclone copy + check: every file matches"
else echo "rclone not installed, skipped"; fi

if command -v restic >/dev/null; then
  echo "restic"
  export RESTIC_REPOSITORY="s3:$SPOOL_ENDPOINT/$SPOOL_BUCKET/$prefix/restic" RESTIC_PASSWORD="quickstart-$(date +%s)"
  restic init -q >/dev/null && restic backup -q "$work/photos" >/dev/null
  restic restore -q latest --target "$work/restored" >/dev/null
  diff -r "$work/photos" "$work/restored$work/photos" >/dev/null && ok "restic backup and restore match"
else echo "restic not installed, skipped"; fi

echo "Done. Everything above is stored on TapeRelay under s3://$SPOOL_BUCKET/$prefix/"
