#!/usr/bin/env bash
# Deploys the lyrcloud-cognito stack (infra/aws/cognito.yml): the lyrcloud-users pool, its Hosted UI and the
# website's app client. On the existing stack, parameters you don't set keep their current values.
#
# New account (the stack doesn't exist yet), set what applies:
#   HOSTED_UI_PREFIX     Hosted UI domain prefix. Unique per region across AWS: `lyrcloud-auth` stays taken until
#                        the old account's pool domain is deleted, so pick another one for now (e.g. lyrcloud-login).
#   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET   Google sign-in. Add the stack's GoogleRedirectUri output to the
#                        Google OAuth client afterwards.
#   LYR_USER_POOL_ID / LYR_BRIDGE_CLIENT_ID / LYRSHOP_FUNCTION_NAME   the Lyr pool (Lyrtrip repo) and Lyrshop's
#                        function in this account, for one Lyr login. Left empty, that bridge is off.
#   CREATE_PARTNER_CLIENTS=true   also creates the lyrtrip-web, lyrshop-web and lyrpay-web clients, which the old
#                        account made by hand. New account only: in the old one it would make second copies.
# GitHub sign-in needs the bridge first: scripts/deploy-github-bridge.sh, then rerun with GITHUB_BRIDGE_URL set.
set -euo pipefail

STACK="${STACK:-lyrcloud-cognito}"
params=()
add() { [[ -n "${2:-}" ]] && params+=("$1=$2") || true; }

if aws cloudformation describe-stacks --stack-name "$STACK" >/dev/null 2>&1; then
  echo "Updating $STACK (unset parameters keep their values)."
else
  echo "Creating $STACK."
  # The template's defaults point at the original account's Lyr pool and Lyrshop function: don't use them here.
  params+=("LyrUserPoolId=${LYR_USER_POOL_ID:-}" "LyrBridgeClientId=${LYR_BRIDGE_CLIENT_ID:-}" "LyrshopFunctionName=${LYRSHOP_FUNCTION_NAME:-}")
  unset LYR_USER_POOL_ID LYR_BRIDGE_CLIENT_ID LYRSHOP_FUNCTION_NAME
fi
if [[ "${CREATE_PARTNER_CLIENTS:-}" == true ]]; then
  if [[ "$(aws sts get-caller-identity --query Account --output text)" == 479664683751 ]]; then
    echo "CREATE_PARTNER_CLIENTS: the old account already has these clients (made by hand). Stopping." >&2
    exit 1
  fi
  params+=("CreatePartnerClients=true")
fi
add HostedUiDomainPrefix "${HOSTED_UI_PREFIX:-}"
add GoogleClientId "${GOOGLE_CLIENT_ID:-}"
add GoogleClientSecret "${GOOGLE_CLIENT_SECRET:-}"
add GitHubBridgeBaseUrl "${GITHUB_BRIDGE_URL:-}"
add LyrUserPoolId "${LYR_USER_POOL_ID:-}"
add LyrBridgeClientId "${LYR_BRIDGE_CLIENT_ID:-}"
add LyrshopFunctionName "${LYRSHOP_FUNCTION_NAME:-}"
add CallbackUrls "${CALLBACK_URLS:-}"
# Keep the pre sign-up trigger (scripts/deploy-auth-guard.sh attaches it) when this stack updates the pool.
guard_fn="$(aws cloudformation describe-stacks --stack-name lyrcloud-auth-guard \
  --query "Stacks[0].Outputs[?OutputKey=='PreSignUpFunctionArn'].OutputValue | [0]" --output text 2>/dev/null || true)"
[[ "$guard_fn" == arn:* ]] && add PreSignUpFunctionArn "$guard_fn"
add LogoutUrls "${LOGOUT_URLS:-}"

aws cloudformation deploy --stack-name "$STACK" --template-file infra/aws/cognito.yml \
  --capabilities CAPABILITY_IAM --no-fail-on-empty-changeset \
  ${params[@]+--parameter-overrides "${params[@]}"}
aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Outputs' --output table
