#!/usr/bin/env bash
# Deploys the Lyrcloud CDN for customer domains (infra/aws/sites.yml): multi-tenant CloudFront distributions
# (customer origins, cloud apps, and Edge Functions through the router's URL), the per-site rules at the edge
# (CloudFront Functions + KeyValueStore), the access logs, and the shared firewall when FIREWALL=on (it costs
# about $10/month fixed, so it's left out until a customer needs it; rerun with FIREWALL=on to add it, then
# rerun scripts/deploy-domains.sh so the domains API learns its ARN). Run after
# scripts/deploy-functions.sh (it creates the router URL), then rerun scripts/deploy-domains.sh so the
# domains API learns the distribution IDs.
set -euo pipefail

STACK="${STACK:-lyrcloud-sites}"

router_url="$(aws cloudformation describe-stacks --stack-name lyrcloud-functions \
  --query "Stacks[0].Outputs[?OutputKey=='RouterUrl'].OutputValue" --output text)"
[[ "$router_url" == https://* ]] || { echo "No RouterUrl output on lyrcloud-functions: run scripts/deploy-functions.sh first." >&2; exit 1; }
router_host="${router_url#https://}"; router_host="${router_host%/}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
# The origin secret is derived from the platform secret exactly as the router does (cdnOriginSecret), and
# passed through a file so it never appears in a command line.
aws secretsmanager get-secret-value --secret-id lyrcloud/functions-platform --query SecretString --output text |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(require("crypto").createHmac("sha256",s.trim()).update("lyr-cdn-origin").digest("hex")))' >"$work/secret"
python3 - "$work/secret" "$router_host" >"$work/params.json" <<'PY'
import json, os, sys
print(json.dumps([
    {"ParameterKey": "RouterUrlHost", "ParameterValue": sys.argv[2]},
    {"ParameterKey": "OriginSecret", "ParameterValue": open(sys.argv[1]).read().strip()},
    {"ParameterKey": "EnableFirewall", "ParameterValue": "true" if os.environ.get("FIREWALL") == "on" else "false"},
]))
PY

# The CloudFront Functions' code lives in infra/cloudfront/; put it into the template where it's referenced.
# site-edge.js gets Lyr Shield (infra/cloudfront/shield.js) put in by scripts/lib/build-edge.mjs.
python3 - "$work/sites.yml" <<'PY'
import subprocess, sys
build = lambda router: subprocess.check_output(['node', 'scripts/lib/build-edge.mjs', 'infra/cloudfront/site-edge.js', '--router', router], text=True)
code = {
    '{{SITE_EDGE_ROUTER}}': build('true'),
    '{{SITE_EDGE}}': build('false'),
    '{{SITE_HEADERS}}': open('infra/cloudfront/site-headers.js').read(),
}
for name, text in code.items():
    if len(text.encode()) > 10240:
        sys.exit(f'{name} is over CloudFront Functions\' 10 KB limit')
out = []
for line in open('infra/aws/sites.yml').read().splitlines():
    key = line.strip()
    if key in code:
        indent = line[: len(line) - len(line.lstrip())]
        out.extend(indent + l if l else '' for l in code[key].splitlines())
    else:
        out.append(line)
open(sys.argv[1], 'w').write('\n'.join(out) + '\n')
PY

if aws cloudformation describe-stacks --stack-name "$STACK" >/dev/null 2>&1; then
  aws cloudformation update-stack --stack-name "$STACK" --template-body "file://$work/sites.yml" \
    --parameters "file://$work/params.json" >/dev/null 2>"$work/err" || grep -q "No updates" "$work/err" || { cat "$work/err" >&2; exit 1; }
  aws cloudformation wait stack-update-complete --stack-name "$STACK"
else
  aws cloudformation create-stack --stack-name "$STACK" --template-body "file://$work/sites.yml" \
    --parameters "file://$work/params.json" >/dev/null
  aws cloudformation wait stack-create-complete --stack-name "$STACK"
fi
aws cloudformation describe-stacks --stack-name "$STACK" --query 'Stacks[0].Outputs' --output table

# The edge functions' logs (Lyr Shield and rule refusals, read by the owners' Security events and Lyr Watch)
# are kept 30 days, like the access logs, so they never grow without end. They're made here so the Security
# events query never meets a missing group.
for group in /aws/cloudfront/function/lyrcloud-sites-edge /aws/cloudfront/function/lyrcloud-sites-viewer; do
  aws logs create-log-group --log-group-name "$group" 2>/dev/null || true
  aws logs put-retention-policy --log-group-name "$group" --retention-in-days 30 2>/dev/null || true
done
