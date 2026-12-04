#!/usr/bin/env bash
# Creates or updates the lyrcloud-live-site stack (infra/aws/live-site.yml): the website's bucket and CloudFront
# distribution, for a new account. The original account doesn't use it (its distributions were made by hand).
# After this, scripts/deploy-live.sh uploads the site to the stack's bucket.
#
# DNS is on Cloudflare, so the certificate comes first: without CERTIFICATE_ARN this finds an issued ACM
# certificate for the domain, or requests one and prints the CNAMEs to add in Cloudflare. Rerun once it's issued.
# CloudFront won't attach a domain that another distribution (the old account's) still has: remove the
# aliases there first, or this stack fails with CNAMEAlreadyExists.
set -euo pipefail
export AWS_REGION=us-east-1 # CloudFront certificates live in us-east-1

STACK="${STACK:-lyrcloud-live-site}"
DOMAIN="${DOMAIN:-lyrcloud.com}"

cert="${CERTIFICATE_ARN:-}"
if [[ -z "$cert" ]]; then
  for arn in $(aws acm list-certificates --certificate-statuses ISSUED PENDING_VALIDATION \
      --query "CertificateSummaryList[?DomainName=='$DOMAIN'].CertificateArn" --output text); do
    sans="$(aws acm describe-certificate --certificate-arn "$arn" --query 'Certificate.SubjectAlternativeNames' --output text)"
    [[ " $sans " == *" www.$DOMAIN "* ]] && { cert="$arn"; break; }
  done
  if [[ -z "$cert" ]]; then
    cert="$(aws acm request-certificate --domain-name "$DOMAIN" --subject-alternative-names "www.$DOMAIN" \
      --validation-method DNS --query CertificateArn --output text)"
    echo "Requested certificate $cert"
    sleep 10
  fi
fi
status="$(aws acm describe-certificate --certificate-arn "$cert" --query Certificate.Status --output text)"
if [[ "$status" != ISSUED ]]; then
  echo "Certificate $cert is $status. Add these CNAMEs in Cloudflare (DNS only, not proxied), then rerun:"
  aws acm describe-certificate --certificate-arn "$cert" \
    --query 'Certificate.DomainValidationOptions[].ResourceRecord.[Name,Value]' --output text
  exit 1
fi

# The function's code (with Lyr Shield) is too big for a parameter, so it goes into a copy of the template.
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
node scripts/lib/build-edge.mjs infra/cloudfront/url-rewrite.js >"$work/url-rewrite.js"
python3 - "$work/url-rewrite.js" "$work/live-site.yml" <<'PY'
import sys
code = open(sys.argv[1]).read()
out = []
for line in open('infra/aws/live-site.yml').read().splitlines():
    if line.strip() == '{{URL_REWRITE}}':
        indent = line[: len(line) - len(line.lstrip())]
        out.extend(indent + l if l else '' for l in code.splitlines())
    else:
        out.append(line)
open(sys.argv[2], 'w').write('\n'.join(out) + '\n')
PY
# Lyr Shield's bad-IP lists, when the CDN stack exists
edge_store="$(aws cloudformation describe-stacks --stack-name lyrcloud-sites \
  --query "Stacks[0].Outputs[?OutputKey=='EdgeStoreArn'].OutputValue | [0]" --output text 2>/dev/null || true)"

params=("DomainName=$DOMAIN" "CertificateArn=$cert")
[[ "$edge_store" == arn:* ]] && params+=("EdgeStoreArn=$edge_store")
[[ -n "${SITE_BUCKET:-}" ]] && params+=("SiteBucketName=$SITE_BUCKET")
aws cloudformation deploy --stack-name "$STACK" --template-file "$work/live-site.yml" \
  --no-fail-on-empty-changeset --parameter-overrides "${params[@]}"
aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Outputs' --output table
echo "Next: scripts/deploy-live.sh, then point $DOMAIN and www.$DOMAIN at the distribution in Cloudflare."
