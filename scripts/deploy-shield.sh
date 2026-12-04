#!/usr/bin/env bash
# Deploys lyrcloud-shield (infra/aws/shield.yml): Lyr Shield's bad-IP feeds, written every 6 hours into the
# Lyrcloud CDN's KeyValueStore, then runs the function once so the lists are there right away.
#   FEEDS=drop,tor scripts/deploy-shield.sh   also block Tor exit relays (default: drop, Spamhaus DROP only)
# The edge functions that read the lists are published by scripts/deploy-sites.sh (customer sites) and
# scripts/deploy-live.sh or deploy-live-site.sh (lyrcloud.com).
set -euo pipefail

STACK="${STACK:-lyrcloud-shield}"
ARTIFACTS_BUCKET="${ARTIFACTS_BUCKET:-$(scripts/lib/artifacts-bucket.sh)}"
store="$(aws cloudformation describe-stacks --stack-name lyrcloud-sites \
  --query "Stacks[0].Outputs[?OutputKey=='EdgeStoreArn'].OutputValue | [0]" --output text)"
[[ "$store" == arn:* ]] || { echo "No EdgeStoreArn on lyrcloud-sites: run scripts/deploy-sites.sh first." >&2; exit 1; }

test_log="$(node --test api/shield/feeds.test.mjs 2>&1)" || { echo "$test_log" >&2; echo "Tests failed; nothing deployed." >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
python3 - "$work/code.zip" <<'PY'
import json, os, sys, zipfile
# The KeyValueStore client signs with SigV4A, so it ships with the code (as in scripts/deploy-domains.sh).
# The same walk as scripts/deploy-domains.sh: nested node_modules have their own dependencies too.
def requirements(package_json):
    meta = json.load(open(package_json))
    return {**meta.get('dependencies', {}), **meta.get('optionalDependencies', {})}

def deps(name, seen):
    if name in seen:
        return
    folder = os.path.join('node_modules', name)
    if not os.path.exists(os.path.join(folder, 'package.json')):
        return
    seen.add(name)
    for root, dirs, files in os.walk(folder):
        if 'package.json' in files and (root == folder or os.path.basename(os.path.dirname(root)) in ('node_modules',) or os.path.basename(os.path.dirname(os.path.dirname(root))) == 'node_modules'):
            for dep in requirements(os.path.join(root, 'package.json')):
                deps(dep, seen)
needed = set()
for root in ['@aws-sdk/client-cloudfront-keyvaluestore', '@aws-sdk/signature-v4a', '@smithy/signature-v4a']:
    deps(root, needed)
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    z.write('api/shield/feeds.mjs', 'shield/feeds.mjs')
    z.write('api/domains/sigv4a.mjs', 'domains/sigv4a.mjs')
    for dep in sorted(needed):
        for root, _, files in os.walk(os.path.join('node_modules', dep)):
            for f in files:
                if not f.endswith(('.d.ts', '.map', '.md')):
                    z.write(os.path.join(root, f))
print(f'{len(needed)} packages bundled', file=sys.stderr)
PY
key="shield/$(sha256sum "$work/code.zip" | cut -d' ' -f1).zip"
aws s3 cp "$work/code.zip" "s3://$ARTIFACTS_BUCKET/$key" --only-show-errors

params=("EdgeStoreArn=$store" "ArtifactsBucketName=$ARTIFACTS_BUCKET" "LambdaCodeS3Key=$key")
[[ -n "${FEEDS:-}" ]] && params+=("Feeds=$FEEDS")
aws cloudformation deploy --stack-name "$STACK" --template-file infra/aws/shield.yml \
  --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset --parameter-overrides "${params[@]}"

echo "Loading the lists now:"
aws lambda invoke --function-name lyrcloud-shield-feeds --cli-read-timeout 310 "$work/out.json" \
  --query FunctionError --output text | grep -v None && { cat "$work/out.json" >&2; exit 1; }
cat "$work/out.json"; echo
