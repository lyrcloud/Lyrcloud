# Sourced: publish_edge_function <name> <file> <comment>
# Builds the CloudFront Function with Lyr Shield (scripts/lib/build-edge.mjs), associates the Lyrcloud CDN's
# KeyValueStore when the lyrcloud-sites stack has one (the bad-IP lists; CloudFront refuses that for functions on
# distributions with a flat-rate pricing plan, whose own WAF covers it, so then it goes without), tests the DEVELOPMENT stage with
# CloudFront's own runtime (it rejects some code Node accepts), and only then publishes it to LIVE.
publish_edge_function() {
  local name="$1" file="$2" comment="$3" probe_host="${4:-www.lyrcloud.com}" code store config plain etag result event
  code="$(mktemp)"
  node scripts/lib/build-edge.mjs "$file" >"$code"
  store="$(aws cloudformation describe-stacks --stack-name lyrcloud-sites \
    --query "Stacks[0].Outputs[?OutputKey=='EdgeStoreArn'].OutputValue | [0]" --output text 2>/dev/null || true)"
  plain="{\"Comment\":\"$comment\",\"Runtime\":\"cloudfront-js-2.0\"}"
  config="$plain"
  [[ "$store" == arn:* ]] && config="{\"Comment\":\"$comment\",\"Runtime\":\"cloudfront-js-2.0\",\"KeyValueStoreAssociations\":{\"Quantity\":1,\"Items\":[{\"KeyValueStoreARN\":\"$store\"}]}}"
  etag="$(aws cloudfront describe-function --name "$name" --stage DEVELOPMENT --query ETag --output text)"
  if ! result="$(aws cloudfront update-function --name "$name" --if-match "$etag" --function-config "$config" \
    --function-code "fileb://$code" --query ETag --output text 2>&1)"; then
    if [[ "$result" == *tiered* && "$config" != "$plain" ]]; then
      echo "$name is on a flat-rate CloudFront plan (its WAF is included): publishing without the bad-IP lists."
      result="$(aws cloudfront update-function --name "$name" --if-match "$etag" --function-config "$plain" \
        --function-code "fileb://$code" --query ETag --output text)"
    else
      echo "$result" >&2; rm -f "$code"; return 1
    fi
  fi
  etag="$result"
  rm -f "$code"
  event="$(mktemp)"
  # A request with an attack in it must come back 403, and a plain page must pass.
  for probe in '/.env:403' '/pricing:pass'; do
    node -e 'const [u]=process.argv.slice(1);process.stdout.write(JSON.stringify({version:"1.0",context:{eventType:"viewer-request"},viewer:{ip:"203.0.113.7"},request:{method:"GET",uri:u,querystring:{},headers:{host:{value:process.argv[2]},"user-agent":{value:"Mozilla/5.0"}},cookies:{}}}))' "${probe%%:*}" "$probe_host" >"$event"
    result="$(aws cloudfront test-function --name "$name" --if-match "$etag" --stage DEVELOPMENT --event-object "fileb://$event" \
      --query 'TestResult.[FunctionErrorMessage,FunctionOutput]' --output text)"
    local error="${result%%$'\t'*}"
    if [[ -n "$error" && "$error" != None ]]; then echo "CloudFront Function test failed on ${probe%%:*}: $result" >&2; return 1; fi
    if [[ "${probe##*:}" == 403 && "$result" != *'"statusCode":403'* ]]; then echo "Expected ${probe%%:*} to be blocked: $result" >&2; return 1; fi
    if [[ "${probe##*:}" == pass && "$result" == *'"statusCode"'* ]]; then echo "Expected ${probe%%:*} to pass: $result" >&2; return 1; fi
  done
  rm -f "$event"
  aws cloudfront publish-function --name "$name" --if-match "$etag" >/dev/null
  echo "Published $name (tested on CloudFront's runtime)"
}
