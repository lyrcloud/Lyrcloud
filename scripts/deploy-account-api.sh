#!/usr/bin/env bash
# Packages api/account/ and updates the live lyrcloud-account-api stack (infra/aws/account-api.yml).
# Existing parameters (user pool, client) are kept; the allowed origins include lyrsoft.com, which calls the
# affiliate routes. The stack also owns lyr-affiliates, the affiliate table the domains and Lyrsoft APIs write to.
# Lyrbot reads its Anthropic API key from the AnthropicSecretName secret (default lyrshop/anthropic).
set -euo pipefail

STACK="${STACK:-lyrcloud-account-api}"
ARTIFACTS_BUCKET="${ARTIFACTS_BUCKET:-$(scripts/lib/artifacts-bucket.sh)}"

[[ -d node_modules/@anthropic-ai/sdk ]] || npm ci
npm test

# Bundled with its dependencies (the Anthropic SDK for Lyrbot isn't in the Lambda runtime).
build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT
# watch.mjs is Lyr Watch (lyrcloud-security-alerts); CloudTrail and REST API Gateway come from the runtime's SDK.
npx esbuild index=api/account/index.mjs watch=api/account/watch.mjs --bundle \
  --external:@aws-sdk/client-cloudtrail --external:@aws-sdk/client-api-gateway --platform=node --target=node24 \
  --format=esm --minify-syntax --outdir="$build" --out-extension:.js=.mjs --log-level=warning \
  --banner:js="import{createRequire as __cr}from'node:module';const require=__cr(import.meta.url);"
(cd "$build" && zip -q -X code.zip index.mjs watch.mjs)
key="account-api/$(sha256sum "$build/code.zip" | cut -d' ' -f1).zip"
aws s3 cp "$build/code.zip" "s3://$ARTIFACTS_BUCKET/$key" >/dev/null

# A new account has no stack yet: take the pool and app client from lyrcloud-cognito (scripts/deploy-cognito.sh).
create_params=()
if ! aws cloudformation describe-stacks --stack-name "$STACK" >/dev/null 2>&1; then
  cognito() { aws cloudformation describe-stacks --stack-name lyrcloud-cognito --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text; }
  create_params=("ArtifactsBucketName=$ARTIFACTS_BUCKET" "UserPoolId=$(cognito UserPoolId)" "UserPoolClientId=$(cognito UserPoolClientId)"
    "CognitoDomain=$(cognito HostedUiDomain)")
fi

aws cloudformation deploy \
  --stack-name "$STACK" \
  --template-file infra/aws/account-api.yml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides "LambdaCodeS3Key=$key" \
    "AllowedOrigins=${ALLOWED_ORIGINS:-https://www.lyrcloud.com,https://lyrcloud.com,https://lyrsoft.com,https://www.lyrsoft.com,http://localhost:5173,http://localhost:5174}" \
    ${create_params[@]+"${create_params[@]}"}

echo "Deployed $STACK with $key"
