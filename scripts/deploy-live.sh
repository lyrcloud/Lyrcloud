#!/usr/bin/env bash
# Deploys dist/ to the live lyrcloud.com setup (DNS on Cloudflare). Two setups:
# - An account with the lyrcloud-live-site stack (scripts/deploy-live-site.sh, any new account): uploads to its
#   bucket and invalidates its distribution. The stack owns the CloudFront function and error pages.
# - The original account: the hand-made CloudFront distributions in front of the `lyrcloud.com` S3 bucket.
#   This script publishes the CloudFront function and patches the distributions itself.
# Do not run deploy-aws.sh against production.
set -euo pipefail

LIVE_SITE_STACK="${LIVE_SITE_STACK:-lyrcloud-live-site}"
live_site() { aws cloudformation describe-stacks --stack-name "$LIVE_SITE_STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text 2>/dev/null || true; }
STACK_BUCKET="$(live_site SiteBucketName)"
if [[ -n "$STACK_BUCKET" && "$STACK_BUCKET" != None ]]; then
  MANAGED=1
  BUCKET="${BUCKET:-$STACK_BUCKET}"
  DISTRIBUTIONS="${DISTRIBUTIONS:-$(live_site DistributionId)}"
else
  MANAGED=0
  BUCKET="${BUCKET:-lyrcloud.com}"
  DISTRIBUTIONS="${DISTRIBUTIONS:-E1SVV9NS4W24SZ E2LNC26IKJXUOS}" # www, apex
fi
FUNCTION_NAME="${FUNCTION_NAME:-lyrcloud-url-rewrite}"

npm run check

# 1. Publish the viewer-request function (apex -> www redirect, clean URLs) from infra/cloudfront/.
#    (With the live-site stack, scripts/deploy-live-site.sh does this.)
if [[ "$MANAGED" == 0 ]]; then
FUNCTION_CODE="infra/cloudfront/url-rewrite.js"
STAGE_ETAG="$(aws cloudfront describe-function --name "$FUNCTION_NAME" --stage DEVELOPMENT --query ETag --output text)"
STAGE_ETAG="$(aws cloudfront update-function --name "$FUNCTION_NAME" --if-match "$STAGE_ETAG" \
  --function-config "Comment=Apex to www redirect and clean URLs,Runtime=cloudfront-js-2.0" \
  --function-code "fileb://$FUNCTION_CODE" --query ETag --output text)"
aws cloudfront publish-function --name "$FUNCTION_NAME" --if-match "$STAGE_ETAG" >/dev/null
echo "Published $FUNCTION_NAME"
FUNCTION_ARN="$(aws cloudfront describe-function --name "$FUNCTION_NAME" --stage LIVE --query FunctionSummary.FunctionMetadata.FunctionARN --output text)"
fi

# 2. Upload the site. Assets live under content-hashed /assets/<hash>/ paths, so they can be cached
#    forever; HTML always revalidates. No --delete: the bucket is versioned, and stray files are harmless.
aws s3 sync dist/assets/ "s3://$BUCKET/assets/" --cache-control "public,max-age=31536000,immutable"
aws s3 sync dist/ "s3://$BUCKET/" --exclude "*.html" --exclude "assets/*" --cache-control "public,max-age=3600"
aws s3 sync dist/ "s3://$BUCKET/" --exclude "*" --include "*.html" \
  --cache-control "public,max-age=0,must-revalidate" --content-type "text/html; charset=utf-8"
# iOS only installs configuration profiles served with their own MIME type.
for profile in dist/*.mobileconfig; do
  [[ -e "$profile" ]] || continue
  aws s3 cp "$profile" "s3://$BUCKET/$(basename "$profile")" --only-show-errors \
    --content-type "application/x-apple-aspen-config" --cache-control "public,max-age=300"
done
# Browsers and Windows offer to install a root certificate only when it's served as one.
if [[ -e dist/lyr-root.crt ]]; then
  aws s3 cp dist/lyr-root.crt "s3://$BUCKET/lyr-root.crt" --only-show-errors \
    --content-type "application/x-x509-ca-cert" --cache-control "public,max-age=300"
fi

# 3. Attach the function and 404 page to each distribution, then invalidate.
for id in $DISTRIBUTIONS; do
  if [[ "$MANAGED" == 1 ]]; then
    aws cloudfront create-invalidation --distribution-id "$id" --paths "/*" >/dev/null
    echo "Invalidated $id"
    continue
  fi
  config="$(mktemp)"
  etag="$(aws cloudfront get-distribution-config --id "$id" --query ETag --output text)"
  aws cloudfront get-distribution-config --id "$id" --query DistributionConfig --output json |
    FUNCTION_ARN="$FUNCTION_ARN" python3 -c '
import json, os, sys
config = json.load(sys.stdin)
config["DefaultCacheBehavior"]["FunctionAssociations"] = {
    "Quantity": 1,
    "Items": [{"FunctionARN": os.environ["FUNCTION_ARN"], "EventType": "viewer-request"}],
}
config["CustomErrorResponses"] = {
    "Quantity": 2,
    "Items": [
        {"ErrorCode": code, "ResponseCode": "404", "ResponsePagePath": "/404.html", "ErrorCachingMinTTL": 60}
        for code in (403, 404)
    ],
}
json.dump(config, sys.stdout)
' >"$config"
  aws cloudfront update-distribution --id "$id" --if-match "$etag" --distribution-config "file://$config" >/dev/null
  rm -f "$config"
  aws cloudfront create-invalidation --distribution-id "$id" --paths "/*" >/dev/null
  echo "Updated and invalidated $id"
done

echo "Done. CloudFront takes a few minutes to roll out; check https://www.lyrcloud.com/pricing"
