#!/usr/bin/env bash
# Deploys Lyr Backup (infra/aws/backups.yml, api/backup/): the nightly copies of every table, user pool, zone and
# uploaded-files bucket, and the per-site restore points the domains API reads. Run the first backup straight away
# with RUN_NOW=1. MIRROR_SOURCES lists the buckets of uploaded files (website buckets come back from git).
set -euo pipefail

STACK="${STACK:-lyrcloud-backups}"
ARTIFACTS_BUCKET="${ARTIFACTS_BUCKET:-$(scripts/lib/artifacts-bucket.sh)}"
ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
MIRROR_SOURCES="${MIRROR_SOURCES:-lyrshop-frontendbucket-2aemblevgtlz,lyrsoft-mail-$ACCOUNT,lyrtrip-job-profiles-$ACCOUNT,lyrpay-storage,lyrcloud-functions-objects-$ACCOUNT,lyrcloud-images-$ACCOUNT}"
# Problems go to the super admin, the same address the account API uses.
ALERT_EMAIL="${ALERT_EMAIL:-$(aws lambda get-function-configuration --function-name lyrcloud-account-api-me --query 'Environment.Variables.SUPER_ADMIN_EMAIL' --output text 2>/dev/null || true)}"
[[ "$ALERT_EMAIL" == "None" ]] && ALERT_EMAIL=""

node --test api/backup/backup.test.mjs

build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT
cp api/backup/index.mjs api/backup/backup.mjs api/backup/accounts.mjs "$build/"
(cd "$build" && zip -q -X code.zip index.mjs backup.mjs accounts.mjs)
key="backups/$(sha256sum "$build/code.zip" | cut -d' ' -f1).zip"
aws s3 cp "$build/code.zip" "s3://$ARTIFACTS_BUCKET/$key" >/dev/null

aws cloudformation deploy \
  --stack-name "$STACK" \
  --template-file infra/aws/backups.yml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides "ArtifactsBucketName=$ARTIFACTS_BUCKET" "LambdaCodeS3Key=$key" "MirrorSources=$MIRROR_SOURCES" "AlertEmail=$ALERT_EMAIL"

if [[ "${RUN_NOW:-}" == "1" ]]; then
  out="$(mktemp)"
  aws lambda invoke --function-name lyrcloud-backups --cli-read-timeout 960 --payload '{"task":"backup"}' --cli-binary-format raw-in-base64-out "$out" >/dev/null
  cat "$out"; echo
fi
echo "Deployed $STACK"
