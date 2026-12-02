#!/usr/bin/env bash
# Prints the deploy artifacts bucket: the lyrcloud-bootstrap stack's (new accounts), else the original
# account's hand-made lyrcloud-deploy-artifacts. Deploy scripts use it when ARTIFACTS_BUCKET isn't set.
name="$(aws cloudformation describe-stacks --stack-name lyrcloud-bootstrap \
  --query "Stacks[0].Outputs[?OutputKey=='ArtifactsBucketName'].OutputValue | [0]" --output text 2>/dev/null || true)"
[[ -n "$name" && "$name" != None ]] && echo "$name" || echo lyrcloud-deploy-artifacts
