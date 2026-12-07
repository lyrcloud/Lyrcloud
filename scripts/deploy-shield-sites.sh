#!/usr/bin/env bash
# Puts Lyr Shield in front of the other Lyr sites (lyrcloud.com and Lyrcloud Sites get it from their own deploys):
#   1. publishes the sites' CloudFront Functions from infra/cloudfront/products/ (their routing, Shield first),
#      with the Lyrcloud CDN's KeyValueStore attached for the bad-IP lists, each tested on CloudFront's runtime;
#   2. attaches lyr-shield (Shield alone) to the paths that had no function: mrshihab.com, and the API paths of
#      lyrsoft.com (/public/*), lyrpay.com (/api/*) and www.lyrtrip.com (/api/search).
# Re-run after changing infra/cloudfront/shield.js. The products' own templates still hold their old function
# code: CloudFormation only rewrites a function when its template changes, so edit the routing here instead.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib/edge-function.sh

node --test api/shield/products.test.mjs >/dev/null

# name|file|comment|host the test requests use
FUNCTIONS=(
  "lyrsoft-site-www-redirect|lyrsoft-site-www-redirect.js|Lyr Shield; www to the bare domain; folder index pages|lyrsoft.com"
  "lyrpay-spa-rewrite|lyrpay-spa-rewrite.js|Lyr Shield; www to the bare domain; index.html for app routes|lyrpay.com"
  "lyrtrip-url-rewrite|lyrtrip-url-rewrite.js|Lyr Shield; static export paths to their .html files|www.lyrtrip.com"
  "lyr-shield|lyr-shield.js|Lyr Shield alone (attack signatures and bad-IP lists)|mrshihab.com"
)

if ! aws cloudfront describe-function --name lyr-shield >/dev/null 2>&1; then
  code="$(mktemp)"
  node scripts/lib/build-edge.mjs infra/cloudfront/products/lyr-shield.js >"$code"
  aws cloudfront create-function --name lyr-shield --function-config '{"Comment":"Lyr Shield alone","Runtime":"cloudfront-js-2.0"}' \
    --function-code "fileb://$code" >/dev/null
  rm -f "$code"
  echo "Created lyr-shield"
fi

for entry in "${FUNCTIONS[@]}"; do
  IFS='|' read -r name file comment host <<<"$entry"
  publish_edge_function "$name" "infra/cloudfront/products/$file" "$comment" "$host"
done

shield_arn="$(aws cloudfront describe-function --name lyr-shield --stage LIVE --query FunctionSummary.FunctionMetadata.FunctionARN --output text)"

# distribution|path pattern ("default" for the default behavior)
ATTACH=(
  "${MRSHIHAB_DIST:-E2MLU2XJCZIVRI}|default"
  "${LYRSOFT_DIST:-E2VVI9413SXG8Z}|/public/*"
  "${LYRPAY_DIST:-E3AVWKS97IT136}|/api/*"
  "${LYRTRIP_WWW_DIST:-E2MAYSXZB0XTQ1}|/api/search"
)
for entry in "${ATTACH[@]}"; do
  IFS='|' read -r dist path <<<"$entry"
  python3 - "$dist" "$path" "$shield_arn" <<'PY'
import sys
try:
    import botocore.session as boto_session
except ImportError:
    import awscli.botocore.session as boto_session
dist, path, arn = sys.argv[1:]
cf = boto_session.get_session().create_client('cloudfront')
res = cf.get_distribution_config(Id=dist)
config, etag = res['DistributionConfig'], res['ETag']
behaviors = [config['DefaultCacheBehavior']] if path == 'default' else [b for b in config.get('CacheBehaviors', {}).get('Items', []) if b['PathPattern'] == path]
if not behaviors:
    sys.exit(f'{dist}: no cache behavior {path}')
behavior = behaviors[0]
items = behavior.get('FunctionAssociations', {}).get('Items', [])
current = next((i for i in items if i['EventType'] == 'viewer-request'), None)
if current and current['FunctionARN'] == arn:
    print(f'{dist} {path}: Lyr Shield already attached')
    sys.exit(0)
if current:
    sys.exit(f'{dist} {path}: already runs {current["FunctionARN"]} on viewer requests; left alone')
items = items + [{'FunctionARN': arn, 'EventType': 'viewer-request'}]
behavior['FunctionAssociations'] = {'Quantity': len(items), 'Items': items}
cf.update_distribution(Id=dist, IfMatch=etag, DistributionConfig=config)
print(f'{dist} {path}: Lyr Shield attached')
PY
done
echo "Done. Blocks show up in Lyr Watch (admin console › Security) within 15 minutes."
