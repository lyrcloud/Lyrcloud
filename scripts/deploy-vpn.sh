#!/usr/bin/env bash
# Deploys the Lyr VPN API (infra/aws/vpn.yml, code in api/vpn/). Reuses the account API's Cognito user
# pool and the cloud API's table. Stays off for users (VpnOn=false) unless VPN_ON=true is set.
# The VPN nodes themselves are set up with infra/vpn/node-setup.sh on each VPS.
set -euo pipefail

STACK="${STACK:-lyrcloud-vpn}"
ARTIFACTS_BUCKET="${ARTIFACTS_BUCKET:-$(scripts/lib/artifacts-bucket.sh)}"
VPN_ON="${VPN_ON:-false}"

node --test api/vpn/vpn.test.mjs

param() {
  aws cloudformation describe-stacks --stack-name lyrcloud-account-api \
    --query "Stacks[0].Parameters[?ParameterKey=='$1'].ParameterValue | [0]" --output text
}
pool="$(param UserPoolId)"
client="$(param UserPoolClientId)"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

python3 - "$work/code.zip" <<'PY'
import glob, os, re, sys, zipfile
paths = sorted(p for p in glob.glob('api/vpn/*.mjs') if not p.endswith('.test.mjs') and not p.endswith('memory-db.mjs'))
paths += ['api/account/roles.mjs', 'api/account/phone.mjs']
for path in paths:
    for dep in re.findall(r"from '(\.{1,2}/[^']+)'", open(path).read()):
        target = os.path.normpath(os.path.join(os.path.dirname(path), dep))
        if target not in paths:
            sys.exit(f'{path} imports {dep}, which is not packaged')
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr('package.json', '{"type": "module"}\n')
    for path in paths:
        z.write(path, path)
PY
key="vpn/$(sha256sum "$work/code.zip" | cut -d' ' -f1).zip"
aws s3 cp "$work/code.zip" "s3://$ARTIFACTS_BUCKET/$key" --only-show-errors

aws cloudformation deploy \
  --stack-name "$STACK" \
  --template-file infra/aws/vpn.yml \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "LambdaCodeS3Key=$key" "ArtifactsBucketName=$ARTIFACTS_BUCKET" "UserPoolId=$pool" "UserPoolClientId=$client" "VpnOn=$VPN_ON"

aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Outputs' --output table
