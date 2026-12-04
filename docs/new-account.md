# Standing Lyrcloud up in a new AWS account

Everything below runs from a clean clone of this repo, with the AWS CLI signed in to the **new** account in
`us-east-1` (`aws sts get-caller-identity` shows the new account ID) and Node.js 24.

This covers the infrastructure and code. Moving the **data** (DynamoDB tables, S3 objects, Cognito users,
customers' functions and Route 53 zones) and the cut-over (DNS, name servers, approvals) is in [migration-plan.md](migration-plan.md).

Lyrsoft, Lyrtrip, Lyrshop and Lyrpay live in their own repos and need the same treatment. Lyrcloud uses
two things from them: the Lyr user pool (for one Lyr login) and Lyrsoft's work API (for the website forms).

## 1. Bootstrap

```bash
npm ci
bash scripts/deploy-bootstrap.sh      # the deploy artifacts bucket: lyrcloud-deploy-artifacts-<account id>
```

Every deploy script finds that bucket by itself (`scripts/lib/artifacts-bucket.sh`).

## 2. Secrets the stacks read but don't create

Create these in Secrets Manager before deploying. **Copy the Lyr Root CA from the old account exactly:** a
new CA would break every `.lyr` certificate and every device that installed the root.

| Secret | What | Where from |
| --- | --- | --- |
| `lyrcloud/lyr-ca` | Lyr Root CA (key and certificate) | Copy from the old account |
| `lyrshop/anthropic` | Anthropic API key for Lyrbot | Copy, or leave it out (Lyrbot answers 503) |
| `lyrsoft/gemini` | Gemini key | Copy, or leave it out |
| `lyrcloud/lyrpay` | Lyrpay app keys | Copy once Lyrpay is in this account |

```bash
aws secretsmanager create-secret --name lyrcloud/lyr-ca --secret-string file://lyr-ca.json
```

## 3. Sign-in (Cognito)

```bash
HOSTED_UI_PREFIX=lyrcloud-login CREATE_PARTNER_CLIENTS=true \
  GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... bash scripts/deploy-cognito.sh
```

- `CREATE_PARTNER_CLIENTS=true` also creates the `lyrtrip-web`, `lyrshop-web` and `lyrpay-web` clients. The
  old account made them by hand, and the script refuses this flag there. Hand their IDs (outputs
  `LyrtripClientId`, `LyrshopClientId`, `LyrpayClientId`) to those products' deploys.
- The prefix `lyrcloud-auth` stays taken until the old account deletes its pool domain, so pick another one
  for the rehearsal. In the cut-over window, delete the old domain and move this pool back to
  `lyrcloud-auth` (migration-plan.md, window step 2). That keeps the sign-in URLs that apps already
  have built in.
- Add the `GoogleRedirectUri` output to the Google OAuth client's authorized redirect URIs.
- One Lyr login needs the Lyr pool in this account first (Lyrtrip repo). Once it's there, rerun with
  `LYR_USER_POOL_ID`, `LYR_BRIDGE_CLIENT_ID` and `LYRSHOP_FUNCTION_NAME` set.
- GitHub sign-in (optional; it's hidden on the site today): run `bash scripts/deploy-github-bridge.sh`, fill
  in `lyrcloud/github-bridge`, then rerun `deploy-cognito.sh` with `GITHUB_BRIDGE_URL` set to the
  `BridgeApiBaseUrl` output.

## 4. APIs, in this order

```bash
bash scripts/deploy-account-api.sh    # takes the pool and client from lyrcloud-cognito on its first deploy
DNA_API_KEY=... DNA_RESELLER_ID=... DNA_TEST_API_KEY=... bash scripts/deploy-domains.sh
bash scripts/deploy-functions.sh
bash scripts/deploy-cloud.sh
bash scripts/deploy-hosting.sh
```

The stacks generate some secrets themselves. Overwrite them with the old account's values, or everything
already signed with the old values stops working:

| Secret | What breaks with a new value |
| --- | --- |
| `lyrcloud/functions-platform` | Customers' storage tokens, Access sessions, and the CDN origin header |
| `lyrcloud-account-api/app-secret` | Unsubscribe links in emails already sent |
| `lyrcloud/stripe` | Stripe payments (also add the new `StripeWebhookUrl` output in Stripe) |

```bash
aws secretsmanager put-secret-value --secret-id lyrcloud/functions-platform --secret-string "$OLD_VALUE"
```

Then deploy the CDN for customer sites. It derives its origin header from `lyrcloud/functions-platform`, so
it must come after the copy:

```bash
bash scripts/deploy-sites.sh
```

Projects and workspaces (`deploy-projects.sh`, `deploy-workspaces.sh`) aren't live yet. Deploy them once
the `lyrcloud.app` zone exists.

## 5. Point the website and CLI at the new account

```bash
node scripts/configure-account.mjs            # shows what changes
LYRSOFT_API=https://<lyrsoft work api> node scripts/configure-account.mjs --write
python3 scripts/configure-auth.py --apply     # Cognito emails, SES identity, app client settings
```

This rewrites `src/config.js` (the website) and `cli/lib/config.mjs` (the `lyrcloud` CLI). Leave out
`LYRSOFT_API` while Lyrsoft is still in the old account.

## 6. The website

```bash
bash scripts/deploy-live-site.sh   # first run requests the certificate and prints CNAMEs for Cloudflare
bash scripts/deploy-live-site.sh   # once the certificate is issued: bucket and CloudFront
bash scripts/deploy-live.sh        # build, upload, invalidate
```

CloudFront allows a domain on only one distribution in all of AWS. Before `deploy-live-site.sh` can attach
`lyrcloud.com` and `www.lyrcloud.com`, remove those aliases from the old account's distributions
(E1SVV9NS4W24SZ, E2LNC26IKJXUOS). Then point both names at the new `DistributionDomainName` in Cloudflare
(DNS only). Expect a few minutes of downtime.

## 7. CLI

Bump the version in `cli/package.json` and publish it (`npm login --auth-type=web`, then
`npm publish --access public --auth-type=web`). Older CLI versions keep calling the old API until users
update, or until they set `LYRCLOUD_API_URL`.
