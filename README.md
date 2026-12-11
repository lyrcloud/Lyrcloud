# Lyrcloud

The Lyrcloud website (`www.lyrcloud.com`): a Cloudflare-style multi-page marketing site plus a preview dashboard at `/dash/`. No dependencies — just Node.js.

## Commands

```bash
npm run dev
npm run check
npm run build
npm run create:s3
npm run deploy:aws
```

- `npm run dev` starts a local server on port `5173` that rebuilds on every page load.
- `npm run check` builds the site, then fails on missing titles or broken internal links.
- `npm run build` renders every page into `dist/`.
- `npm run create:s3` creates the private S3 bucket stack for static site assets.
- `npm run deploy:aws` builds the site, creates/updates the AWS stack, syncs `dist/` to S3, and invalidates CloudFront.

## Project layout

| Path | What it is |
|---|---|
| `site/layout.mjs` | Shared header (with the Products mega-menu), footer, and HTML shell |
| `site/products.mjs` | Product catalog — each entry becomes `/products/<slug>/` and a nav item |
| `site/pages.mjs` | Every page and its route (`/pricing/` → `dist/pricing/index.html`) |
| `src/styles.css` | Site styles |
| `src/dash.js`, `src/dash.css` | Dashboard single-page app (hash routes such as `/dash/#/zones/example.com/dns`) |
| `src/auth.js` | Cognito Hosted UI sign-in (Google, GitHub) with PKCE; `/callback.html` completes it |
| `src/config.js` | The AWS account's Cognito client and API URLs; `scripts/configure-account.mjs` rewrites it (see `docs/new-account.md`) |

To add a page, add an entry to the `pages` array in `site/pages.mjs`. To add a product, add it to `site/products.mjs`.

## Sign-in and dashboard

Sign-in is real: `/login/` and `/sign-up/` send visitors to the Cognito Hosted UI (`lyrcloud-users` pool), which offers Google and GitHub. Cognito only accepts `/callback.html` as the redirect and `/index.html` as the logout page (on `https://www.lyrcloud.com` and `http://localhost:5173`), so keep those paths. Profile data in Settings comes from the account API (`GET /me`).

- **Email and password:** `/sign-up/` and `/login/` also have their own forms (`src/login.js`, `src/cognito.js`) that call the Cognito API directly: sign up → 6-digit email code (sent by Cognito) → optional mobile number → texted code. Forgot-password works the same way. Run `python3 scripts/configure-auth.py` (report) then `--apply` to turn self sign-up and the code emails on in the pool.
- **Mobile numbers:** the account API texts the code through Amazon SNS (`POST /me/phone`, `POST /me/phone/verify`) and stores only a hash of it. New SNS accounts are in the SMS sandbox with a $1/month spend limit.
- **Emails:** the account API sends a welcome email to each new account and lets the super admin email product updates from the admin console (Settings tab), through Amazon SES from `no-reply@lyrcloud.com`. Each update has a signed unsubscribe link, and people can switch updates off in Account settings. SES needs the `lyrcloud.com` DKIM records in Cloudflare and production access before it can mail everyone.
- **GitHub:** GitHub isn't an OpenID provider, so `api/github-bridge/` makes it look like one for Cognito. It runs in the `lyrcloud-github-bridge` stack, whose secret `lyrcloud/github-bridge` holds the GitHub OAuth app credentials and signing key. Update it with `bash scripts/deploy-github-bridge.sh`, and point Cognito at it with `configure-auth.py --apply --github-bridge https://3ahe2e3r86.execute-api.us-east-1.amazonaws.com`. `GITHUB_SIGN_IN_ENABLED` in `site/pages.mjs` shows or hides the button.

The dashboard itself is not backed by a server yet:

- **Real:** adding a site scans its existing DNS records over public DNS-over-HTTPS (dns.google), and “Check nameservers” looks up the domain’s live NS records. The Edge Functions preview runs code in an isolated Web Worker in the browser.
- **Preview only:** websites, DNS records, functions, and settings are stored in the visitor’s browser (localStorage). Analytics and security events are generated sample data and labeled as such.

## Cloud

Customers run container clusters in **their own** cloud accounts; Lyrcloud builds and manages them, and the provider bills the customer. Dashboard → Cloud; Network page → "Every major cloud, on one map".

- **Regions:** `src/clouds.js` lists the data center regions of AWS, Azure, Google Cloud, Oracle, Alibaba, IBM and DigitalOcean with coordinates (AWS from `describe-regions`), plus a land mask for the dotted world map (`src/cloud-map.js`, Natural Earth 1:110m, public domain). Update the lists and `CATALOG_DATE` together. Only providers with `provisioning: true` (AWS, Google Cloud, Azure) can get clusters so far.
- **Connecting AWS:** the customer launches the `lyrcloud-access` stack from a one-click link (template in the public `lyrcloud-public-<account>` bucket). It creates the `LyrcloudAccess` role, trusting Lyrcloud's account only with that customer's ExternalId, allowed to manage EKS/ECS/VPC/ELB/logs and IAM roles named `lyrcloud-*`. Lyrcloud stores no keys; it assumes the role per request.
- **Clusters:** Kubernetes (EKS with a managed node group and an access entry for the customer's admin ARN) or serverless (ECS on Fargate). Each is a CloudFormation stack in the customer's chosen region, with a VPC of public subnets and no NAT gateway. Lyrcloud first creates any missing service-linked roles (a brand-new account has none).
- **Services:** on serverless clusters, a container image becomes an ECS service behind a public load balancer (its own stack); changing image, size, copies or environment redeploys it with a circuit breaker. On Kubernetes, customers use kubectl.
- **Costs:** `src/cloud-pricing.js` holds sizes and us-east-1 prices, shared by the API and the dashboard's estimates.
- **Google Cloud and Azure** (`api/cloud/federation.mjs`, `api/cloud/providers.mjs`): keyless. The Lambda asks AWS STS for a signed OIDC token (`GetWebIdentityToken`, IAM outbound identity federation, issuer from `aws iam get-outbound-web-identity-federation-info`) tagged with the customer's connection ID; Google swaps it through a workload identity provider that only accepts that tag and impersonates the `lyrcloud-access` service account; Azure accepts it as the client assertion of the customer's app, whose only rights are Contributor on `lyrcloud-<connection ID>`, the one resource group Lyrcloud ever touches. Customers run a generated setup script in Cloud Shell and paste back the IDs it prints. Serverless = Cloud Run / Container Apps; Kubernetes = GKE Autopilot / AKS. Tested against fakes (`providers.test.mjs`); not yet run against a real Google or Azure account.
- **Earning from clusters** (`api/cloud/fees.mjs`): plans limit what Lyrcloud manages (Launch 1 serverless cluster, 2 services, 1 server; Scale 3 / 10 / 5; Enterprise 20 / 50 / 50). Kubernetes clusters cost $49 a month for management, paid with Lyrpay before they're built (refunded if the build can't start); unpaid, Lyrcloud stops changing them. Staff are exempt.
- **Integrations:** private images from any registry (logins live in the customer's own account, `rules.mjs`/`providers.mjs`); Kubernetes manifests applied from the dashboard on EKS, GKE and AKS (`kube.mjs`); Linux servers on all three clouds (`servers.mjs`); Bitbucket private repos with deploy-on-push and Jira comments on live deploys in Projects (`api/projects/atlassian.mjs`).
- **Switches** (Admin console > Cloud, super admin, both off by default): the "your domain + CDN" offer on services (needs the lyrcloud-sites AppDistribution: `deploy-sites.sh`, then `deploy-domains.sh`) and **managed hosting** (`api/cloud/hosting.mjs`): apps on Lyrcloud's own AWS account behind one shared load balancer, each with its own CloudFront address and secret routing header; paid monthly, included with Scale (one small app), or pay-as-you-go from Lyrpay-bought credit charged hourly. Build the base once with `bash scripts/deploy-hosting.sh` (about $20/month idle) before switching it on.
- **Backend:** `api/cloud/` in the `lyrcloud-cloud` stack (`infra/aws/cloud.yml`, table `lyrcloud-cloud`); deploy with `bash scripts/deploy-cloud.sh`, which also uploads the access-role template. `CLOUD_API_BASE` in `src/config.js` points at it. Verified end to end on 2026-11-05 (serverless cluster + nginx service in us-east-2, then torn down); EKS templates are validated by CloudFormation but weren't run live.

## Domains

Lyrcloud resells domains through Route 53 Domains, with its own commission on top, paid with Stripe. The public search and price list are at `/domains/` (`src/domains.js`); buying, transfers, renewals and DNS records are in the dashboard (`/dash/#/domains`), and prices, payments and sales are in the admin console's Domains tab.

- **Backend:** `api/domains/` in the `lyrcloud-domains` stack (`infra/aws/domains.yml`, table `lyrcloud-domains`). Deploy with `bash scripts/deploy-domains.sh`; `DOMAINS_API_BASE` in `src/config.js` points at its API.
- **Money first:** checkout holds the name for 35 minutes and opens Stripe Checkout. Only when Stripe's webhook confirms the payment does the API call `RegisterDomain`/`TransferDomain`; if the registrar refuses (straight away or later), the payment is refunded automatically. In Stripe **test mode** paid orders are always refunded and never reach the registrar, so the flow can be tried without buying real domains.
- **Renewals:** Route 53 auto-renew is off. A scheduled run every 15 minutes follows registrar operations and, 30 days before expiry, charges the saved card off-session for auto-renewing domains, then calls `RenewDomain`. Failed charges are retried daily and shown on the domain.
- **Prices:** customer price = (Route 53 price + DNS hosting) × (1 + commission %) + flat fee, optionally rounded up to .99, never below cost. DNS hosting (default $6/yr, a Route 53 hosted zone) applies to registrations and their renewals; transfers keep their own DNS. The super admin sets the commission, TLD list and per-TLD overrides in the admin console.
- **Stripe:** the super admin pastes a secret key in the admin console; the API checks it, registers its own webhook (`/public/stripe/webhook`) and keeps both in the `lyrcloud/stripe` secret.
- **DNS:** registered domains get a Route 53 hosted zone; owners edit A, AAAA, CNAME, MX and TXT records in the dashboard, and the domain shows up as an active website.

### White-label name servers (built, off until the glue exists)

Every Lyrcloud zone uses one Route 53 reusable delegation set (`ns-1495.awsdns-58.org`, `ns-1011.awsdns-62.net`, `ns-1700.awsdns-20.co.uk`, `ns-257.awsdns-32.com`). Customers can be shown `ns1`–`ns4.lyrcloud.com` instead; Route 53 still answers. To switch on:

1. A and AAAA records for each name, wherever lyrcloud.com's DNS is (Cloudflare today, DNS only, not proxied):
   `ns1` 205.251.197.215 / 2600:9000:5305:d700::1 · `ns2` 205.251.195.243 / 2600:9000:5303:f300::1 · `ns3` 205.251.198.164 / 2600:9000:5306:a400::1 · `ns4` 205.251.193.1 / 2600:9000:5301:100::1
   (the delegation set's servers in that order; check with `node scripts/brand-nameservers.mjs <names>`).
2. The same names and addresses registered at the .com registry (glue / host records) by lyrcloud.com's registrar. Cloudflare Registrar does this only through Cloudflare Support.
3. `BRAND_NAMESERVERS=ns1.lyrcloud.com,ns2.lyrcloud.com,ns3.lyrcloud.com,ns4.lyrcloud.com bash scripts/deploy-domains.sh`. New sites then show those names and get them in their NS/SOA records; later deploys keep the setting (`BRAND_NAMESERVERS=off` removes it).
4. `node scripts/brand-nameservers.mjs <names> --write` moves existing sites' zones and dashboard to them. Domains whose registrar lists the awsdns names keep working and still count as active.

### name.lyr.cloud (built, off until lyr.cloud is registered)

Customers claim `name.lyr.cloud` in Dashboard → Domains and edit its records (a CNAME at the name itself is allowed). It's free on the plans in `subdomainFreePlans` (Scale and Enterprise) and `subdomainCents` a year otherwise (default $4.99), paid through Stripe Checkout and renewed on the saved card like domains; unpaid names are released 7 days after they lapse. It switches on once `lyr.cloud` has a Route 53 hosted zone: register it (Route 53 makes the zone), then run `bash scripts/deploy-domains.sh`, which finds the zone and passes `SubdomainZone`/`SubdomainZoneId`.

### .lyr (preview)

`.lyr` is Lyrcloud's own extension. It is **not** an ICANN TLD, so it isn't in the public DNS: `.lyr` names only resolve on devices whose browser or OS uses Lyrcloud's DNS-over-HTTPS resolver, and public CAs won't issue TLS certificates for them. It isn't for sale; the super admin creates names in Admin console → Domains → .lyr names. `/lyr/` explains it and has a lookup tool and setup steps.

- **Resolver:** `GET|POST /dns-query` on the domains API (RFC 8484, `api/domains/lyrdns.mjs`). It answers `.lyr` questions from the `lyrcloud-domains` table (`lyr#<name>` items), follows CNAMEs, and forwards every other query unchanged to Cloudflare's resolver. Queries aren't logged.
- **Setup for users:** a custom secure-DNS address in Chrome/Edge/Brave/Firefox, or `public/lyr.mobileconfig` on Apple devices. The resolver URL comes from `DOMAINS_API_BASE` in `src/config.js`; the build writes it into the page and `lyr.mobileconfig`.
- **Claiming and running names:** signed-in customers claim up to three `.lyr` names for free (`POST /domains/lyr-waitlist`), first come first served; `/lyr/` checks availability. Saving records in Dashboard → Domains → Manage (`PUT /domains/lyr/{name}`) switches a name on; giving it up switches it off. The super admin can still edit any name in the admin console.
- **HTTPS (Lyr Root CA):** `api/domains/lyrca.mjs` issues 90-day certificates for `name.lyr` and `*.name.lyr` (`POST /domains/lyr/{name}/certificate`, optionally with the holder's CSR; 5 a day per name). The root carries a critical name constraint (only `.lyr`, no IP addresses), so browsers reject anything else it signs. Its key lives only in the `lyrcloud/lyr-ca` secret. Set it up once, after `deploy-domains.sh`: run `node scripts/lyr-root-ca.mjs` (writes `public/lyr-root.crt` and adds the root to `public/lyr.mobileconfig`), commit both, then `bash scripts/deploy-live.sh`. The `/lyr/` page shows the install steps once `public/lyr-root.crt` exists. Never regenerate the root: everyone would have to install it again.
- **Becoming a real TLD:** only ICANN can add `.lyr` to the DNS root. Its 2026 round closed on 12 August 2026 (fee $227,000); no next round is scheduled. Until then, `.lyr` works for people using Lyrcloud DNS.

### Pay with Lyrpay

Customers can pay for a domain (register, transfer or renew) from their Lyrpay balance (`api/domains/lyrpay.mjs`):
a second button on the checkout form, shown once the `lyrcloud/lyrpay` secret holds the keys from
lyrpay.com/#admin > Lyr apps (`{"secret_key": "lpk_lyrcloud_...", "webhook_secret": "lpwh_..."}`, callback
`https://uqp5mc2gq0.execute-api.us-east-1.amazonaws.com/public/lyrpay/callback`). Lyrpay's signed callback runs the
same fulfilment as a Stripe payment; the 15-minute run picks up a missed callback and frees names whose Lyrpay
payment expired. Refunds go back to the Lyrpay balance. Auto-renew needs a saved card, so those renew from the dashboard.

## Affiliates & partners (Lyrcloud + Lyrsoft)

One program for both sites, in the account API (`api/account/affiliates.mjs`, rules in `affiliate-rules.mjs`, ledger in `affiliate-ledger.mjs`, table `lyr-affiliates`).

- **Affiliates:** every Lyr account has a code (dashboard → Affiliates & partners, `/dash/#/affiliate`). `?ref=CODE` on any lyrcloud.com or lyrsoft.com page is kept for 30 days (`src/referral.js`) and claimed after sign-in; only accounts made within the referral window count, never your own.
- **Commissions:** 20% of Lyrcloud and Lyrsoft plan payments, and 20% of Lyrcloud's margin (price − registrar cost) on domain orders, for 12 months after the referral. The domains API and Lyrsoft's work API record them when an order is paid and reverse them on refund. They're held 30 days, then can be paid out from $50.
- **Partners:** apply in the dashboard; staff approve them with a tier (Registered +0%, Silver +5%, Gold +10%) in Admin console → Affiliates.
- **Payouts:** affiliates choose Lyrpay, PayPal or bank and ask to be paid; the super admin sends the money by hand and marks the payout paid or rejected (the affiliate is emailed either way).
- The super admin sets rates, tier bonuses, windows, hold days and the minimum payout in Admin console → Affiliates. The public page is `/partners/`.
- **Deploy order:** `scripts/deploy-account-api.sh` (creates the table, routes and lyrsoft.com CORS), then `scripts/deploy-domains.sh`, then Lyrsoft's `scripts/deploy-lyrsoft.sh`, then the site.

## Workspaces (built, off until deployed)

Dashboard → **Workspace**: VS Code (code-server) and a terminal (ttyd) in a browser tab, one Fargate task per person, at `<id>.ws.<domain>`. People clone any https git repository into it (their connected GitHub without a password; other hosts with a token) and push folders out to a new GitHub repository or any git URL. Projects have an **Open in workspace** button.

- Scale: 1 vCPU / 4 GB, 60 h a month. Enterprise and staff: 2 vCPU / 8 GB, 300 h. Launch (free): none.
- A workspace stops after 30 minutes without an open tab, or at the session limit. The home folder is saved to S3 (`homes/<userId>.tar.zst`, versioned for 7 days) through presigned URLs, so containers hold no AWS credentials and never share a disk.
- Code: `infra/workspace/` (image, gate), `api/projects/workspaces.mjs` (API, in the projects Lambda), `infra/aws/workspaces.yml`.
- Deploy: `WORKSPACES_ZONE=<route53 zone> scripts/deploy-workspaces.sh` (stack + image, built on CodeBuild), then `scripts/deploy-projects.sh`, which switches it on. Fixed cost: the load balancer, about $18 a month.

## Theme

Light by default; dark when the visitor’s OS prefers dark. Colors are tokens on `:root` in `src/styles.css`.

## AWS hosting

The AWS deployment is defined in [infra/aws/static-site.yml](infra/aws/static-site.yml). It creates:

- a bucket policy for the private S3 bucket created by [infra/aws/s3-bucket.yml](infra/aws/s3-bucket.yml)
- a Lambda@Edge viewer-request function for clean URL rewrites
- an ACM certificate for `lyrcloud.com` and `www.lyrcloud.com`
- a CloudFront distribution with the S3 bucket as a private origin
- `A`/`AAAA` Route53 alias records for the apex and `www`

Run it from a machine or CI runner with AWS CLI credentials:

```bash
AWS_REGION=us-east-1 npm run create:s3
AWS_REGION=us-east-1 npm run deploy:aws
```

The first run creates a Route53 public hosted zone from [infra/aws/route53-zone.yml](infra/aws/route53-zone.yml), prints the name servers, and stops. Add those name servers at the registrar for `lyrcloud.com`, then run:

```bash
CONFIRM_DELEGATED=1 AWS_REGION=us-east-1 npm run deploy:aws
```

Optional overrides:

```bash
STACK_NAME=lyrcloud-static-site \
DOMAIN_NAME=lyrcloud.com \
SITE_BUCKET_NAME=lyrcloud.com \
HOSTED_ZONE_ID=Z1234567890 \
AWS_REGION=us-east-1 \
npm run deploy:aws
```

CloudFront requires the ACM certificate and Lambda@Edge function to live in `us-east-1`, so keep `AWS_REGION=us-east-1` unless you also change the architecture.
