#!/usr/bin/env bash
# Deploys Lyrcloud Edge Functions (infra/aws/functions.yml): the API the `lyrcloud` CLI talks to
# (api/functions/index.mjs), the router that serves <name>.dev.lyr (api/functions/router.mjs), and the
# daily *.dev.lyr certificate renewal. Needs the Lyr Root CA secret (scripts/lyr-root-ca.mjs) and the
# lyrcloud-domains stack (its table holds the .lyr registry). The Lambda runtime's own AWS SDK is used,
# so only our files are packed.
set -euo pipefail

STACK="${STACK:-lyrcloud-functions}"
ARTIFACTS_BUCKET="${ARTIFACTS_BUCKET:-$(scripts/lib/artifacts-bucket.sh)}"
FUNCTIONS_DOMAIN="${FUNCTIONS_DOMAIN:-dev.lyr}"

for f in zip runtime; do cmp -s "api/functions/$f.mjs" "cli/lib/$f.mjs" || { echo "cli/lib/$f.mjs differs from api/functions/$f.mjs" >&2; exit 1; }; done
node --test api/functions/rules.test.mjs api/functions/handler.test.mjs api/functions/storage.test.mjs api/functions/ai.test.mjs api/functions/access.test.mjs api/functions/security.test.mjs api/functions/cdn.test.mjs api/functions/apps.test.mjs api/functions/tokens.test.mjs api/functions/databases.test.mjs api/functions/queues.test.mjs api/functions/email.test.mjs api/functions/vectors.test.mjs api/functions/realtime.test.mjs api/functions/workflows.test.mjs api/functions/images.test.mjs

param() {
  aws cloudformation describe-stacks --stack-name lyrcloud-account-api \
    --query "Stacks[0].Parameters[?ParameterKey=='$1'].ParameterValue | [0]" --output text
}
pool="$(param UserPoolId)"
client="$(param UserPoolClientId)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# The database engine needs pg and the DSQL clients, which the Lambda runtime doesn't have: bundle them.
npx esbuild api/functions/db-engine.mjs --bundle --platform=node --target=node24 --format=esm --minify-syntax \
  --external:pg-native --log-level=warning --outfile="$work/db-engine.mjs" \
  --banner:js='import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);'
# The vector engine needs the S3 Vectors client, which the Lambda runtime may not have yet: bundle it too.
npx esbuild api/functions/vector-engine.mjs --bundle --platform=node --target=node24 --format=esm --minify-syntax \
  --log-level=warning --outfile="$work/vector-engine.mjs" \
  --banner:js='import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);'
# Browser upload forms need @aws-sdk/s3-presigned-post: bundle it.
npx esbuild api/functions/image-uploads.mjs --bundle --platform=node --target=node24 --format=esm --minify-syntax \
  --log-level=warning --outfile="$work/image-uploads.mjs" \
  --banner:js='import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);'
python3 - "$work/code.zip" "$work/db-engine.mjs" "$work/vector-engine.mjs" "$work/image-uploads.mjs" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    for name in ['index', 'router', 'rules', 'runtime', 'zip', 'platform', 'storage', 'ai', 'access', 'security', 'apps', 'tokens', 'databases', 'db-routes', 'db-lazy', 'queues', 'queue-service', 'email', 'email-service', 'vectors', 'vector-service', 'vector-lazy', 'realtime', 'realtime-service', 'workflows', 'workflow-service', 'images', 'image-service', 'image-lazy']:
        z.write(f'api/functions/{name}.mjs', f'functions/{name}.mjs')
    z.write(sys.argv[2], 'functions/db-engine.mjs')
    z.write(sys.argv[3], 'functions/vector-engine.mjs')
    z.write(sys.argv[4], 'functions/image-uploads.mjs')
    for name in ['roles', 'phone']:
        z.write(f'api/account/{name}.mjs', f'account/{name}.mjs')
    z.write('api/domains/lyrca.mjs', 'domains/lyrca.mjs')
PY
key="functions/$(sha256sum "$work/code.zip" | cut -d' ' -f1).zip"
aws s3 cp "$work/code.zip" "s3://$ARTIFACTS_BUCKET/$key" --only-show-errors

# The images Lambda (lyrcloud-images): images-handler bundled, plus sharp and libvips built for Linux arm64.
mkdir -p "$work/images"
npx esbuild api/functions/images-handler.mjs --bundle --platform=node --target=node24 --format=esm --minify-syntax \
  --external:sharp --log-level=warning --outfile="$work/images/images-handler.mjs" \
  --banner:js='import{createRequire as __cr}from"node:module";const require=__cr(import.meta.url);'
sharp_version="$(node -p "JSON.parse(require('fs').readFileSync('node_modules/sharp/package.json','utf8')).version")"
(cd "$work/images" && echo '{"type":"module"}' > package.json \
  && npm install --no-save --no-package-lock --omit=dev --os=linux --cpu=arm64 --libc=glibc "sharp@$sharp_version" --silent >/dev/null)
(cd "$work/images" && zip -qr ../images.zip .)
images_key="functions/images-$(sha256sum "$work/images.zip" | cut -d' ' -f1).zip"
aws s3 cp "$work/images.zip" "s3://$ARTIFACTS_BUCKET/$images_key" --only-show-errors

aws cloudformation deploy \
  --stack-name "$STACK" \
  --template-file infra/aws/functions.yml \
  --s3-bucket "$ARTIFACTS_BUCKET" --s3-prefix templates \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "LambdaCodeS3Key=$key" "ImagesCodeS3Key=$images_key" "ArtifactsBucketName=$ARTIFACTS_BUCKET" "FunctionsDomain=$FUNCTIONS_DOMAIN" \
    "UserPoolId=$pool" "UserPoolClientId=$client"

# Issue (or confirm) the *.dev.lyr certificate now rather than on the first deploy.
aws lambda invoke --function-name lyrcloud-functions --cli-binary-format raw-in-base64-out \
  --payload '{"task":"renew-certificate"}' "$work/cert.json" >/dev/null
echo "Certificate: $(cat "$work/cert.json")"

api="$(aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='FunctionsApiBaseUrl'].OutputValue" --output text)"
echo "Functions API: $api"
grep -q "$api" cli/lib/config.mjs || echo "Set DEFAULT_API in cli/lib/config.mjs to $api and publish the CLI again."
