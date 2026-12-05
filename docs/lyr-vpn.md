# Lyr VPN: design (step 1, rest of the world)

Status: the API, the node agent and the node setup are built and tested (`api/vpn/vpn.test.mjs`). Nothing
is deployed. When deployed, `VpnOn=false` keeps it hidden from everyone except staff.

| Part | File |
|---|---|
| Rules (passes, fair use, addresses, configs, node signatures) | `api/vpn/vpn-rules.mjs` |
| API (users, nodes, staff, hourly run) | `api/vpn/index.mjs`, storage in `api/vpn/dynamo-db.mjs` |
| AWS stack (Lambda, HTTP API, hourly rule) | `infra/aws/vpn.yml`, deployed by `scripts/deploy-vpn.sh` |
| Node agent and node setup | `infra/vpn/lyr-vpn-agent.mjs`, `infra/vpn/node-setup.sh` |
| Dashboard VPN page | not built yet (§11) |

Lyr VPN is a WireGuard VPN sold as a Lyrcloud product. Users sign in with their Lyr account and pay from
their Lyrcloud credit, the same prepaid credit that hosting and workspaces use. It is the base for step 2
(a mode for restrictive networks) and for the Lyr Browser's built-in VPN later.

## 1. Shape

```
 Lyr user ── WireGuard app ──UDP 51820──▶ VPN node (cheap VPS) ──▶ internet
                                             │  ▲
                        every 60 s: usage ───┘  └─── peer list (signed)
                                             ▼
         Lyrcloud dashboard ──▶ VPN API (Lambda, api/vpn) ──▶ lyrcloud-cloud table (credit#, vpn rows)
```

- **Control plane on AWS.** This is a new Lambda, `api/vpn/index.mjs`, with its own small HTTP API (stack
  `lyrcloud-vpn`). It uses the `lyrcloud-cloud` table, so taking VPN charges from `credit#<userId>` is the same atomic
  update that workspaces use. Its cost is a few cents a month.
- **Data plane off AWS.** The traffic itself must not go through AWS. AWS charges about $0.09 for each GB
  sent out, so a single user streaming video would cost more than they pay. The nodes are cheap VPSs
  that include a lot of bandwidth (see §6).

## 2. Devices and keys

- The **browser creates the WireGuard key pair** in the dashboard, using WebCrypto X25519 (with a small
  JS fallback). The private key goes into the config file and QR code shown once, and is never sent to
  Lyrcloud. The API stores only the public key.
- Each device gets a **fixed internal address**, from `10.66.0.0/16` and `fd66::/64`. The address is the
  same on every node, so changing country only changes the `Endpoint` line. One account can have up to
  5 devices; this limit is easy to change.
- **MVP clients are the official WireGuard apps** (Windows, macOS, Linux, Android, iOS). They are free
  and well audited. The user scans the QR code or imports the `.conf` file. The Lyr VPN app comes later
  (§8).

## 3. Nodes

Each node is one VPS running:

| Part | What it does |
|---|---|
| WireGuard (kernel) | `wg0` on UDP 51820, with NAT out to the internet |
| `lyr-vpn-agent` | One small Node script with no npm packages, run as a systemd service, that works every 60 s (see below) |
| Unbound | Private DNS for clients at `10.66.0.1`, with no query logging. It can use Lyr Shield's blocklists (`api/shield/feeds.mjs`) to block ads and malware |
| nftables | Allows only UDP 51820 in, and SSH from the admin IP. Blocks outbound port 25 (spam), traffic between clients, and private networks. Limits new connections per client, and slows clients over fair use to 2 MB/s |

Every 60 seconds the agent does two things:
1. `GET /vpn/node/peers?version=N`: fetches the active peers (public key, address, slowed or not). When
   nothing has changed, the answer is just `unchanged`. It applies the list with `wg syncconf`, which does
   not drop existing connections, and puts slowed peers into the nftables `slow4`/`slow6` sets.
2. `POST /vpn/node/usage`: reports the bytes each peer has used since the last report, from
   `wg show wg0 transfer`, and the node's load (CPU, peers, Mbit/s).

Every request is signed with HMAC-SHA256 using the node's own secret, over the method, path, time and
body hash. Requests more than 5 minutes off are refused.

Every node gets every active peer. WireGuard handles tens of thousands of peers per interface, so this
is fine up to about 10,000 devices. Past that, peers can be split by region.

A device stops appearing in peer lists when its pass runs out, its credit is empty or it is suspended.
It then drops off every node within a minute.

Setup: `infra/vpn/node-setup.sh` is a cloud-init script. It installs everything above and registers the
node with a one-time join code from the admin page. Later the Hetzner API can create nodes automatically.

## 4. Privacy (what we keep and what we don't)

- **Kept:** the account, each device's name and public key, and bytes used per device per day (needed
  for billing and fair use).
- **Not kept:** the websites visited, DNS queries and users' real IP addresses. The agent never reports
  WireGuard's `endpoint` field. Nodes write no traffic logs, and journald keeps only the agent's own
  errors.
- The privacy policy must say exactly this, and nothing more. Never claim "anonymous like Tor": Lyrcloud
  runs every node, so in principle we could see traffic. The Tor window in the Lyr Browser is the answer
  for anonymity.

## 5. Billing

The VPN uses the existing Lyrcloud credit (`credit#<userId>`, bought with Lyrpay):

- **Lyr VPN pass: $4.99 for 30 days**, taken from credit. Buying while a pass is still running adds 30
  days to the end. It renews automatically, continuing from the old end date, while there is enough credit.
  Users can turn auto-renew off. An email reminder 3 days before is not built yet.
- **Fair use:** 1 TB per calendar month at full speed. After that the account is slowed to 2 MB/s, never
  cut off, until the next month.
- **Plans:** Scale includes one pass, and Enterprise includes passes for its whole team. Launch pays.
  Staff run free, as with workspaces.
- **No credit:** the pass simply ends and devices drop off. There is no debt and no surprise charge.

Rules live in `api/vpn/vpn-rules.mjs` (`accessFor`, `extendPass`, `renewalFor`, `slowFor`), following
`api/projects/workspace-rules.mjs`, and have unit tests.

Margin: a €4–5 node with 20 TB of traffic serves about 100–200 active users. That is about $0.05–0.20 of
cost per user against $4.99, so well over 90% margin even after Lyrpay fees.

## 6. Where the nodes run

The first nodes are on **Hetzner** (the cheapest bandwidth). OVH or Vultr can be added for countries
Hetzner doesn't cover. Prices are approximate; check them when ordering.

| Location | Why | Approx. cost | Included traffic |
|---|---|---|---|
| Germany (Nuremberg / Falkenstein) | Europe | about €4/month | 20 TB |
| Finland (Helsinki) | Europe, second node | about €4/month | 20 TB |
| USA (Ashburn) | Americas | about €5/month | about 1 TB, then pay per TB |
| Singapore | South and Southeast Asia | about €5/month | about 0.5–1 TB, then pay per TB |

Total at launch is about **€20/month** for four countries. Nodes are added when one passes about 60% of
its bandwidth or CPU; the admin page shows both.

US and Singapore traffic is limited, so their nodes count towards the 1 TB fair use first. If users wear
them out, add Vultr or OVH nodes there.

## 7. Abuse

A VPN attracts abuse complaints (spam, scanning, copyright notices), and the hosting company forwards
them to us. If we don't answer, it can shut the server down.

- Port 25 is blocked outbound. New connections per peer are rate-limited.
- The terms of service ban spam, attacks and illegal content. Use `abuse@lyrcloud.com`, through the SES
  setup that already exists.
- The admin page can suspend a device or an account immediately; it drops off within a minute.
- Daily usage over the fair-use rate gets slowed (with a `tc` rate limit on the node), not cut off.

## 8. The Lyr VPN app (after the MVP)

- **Android first**, built on `wireguard-android` (Apache 2.0). It adds sign-in with the Lyr account, a
  one-tap country picker, a kill switch, and starting on boot. Later the same app gains the
  restrictive-network mode (step 2).
- **Windows / macOS / Linux** come next, built on `wireguard-go` (MIT) with a small tray app.
- **iOS** uses WireGuardKit (MIT) and Apple's Network Extension.
- **Company accounts are required.** Apple and Google accept VPN apps only from organisation developer
  accounts, so the company accounts must be ready before the apps are published.

## 8b. Lyr Browser (built)

The Lyr Browser (repo `lyrcloud/lyr-browser`) has Lyr VPN built in, the way Brave does it: one button in
the toolbar, no system VPN and no admin rights. Tor windows never use it.

- **Linking a browser:** the browser opens `lyrcloud.com/dash/#/vpn-connect?pair=<random code>`. The
  signed-in owner clicks **Link this browser** (`POST /vpn/browser/pair`), and the browser collects its
  device key once (`POST /public/vpn/pair`). A Lyr Browser counts as one of the 5 devices.
- **Getting on a node:** the browser trades the key for 24-hour proxy tokens, one per node
  (`POST /public/vpn/browser`). It refreshes them every 6 hours. If the pass ends, no more tokens are
  issued, and the nodes drop the browser within a minute.
- **On the node:** the agent runs an HTTPS proxy on TCP 443. It checks each token with the node's own
  secret and that the device is on the node's list. It refuses private addresses, the VPN's own network
  and port 25. Bytes are counted per device in the same usage reports as WireGuard.
- **Certificates:** the proxy certificate is self-signed. The node registers its SHA-256 fingerprint, and
  the browser accepts only that exact certificate, so no domain or public CA is needed.
- **No leaks around it:** the browser's PAC has no direct fallback, so if the node is down, pages fail
  instead of going around the VPN. WebRTC is limited to the proxy. `.lyr` sites still go direct through
  the browser's local `.lyr` proxy.
- **Tested:** end to end in the real browser against the real agent proxy code on this machine. A
  correct pin connected and counted the bytes; a wrong pin blocked the page. It has not been tested on a
  real node yet.
- **Not done yet:** proxy traffic over fair use is counted but not slowed (WireGuard peers are).

## 9. API

User routes (Lyr account sign-in):

| Route | Does |
|---|---|
| `GET /vpn` | Pass status, credit, devices, nodes (country, load), usage this month |
| `POST /vpn/pass` | Buy or renew a pass from credit |
| `POST /vpn/devices` | `{ name, publicKey }` → device with its address and the config template |
| `DELETE /vpn/devices/{id}` | Removes the device; it drops off every node within a minute |
| `GET /vpn/devices/{id}/config?node=de-1` | The `.conf` without the private key, which the browser adds |
| `POST /vpn/browser/pair` | `{ pair, name? }` links a Lyr Browser (§8b) |
| `PUT /vpn/pass` | `{ autoRenew }` |

Node routes (HMAC with the node secret, plus a timestamp to block replays):

| Route | Does |
|---|---|
| `POST /vpn/node/join` | `{ code, publicKey }` one-time join code → node ID and secret. The node's address is taken from the request |
| `GET /vpn/node/peers` | Active peers |
| `POST /vpn/node/usage` | Byte counts per peer (WireGuard and browser), load, and the proxy certificate's fingerprint |
| `POST /public/vpn/pair` | `{ pair }` the browser collects its key once (202 until linked) |
| `POST /public/vpn/browser` | `{ userId, deviceId, key }` → nodes with a proxy token each |

Admin routes (super admin):

| Route | Does |
|---|---|
| `GET /admin/vpn` | Nodes, load, top users by bytes, suspended devices |
| `POST /admin/vpn/nodes` | `{ country }` creates a join code for a new node (one use, 24 hours) |
| `DELETE /admin/vpn/nodes/{id}` | Retires a node; its secret stops working |
| `PUT /admin/vpn/users/{userId}` | `{ suspended }` suspends or restores someone's VPN |
| `PUT /admin/vpn/users/{userId}/devices/{id}` | `{ suspended }` suspends or restores one device |

## 10. Table rows (lyrcloud-cloud)

| pk | sk | Holds |
|---|---|---|
| `vpnpass#<userId>` | `pass` | `until`, `autoRenew`, `lapsed`, `suspended` |
| `vpnpay#<userId>` | `<time>#<rand>` | One row per pass bought or renewed (`cents`, `until`, `kind`) |
| `vpndev#<userId>` | `<deviceId>` | `name`, `publicKey`, `ip4`, `ip6`, `createdAt`, `suspended` |
| `vpnkey#<publicKey>` | `key` | Which user a WireGuard key belongs to, so no key is used twice |
| `vpnpeers` | `<deviceId>` | Active peers only: what the nodes download (`publicKey`, `ip4`, `ip6`, `slow`, `userId`) |
| `vpnnode` | `<nodeId>` | `country`, `endpoint`, `publicKey`, `secret`, `lastSeen`, `load`, `retired` |
| `vpnjoin#<sha256(code)>` | `join` | A join code's country and expiry. Only its hash is stored |
| `vpnuse#<userId>` | `<YYYY-MM>` and `<YYYY-MM>#<deviceId>` | Bytes per month, in total and per device |
| `#vpn` | `peers` / `ip` | The peer-list version (nodes skip downloads when it hasn't changed), and the next free address |

The API keeps `vpnpeers` up to date whenever a device, pass or suspension changes, and again in the hourly
run, so a node's poll is one read when nothing changed and one query when something did. Addresses are
never reused; at 65,533 devices the network needs to grow (a second /16).

## 11. Dashboard

Lyrcloud gets a new **VPN** page in the main menu:

- Pass status with a Buy or Renew button (credit packs as on the workspace page).
- Devices, with **Add device**. The browser makes the keys and shows a QR code and a `.conf` download
  once, with links to the official WireGuard apps.
- A country picker that changes the downloaded config.
- Usage this month against fair use.
- For the super admin, a **VPN admin** tab: nodes, load, join codes, suspending devices.

## 12. Build order

1. ✅ `vpn-rules.mjs` and its tests, the `api/vpn` Lambda and `infra/aws/vpn.yml`. The `VpnOn` switch
   starts off.
2. ✅ The node agent and `node-setup.sh` are written; ⏳ they still need testing on a real node in Germany.
   The nftables rules and the agent's `wg`/`nft` calls have not run on a real server yet.
3. The dashboard VPN page, with keys made in the browser and the QR code.
4. Admin pages, then the terms and privacy text.
5. Open in Germany and the USA, then add Finland and Singapore.
6. The Lyr VPN app for Android.
7. Step 2: the restrictive-network mode. The same nodes add Xray (VLESS + Reality) on TCP 443 and
   Hysteria2. Device rows get a `protocols` list, so nothing above has to change.

## 13. Decisions needed

- Price: is $4.99 for 30 days right? Should passes be included in the Scale and Enterprise plans?
- The four first countries in §6.
- Someone must open a Hetzner account in the company's name. Claude can't open one; once it exists,
  Claude can do everything else.
