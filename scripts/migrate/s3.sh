#!/usr/bin/env bash
# Copies S3 buckets to the new account through a local folder, so neither account needs a cross-account
# bucket policy. Rerunning only moves what changed: sync everything days before the window, then rerun
# during it for the last changes.
#
#   FROM_PROFILE=old TO_PROFILE=new scripts/migrate/s3.sh old-bucket=new-bucket[/prefix] ...
#
# MIRROR (default ~/lyr-migration-s3) needs room for everything copied (about 8 GB today).
# Example:
#   scripts/migrate/s3.sh lyrshop-frontendbucket-2aemblevgtlz/uploads=<new lyrshop bucket>/uploads \
#     lyrsoft-mail-479664683751=lyrsoft-mail-<new id> lyrtrip-job-profiles-479664683751=lyrtrip-job-profiles-<new id>
# Websites and build output (lyrcloud.com, lyrsoft.com-app, deploy buckets) redeploy from git instead.
set -euo pipefail
: "${FROM_PROFILE:?set FROM_PROFILE}" "${TO_PROFILE:?set TO_PROFILE}"
[[ $# -gt 0 ]] || { sed -n 2,14p "$0"; exit 2; }
from_id="$(aws sts get-caller-identity --profile "$FROM_PROFILE" --query Account --output text)"
to_id="$(aws sts get-caller-identity --profile "$TO_PROFILE" --query Account --output text)"
[[ "$from_id" != "$to_id" ]] || { echo "FROM_PROFILE and TO_PROFILE are the same account ($from_id)." >&2; exit 2; }
MIRROR="${MIRROR:-$HOME/lyr-migration-s3}"

for pair in "$@"; do
  src="${pair%%=*}"; dst="${pair#*=}"
  [[ "$src" != "$pair" && -n "$dst" ]] || { echo "Give old=new, not $pair" >&2; exit 2; }
  local_dir="$MIRROR/${src//\//__}"
  mkdir -p "$local_dir"
  echo "== $src -> $dst"
  aws s3 sync "s3://$src" "$local_dir" --profile "$FROM_PROFILE" --only-show-errors
  aws s3 sync "$local_dir" "s3://$dst" --profile "$TO_PROFILE" --only-show-errors
  a="$(aws s3 ls "s3://$src" --recursive --summarize --profile "$FROM_PROFILE" | awk '/Total Objects/{print $3}')"
  b="$(aws s3 ls "s3://$dst" --recursive --summarize --profile "$TO_PROFILE" | awk '/Total Objects/{print $3}')"
  echo "   objects: $a old, $b new"
done
echo "Content types and cache headers are guessed again on upload; set them if a site depends on them."
