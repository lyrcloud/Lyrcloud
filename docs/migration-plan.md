# Moving everything to a new AWS account: data and cut-over plan

Taken from the live account (479664683751) on 2026-12-02. Re-check the counts before the move.
[new-account.md](new-account.md) covers building the empty infrastructure. This plan covers what the code
can't bring: the data, the users, DNS and the switch.

## What's in the old account

All five products and mrshihab.com run in one account, all in `us-east-1`. No other region has anything.

| Kind | What's there | Size |
| --- | --- | --- |
| DynamoDB | 18 tables. Most rows: Products (9,542), lyrsoft-work (7,393). Lyrcloud tables hold under 50 rows together. | ~21 MB |
| S3 | 23 buckets. Real data is in lyrshop `uploads/` (in the 7.7 GB frontend bucket), lyrsoft-mail, lyrtrip-job-profiles, lyrpay-sitebucket. The rest is build output, which redeploys from git. | ~11 GB, ~8 GB of it worth copying |
| Cognito | `lyrcloud-users`: 245 accounts, of which **233 are unconfirmed** sign-ups from Nov–Dec and 12 are real (11 Google, 1 GitHub). `lyrtrip-users` (the shared Lyr pool): 17 accounts, of which 13 are Google and 4 use a password. | 29 real users |
| Secrets Manager | 30 secrets (lyrcloud, lyrpay, lyrshop, lyrsoft) | — |
| Route 53 | 7 zones: lyrshop.com (live, serving), lyrtrip.com, lyrpay.com, mrshihab.com, and **three** lyrcloud.com zones (lyrcloud.com is served by Cloudflare). DNSSEC is off on all of them. One reusable delegation set. | — |
| CloudFront | 12 distributions. 8 carry domains: lyrcloud ×2, lyrshop, lyrtrip ×2, lyrsoft, lyrpay, mrshihab. | — |
| Lambda | 31 functions. Only one customer function: your own `lyrfn-hello-edge`. | — |
| API Gateway domains | `api.lyrshop.com`, `hello-edge.dev.lyr` | — |
| SES | 6 domains verified, production access (50,000 a day). The inbound rule set `lyrsoft-inbound` holds the mail forwarding rules. | — |
| Lyrcloud Cloud | 2 users have connected cloud accounts (AWS, Azure, GCP, Alibaba). Their AWS access roles trust **the old account ID**. | — |

## Approach

**Freeze, copy, switch, in one planned window.** The data is small enough to copy in minutes, so there's
no need to sync it live. Do all products in the **same window**, because they call each other inside the
account:

- The Lyrcloud sign-in bridge reads the Lyr pool and calls Lyrshop's function.
- The domains API and Lyrsoft both write to `lyr-affiliates`.
- Lyrpay sends callbacks to the domains API.
- The website forms post to Lyrsoft's work API.

Moving products one at a time would mean building temporary links between the two accounts, only to remove
them later.

**Leave the old account untouched for 30 days.** It's the rollback: switching DNS back restores
everything. Don't delete anything in it until then.

## Phase 0: before the window (no downtime, 1–2 weeks ahead)

1. **Approvals the new account must request itself.** Start these first, because AWS takes days:
   - SES production access, for all 6 domains
   - Bedrock model access, including the Anthropic use-case form
   - Quota increases for Route 53 zones per delegation set and API Gateway custom domains
   - Re-registration as an AWS Marketplace seller. The old account's seller profile and any listings can't
     move.
2. **Clean up first.** Delete the 233 unconfirmed sign-ups. They look like bot sign-ups, and you don't
   want them moved. Delete the two spare lyrcloud.com zones once you've confirmed nothing points at them.
   Also look into how the bots get in: this is happening right now, not only during a migration.
3. **Build the empty infrastructure** with [new-account.md](new-account.md), and do the same for the other
   four repos. Each has a `new-account` branch (pushed 2026-12-04, not merged yet), with a "new AWS
   account" section in its README. On each branch, account-specific values come from config or stack
   outputs, and the old account's values stay as defaults, so today's deploys don't change. Merge each
   branch before the rehearsal.

   | Repo | What the branch adds | Order |
   | --- | --- | --- |
   | Lyrtrip | `infra/cognito.yml` (the shared Lyr pool) gets the `lyrshop-web` and `lyr-account-bridge` clients behind `CreatePartnerClients`. `infra/live.yml` (stack `lyrtrip-live`) holds everything that was made by hand: the search and checkout functions, the HTTP API, the sweep, both buckets and both distributions. `deploy-site.sh` reads them from the stack. | 1st: the Lyr pool |
   | Lyrcloud | This repo. `cognito.yml` gets the `lyrtrip-web`, `lyrshop-web` and `lyrpay-web` clients behind `CREATE_PARTNER_CLIENTS`. | 2nd |
   | Lyrpay | Pool and phone sign-in URL as parameters. `deploy.sh` and `connect_lyr_apps.sh` read them from the stacks. | 3rd: then rerun Lyrtrip's pool deploy with `LyrpayClientId` |
   | Lyrshop | The two pools and clients as parameters. | 4th |
   | Lyrsoft | The build and the work API read the pool, client, Hosted UI and account API from the Lyrcloud stacks. | 5th |

   **Don't move these.** They're unused leftovers, unchanged since June or replaced:
   - `lyrpay-backend` and the APIs `fzlyecaf81` and `tsgo4ww25a`
   - `lyrtrip-search-staging`, the Travelport test function
   - `lyrtrip-auth-challenge`, which no pool uses
   - Lyrtrip's `infra/template.yml` and `infra/deploy.sh`, an old design that was never deployed

   mrshihab.com's repo isn't part of this work. Its bucket and distribution need moving by hand, or from
   its own repo.
4. **Copy all 30 secrets.** Use a script so the values never appear on screen. Values the stacks generate
   (`lyrcloud/functions-platform`, `lyrcloud-account-api/app-secret`, `lyrcloud/projects`) must be
   overwritten with the old ones.
   **Then copy the function settings.** Lyrtrip's search and checkout functions keep 28 settings, API keys
   among them, on the functions themselves rather than in Secrets Manager. `function-env.mjs` copies them
   and swaps the pool, client and account IDs.
5. **Issue certificates** in the new account for every domain. lyrcloud.com is validated in Cloudflare; the
   others in Route 53 once their zones are copied (Phase 2).
6. **Lower DNS TTLs** to 60 seconds on every record you'll change, at least 24 hours before the window.
7. **Rehearse.** Run the whole Phase 2 copy into the new account and test every product through
   `/etc/hosts` entries or temporary subdomains. Then empty the tables again.

## Phase 1: users (Cognito)

Passwords can't be exported. Here that barely matters:

- **Google and GitHub users (24 of 29).** For each one, create the user in the new pool and link their
  existing Google or GitHub identity to it (`AdminCreateUser` + `AdminLinkProviderForUser`). They sign in
  exactly as before and notice nothing.
- **The 4 Lyr password users.** Create them the same way and have them reset their password: the sign-in
  page already offers "Forgot password". The other option is a migration trigger that checks passwords
  against the old pool across accounts, which isn't worth building for 4 people.
- **Every user gets a new ID (`sub`).** All the APIs store data under that ID: the users table, domains,
  functions, cloud connections, affiliates, and the Lyr products' tables. The copy script keeps a map from
  old ID to new ID and rewrites every occurrence while copying (step 3 below).

## Phase 2: the window (plan 2–3 hours; expect ~15 minutes of real downtime)

1. **Freeze writes.** Put each product into maintenance mode, or simply stop the scheduled jobs and take
   the old APIs' write routes offline. Lyrpay first: its ledger must not change during the copy. Also
   stop the domains 15-minute job and the Lyrshop sweeps and imports.
2. **Create the users** (Phase 1) and save the old-ID-to-new-ID map. Then **move the Hosted UI prefixes**:
   - Delete the old pools' domains (`lyrcloud-auth`, `lyrtrip-auth`).
   - Point the new pools at those same prefixes: `HOSTED_UI_PREFIX=lyrcloud-auth` for `deploy-cognito.sh`,
     `DomainPrefix=lyrtrip-auth` for Lyrtrip's pool.
   - Sign-in through the Hosted UI is down for those few minutes.

   The Lyrpay and Lyrtrip Android apps only allow the old Hosted UI host names (Capacitor
   `allowNavigation`), so keeping the prefixes means no new app release. With new prefixes, both apps
   need a release before the window.
3. **Copy DynamoDB**: scan each old table and batch-write into the new table of the same name, rewriting
   user IDs from the map. Update anything that names the account: the delegation set entry
   (`system/delegation-set`), account IDs, bucket names, ARNs. Afterwards, compare row counts table by
   table.
4. **Copy S3**: `aws s3 sync` from each old bucket to the new one, using a role that can read the old account
   and write the new one. Only buckets with real data: lyrshop `uploads/` (~8 GB, the slow part, so sync
   it in advance and only the changes during the window), lyrsoft-mail, lyrtrip-job-profiles,
   lyrpay-sitebucket and lyrcloud-public. Redeploy the websites from git instead of copying them.
5. **Copy the Route 53 zones**: export the records (everything except NS and SOA) and import them into
   new zones. Records that point at CloudFront or API Gateway must point at the new distributions and
   domains.
6. **Move the domains to the new distributions.** CloudFront can move a domain from a distribution in one
   account to a distribution in another (`associate-alias`) once a TXT record proves you own it. That
   gives no downtime, instead of removing and re-adding. Do this for all 8 distributions that carry
   domains. API Gateway domains (`api.lyrshop.com`, `hello-edge.dev.lyr`) have to be deleted in the old
   account and created in the new one.
7. **Switch name servers** at the registrar for every domain whose DNS is in Route 53 (lyrshop.com, plus any
   others whose zones are live). The new delegation set has different name servers. lyrcloud.com stays
   on Cloudflare: only its records change.
8. **Redeploy your function**: `lyrcloud deploy` for `hello-edge`.
9. **Turn writes back on** in the new account and test each product's main flows: sign-in, a domain
   search, a function request, a Lyrshop checkout, a small Lyrpay test payment.

## Outside services to repoint (in the window)

| Service | Change |
| --- | --- |
| Google OAuth client(s) | Add the new Cognito `/oauth2/idpresponse` URLs (both pools) |
| GitHub OAuth app | New bridge callback URL |
| Stripe (Lyrcloud, Lyrshop, Lyrpay, Stripe Issuing) | New webhook URLs. Signing secrets change, so update the copied secrets too. |
| PayPal, Plaid, Wise, dLocal (Lyrpay) | Webhook and redirect URLs; IP allow-lists if they use them |
| Twilio, FCM, CJ, Alibaba | Callback URLs, if any |
| DNA / OpenSRS | Nothing for DNA (it uses an API key). OpenSRS needs the new fixed outbound IP added to its allow-list. |
| Cloud customers (2 users) | Each AWS access role trusts the old account ID. They have to update the role from the new template (`lyrcloud-cloud` publishes it). |
| Lyrpay and Lyrtrip Android apps | Check their built-in API URLs. If they have any, a new release must go out **before** the window. The Hosted UI host names stay the same (window step 2). |
| `lyr.mobileconfig` installed on devices | It points at the old DNS resolver URL. Users have to reinstall it, or the old resolver can keep forwarding for the 30 days. |
| `lyrcloud` CLI on npm | Publish the new version (new-account.md, step 7) |

## After

- **Day 1–7:** keep watching errors in the new account and keep the old one as it is.
- **Day 30:** if nothing came up, empty the old account. Its Cognito pool domains are already gone (window
  step 2). Delete its buckets, which frees their names for the new account, then close it.
- **Rollback:** the old pools have no Hosted UI domain after the window. To switch back, delete the new
  pools' domains and put `lyrcloud-auth` and `lyrtrip-auth` back on the old pools.
- **Bills:** the old account bills until it's closed; Savings Plans and Reserved Instances don't move.

## Scripts

In `scripts/migrate/`. Each one reads the old account and writes the new one, given as AWS profiles:
`--from <old> --to <new>`. **Nothing changes without `--write`.** A dry run with both profiles set to the
same account is allowed, as a preview.

| Step | Script | Notes |
| --- | --- | --- |
| Phase 0.4 | `node scripts/migrate/secrets.mjs` | Never prints values. Overwrites the values the stacks generated with the old ones. |
| Phase 0.4 | `node scripts/migrate/function-env.mjs` | Lyrtrip's search and checkout settings by default (`--functions` for others). Never prints values. Swaps pool and client IDs (matched by name) and the account ID. Keeps keys the new function already has unless `--overwrite`. Lists values that still name old resources. |
| Phase 1 / window 2 | `node scripts/migrate/users.mjs` | Creates users, links Google and GitHub, copies groups. Leaves unconfirmed sign-ups behind. Writes `migrate-out/user-map.json`, which is git-ignored because it holds user IDs. |
| Window 3 | `node scripts/migrate/tables.mjs`, then `--verify` | Swaps user IDs using the map. Lists items that mention the old account ID instead of guessing. Skips the account-specific cache rows. |
| Window 4 | `scripts/migrate/s3.sh old=new ...` | Copies through a local folder. Run it days ahead, then again in the window. |
| Phase 0 / window 5 | `node scripts/migrate/dns.mjs` | Copies zones and prints the new name servers. `--targets` repoints aliases to the new distributions. |

Previewed against the live account on 2026-12-02:
- **users:** 11 Lyrcloud people (12 sign-ins) and 16 Lyr people (17 accounts).
- **tables:** every table found. A test map swapped user IDs in the users, domains, functions, cloud,
  affiliates and Lyrsoft work tables.
- **secrets:** all 30 found.
- **function settings** (2026-12-04): 27 on `lyrtrip-search` and 1 on `lyrtrip-stripe-checkout`. Only
  `JOB_PROFILE_BUCKET` names the account, and the swap gives the bucket name the `lyrtrip-live` stack creates.
- **DNS:** 4 zones ready. lyrcloud.com needs a zone ID chosen, because 3 zones have that name.
