#!/usr/bin/env bash
# First step in a new AWS account: creates the deploy artifacts bucket (infra/aws/bootstrap.yml).
# The other deploy scripts find it through scripts/lib/artifacts-bucket.sh.
set -euo pipefail
aws cloudformation deploy --stack-name "${STACK:-lyrcloud-bootstrap}" --template-file infra/aws/bootstrap.yml \
  --no-fail-on-empty-changeset ${ARTIFACTS_BUCKET:+--parameter-overrides "ArtifactsBucketName=$ARTIFACTS_BUCKET"}
aws cloudformation describe-stacks --stack-name "${STACK:-lyrcloud-bootstrap}" --query 'Stacks[0].Outputs' --output table
