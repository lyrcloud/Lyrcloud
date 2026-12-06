#!/usr/bin/env bash
# Deploys lyrcloud-auth-guard (infra/aws/auth-guard.yml): the pre sign-up proof-of-work trigger
# (api/auth-guard/), then attaches the trigger to the pool. The WAF on the pool is optional.
#   ENFORCE=true scripts/deploy-auth-guard.sh   refuse sign-ups without a proof (default: log only)
#   FIREWALL=on scripts/deploy-auth-guard.sh    add the WAF on the pool again (~$8 a month; off since 2026-12-04)
#   GATE=true scripts/deploy-auth-guard.sh      refuse sign-ups that skip the account API's POST /public/sign-up
#                                               (deploy the account API first: its SignUpClientId output is used)
# Turn ENFORCE on only once every app that signs people up with this pool sends the proof (src/pow.js):
# lyrsoft.com's sign-up form uses this pool too.
set -euo pipefail

STACK="${STACK:-lyrcloud-auth-guard}"
ARTIFACTS_BUCKET="${ARTIFACTS_BUCKET:-$(scripts/lib/artifacts-bucket.sh)}"
pool="${USER_POOL_ID:-$(aws cloudformation describe-stacks --stack-name lyrcloud-account-api \
  --query "Stacks[0].Parameters[?ParameterKey=='UserPoolId'].ParameterValue | [0]" --output text)}"
[[ "$pool" == us-* || "$pool" == eu-* || "$pool" == ap-* ]] || { echo "No user pool found (set USER_POOL_ID)." >&2; exit 1; }

# The tests cover log-only mode, so they run without this script's ENFORCE setting.
test_log="$(env -u ENFORCE -u REQUIRE_GATE node --test api/auth-guard/index.test.mjs 2>&1)" || { echo "$test_log" >&2; echo "Tests failed; nothing deployed." >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
python3 - "$work/code.zip" <<'PY'
import sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    info = zipfile.ZipInfo('index.mjs', date_time=(2020, 1, 1, 0, 0, 0))
    info.external_attr = 0o644 << 16
    z.writestr(info, open('api/auth-guard/index.mjs', 'rb').read())
    info = zipfile.ZipInfo('rules.mjs', date_time=(2020, 1, 1, 0, 0, 0))
    info.external_attr = 0o644 << 16
    z.writestr(info, open('api/auth-guard/rules.mjs', 'rb').read())
PY
key="auth-guard/$(sha256sum "$work/code.zip" | cut -d' ' -f1).zip"
aws s3 cp "$work/code.zip" "s3://$ARTIFACTS_BUCKET/$key" >/dev/null

params=("UserPoolId=$pool" "ArtifactsBucketName=$ARTIFACTS_BUCKET" "LambdaCodeS3Key=$key")
[[ -n "${ENFORCE:-}" ]] && params+=("EnforceProofOfWork=$ENFORCE")
[[ -n "${GATE:-}" ]] && params+=("RequireGate=$GATE")
gate_client="$(aws cloudformation describe-stacks --stack-name lyrcloud-account-api --query "Stacks[0].Outputs[?OutputKey=='SignUpClientId'].OutputValue | [0]" --output text 2>/dev/null || true)"
[[ -n "$gate_client" && "$gate_client" != None ]] && params+=("GateClientId=$gate_client")
params+=("EnableFirewall=$([[ "${FIREWALL:-}" == on ]] && echo true || echo false)")
aws cloudformation deploy --stack-name "$STACK" --template-file infra/aws/auth-guard.yml \
  --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset --parameter-overrides "${params[@]}"
fn="$(aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='PreSignUpFunctionArn'].OutputValue | [0]" --output text)"

# Attach the trigger. UpdateUserPool replaces the whole configuration, so send back everything the pool has,
# change only LambdaConfig.PreSignUp, and check afterwards that nothing else moved.
python3 - "$pool" "$fn" <<'PY'
import json, sys
try:
    import botocore.session as boto_session
except ImportError:
    import awscli.botocore.session as boto_session
pool_id, fn = sys.argv[1], sys.argv[2]
idp = boto_session.get_session().create_client('cognito-idp', region_name='us-east-1')
before = idp.describe_user_pool(UserPoolId=pool_id)['UserPool']
if before.get('LambdaConfig', {}).get('PreSignUp') == fn:
    print(f'{pool_id}: pre sign-up trigger already attached')
    sys.exit(0)
members = idp.meta.service_model.operation_model('UpdateUserPool').input_shape.members
params = {k: v for k, v in before.items() if k in members}
params['UserPoolId'] = pool_id
params['AdminCreateUserConfig'] = {k: v for k, v in before.get('AdminCreateUserConfig', {}).items() if k != 'UnusedAccountValidityDays'}
# The older top-level copies of the verification message override the template if sent back.
if before.get('VerificationMessageTemplate'):
    for legacy in ('EmailVerificationMessage', 'EmailVerificationSubject', 'SmsVerificationMessage'):
        params.pop(legacy, None)
params['LambdaConfig'] = {**before.get('LambdaConfig', {}), 'PreSignUp': fn}
idp.update_user_pool(**params)
after = idp.describe_user_pool(UserPoolId=pool_id)['UserPool']
ignore = {'LambdaConfig', 'LastModifiedDate', 'EstimatedNumberOfUsers'}
moved = [k for k in sorted(set(before) | set(after)) if k not in ignore and before.get(k) != after.get(k)]
print(f'{pool_id}: pre sign-up trigger attached; triggers now {sorted(after["LambdaConfig"])}')
if moved:
    print('WARNING: these pool settings changed too, check them:', ', '.join(moved))
    for k in moved:
        print(f'  {k}: {json.dumps(before.get(k), default=str)} -> {json.dumps(after.get(k), default=str)}')
    sys.exit(1)
PY
aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Outputs' --output table
