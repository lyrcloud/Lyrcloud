#!/usr/bin/env bash
# Deploys Lyrcloud Workspaces (infra/aws/workspaces.yml) and builds the workspace image (infra/workspace/)
# on CodeBuild, so no local Docker is needed. Run scripts/deploy-projects.sh afterwards: it picks up this
# stack's outputs and switches workspaces on in the projects API.
#
#   SKIP_IMAGE=1 scripts/deploy-workspaces.sh    infrastructure only
set -euo pipefail

STACK="${STACK:-lyrcloud-workspaces}"
ARTIFACTS_BUCKET="${ARTIFACTS_BUCKET:-$(scripts/lib/artifacts-bucket.sh)}"
SITES_DOMAIN="${SITES_DOMAIN:-lyrcloud.app}"
# The Route 53 zone the workspace names go in, and the names themselves (<id>.<WORKSPACES_DOMAIN>).
# Best on a domain of its own, apart from www.lyrcloud.com, because people run their own web pages there.
WORKSPACES_ZONE="${WORKSPACES_ZONE:-$SITES_DOMAIN}"
WORKSPACES_DOMAIN="${WORKSPACES_DOMAIN:-ws.$WORKSPACES_ZONE}"

node --test api/projects/workspaces.test.mjs

zone="$(aws route53 list-hosted-zones-by-name --dns-name "$WORKSPACES_ZONE" --query "HostedZones[?Name=='$WORKSPACES_ZONE.'].Id | [0]" --output text)"
[[ "$zone" != None && -n "$zone" ]] || { echo "No Route 53 hosted zone for $WORKSPACES_ZONE (set WORKSPACES_ZONE)" >&2; exit 1; }
zone="${zone##*/}"
# The task security group lets in only CloudFront's origin-facing addresses.
prefix_list="$(aws ec2 describe-managed-prefix-lists --filters Name=prefix-list-name,Values=com.amazonaws.global.cloudfront.origin-facing --query 'PrefixLists[0].PrefixListId' --output text)"
[[ "$prefix_list" == pl-* ]] || { echo "Couldn't find CloudFront's origin-facing prefix list" >&2; exit 1; }

aws cloudformation deploy \
  --stack-name "$STACK" \
  --template-file infra/aws/workspaces.yml \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "WorkspacesDomain=$WORKSPACES_DOMAIN" "HostedZoneId=$zone" "ArtifactsBucketName=$ARTIFACTS_BUCKET" \
    "CloudFrontPrefixListId=$prefix_list" "RouterCode=$(cat infra/cloudfront/workspace-router.js)"

output() { aws cloudformation describe-stacks --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text; }

if [[ -z "${SKIP_IMAGE:-}" ]]; then
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  tag="$(cat infra/workspace/* | sha256sum | cut -c1-12)"
  python3 - "$work/context.zip" <<'PY'
import os, sys, zipfile
with zipfile.ZipFile(sys.argv[1], 'w', zipfile.ZIP_DEFLATED) as z:
    for name in sorted(os.listdir('infra/workspace')):
        z.write(os.path.join('infra/workspace', name), name)
PY
  aws s3 cp "$work/context.zip" "s3://$ARTIFACTS_BUCKET/workspace-image/latest.zip" --only-show-errors
  build="$(aws codebuild start-build --project-name "$(output ImageBuilderName)" \
    --environment-variables-override "name=IMAGE_TAG,value=$tag,type=PLAINTEXT" --query build.id --output text)"
  echo "Building the workspace image ($tag): $build"
  while :; do
    status="$(aws codebuild batch-get-builds --ids "$build" --query 'builds[0].buildStatus' --output text)"
    [[ "$status" == IN_PROGRESS ]] || break
    sleep 15
  done
  [[ "$status" == SUCCEEDED ]] || { echo "The image build ended with $status. Logs: /aws/codebuild/lyrcloud-workspace-image" >&2; exit 1; }
  echo "Pushed $(output RepositoryUri):latest"
fi

aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Outputs' --output table
echo "Next: scripts/deploy-projects.sh (switches workspaces on in the projects API)."
