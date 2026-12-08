# lyrcloud

The Lyrcloud CLI. Write a `fetch` handler, try it locally, and deploy it to `https://<name>.dev.lyr`.

```bash
npm install -g lyrcloud
lyrcloud login
lyrcloud init hello-edge
cd hello-edge
lyrcloud dev       # http://localhost:8787
lyrcloud deploy    # https://hello-edge.dev.lyr
```

Requires Node.js 22 or newer. No dependencies.

## Your function

```js
export default {
  async fetch(request, env, ctx) {
    return new Response(`${env.GREETING} from ${new URL(request.url).hostname}`);
  },
};
```

- `request` is a standard `Request`. `request.geo.ip` is the visitor's IP address.
- `env` holds the `vars` from `lyrcloud.json`.
- `ctx.waitUntil(promise)` finishes work after the response is ready.
- Return a standard `Response`.

## Storage

Name KV namespaces and buckets in `lyrcloud.json`; they appear on `env`:

```json
{ "kv": { "CACHE": "cache" }, "buckets": { "FILES": "uploads" } }
```

```js
await env.CACHE.put('visits', '1', { expirationTtl: 3600, metadata: { by: 'me' } });
await env.CACHE.get('visits');              // "1"  (or 'json', 'arrayBuffer', 'stream')
await env.CACHE.list({ prefix: 'user:' });  // { keys, list_complete, cursor }

await env.FILES.put('a.txt', 'hello', { httpMetadata: { contentType: 'text/plain' } });
const file = await env.FILES.get('a.txt');  // .text() .json() .arrayBuffer() .body
await env.FILES.list({ prefix: 'notes/' }); // { objects, truncated, cursor }
```

Values can be up to 256 KB and files up to 4 MB. `lyrcloud dev` keeps the data in `.lyrcloud/storage/`. From the terminal: `lyrcloud kv list|get|put|delete <ns>`, `lyrcloud bucket list|put|get|delete <bucket>`, and `lyrcloud storage`.

## AI

Add `"ai": "AI"` to `lyrcloud.json`:

```js
const { response, usage } = await env.AI.run('nova-lite', { prompt: 'Hi', max_tokens: 200 });
await env.AI.run('claude-sonnet-4.6', { system, messages }, { cache: 3600, fallback: 'nova-lite' });
const { data } = await env.AI.embed(['text one', 'text two'], { dimensions: 256 });
```

`lyrcloud ai models` lists the models your plan includes, `lyrcloud ai run "prompt"` asks one, and `lyrcloud ai usage` shows this month's tokens. In `lyrcloud dev`, AI calls go to the real gateway on your account.

## Access

Put a function, or some paths, behind Lyrcloud sign-in:

```json
"access": { "allow": ["ada@example.com", "@yourcompany.com"], "paths": ["/admin"] }
```

Visitors sign in at www.lyrcloud.com and only the emails and domains you list (and you) get through. Your code reads `request.headers.get('lyr-access-email')`. `/__lyrcloud/logout` signs out. `lyrcloud access log` shows every decision. In `lyrcloud dev`, protected paths act as if `LYRCLOUD_DEV_EMAIL` (or `dev@localhost`) signed in.

## Security

```json
"security": {
  "rateLimits": [{ "path": "/api", "requests": 100, "per": "1m" }],
  "waf": "block",
  "bots": { "mode": "challenge", "paths": ["/login"] },
  "blockIps": ["203.0.113.0/24"],
  "headers": true
}
```

Rules run before your function: rate limits per visitor IP (`10s`, `1m`, `10m`, `1h`), IP block and allow lists (CIDR), a firewall for common attacks (`"log"` only records), bot checks (`"challenge"` for browsers, `"block"` for automation tools) and secure response headers. `lyrcloud security log` shows what was stopped. `lyrcloud dev` doesn't apply these rules.

## Caching and static sites

Answer with `Cache-Control: public, max-age=300` (or `s-maxage`) and Lyrcloud serves repeat requests from cache; `x-lyr-cache` says HIT, MISS or BYPASS. Private, cookie-setting, signed-in and Access-protected responses are never cached, and each deploy starts fresh. `lyrcloud cache purge [--path /p | --prefix /blog]` clears it.

`"assets": "public"` (or `{ "dir": "public", "spa": true, "maxAge": 3600 }`) serves that folder before your code runs, with content types and ETags. Without `main`, the project is a static site: `lyrcloud init my-site --static`.

## Secrets, crons, releases

Secrets are like `vars`, but encrypted and never shown again: `lyrcloud secrets set STRIPE_KEY` (or pipe the value in). They reach your code as `env.STRIPE_KEY`, and running copies pick up a change within seconds without a redeploy.

Cron triggers run your `scheduled` handler on a schedule (UTC):

```js
export default {
  fetch: () => new Response('ok'),
  async scheduled(controller, env, ctx) {
    console.log('cron', controller.cron);
  },
};
```

```json
{ "crons": ["*/15 * * * *", "0 9 * * 1-5"] }
```

Launch allows 2 per function, every 5 minutes at most; Scale and Enterprise allow 10 and 20, down to every minute.

Every deploy is a release (`lyrcloud deploy --message "…"` labels it). `lyrcloud releases` lists the last 10, `lyrcloud rollback [version]` puts one back. `lyrcloud suspend` stops a function answering (503) and pauses its crons until `lyrcloud resume`. `lyrcloud status` and `lyrcloud metrics` show how it's doing.

## Databases

Serverless Postgres (Aurora DSQL): nothing to run, nothing to pay while idle.

```sh
lyrcloud db create shop-db
lyrcloud db query shop-db "select now()"
lyrcloud db connect shop-db        # host, user and a 1-hour password for psql
```

Bind it in lyrcloud.json with `"databases": { "DB": "shop-db" }`:

```js
const { results } = await env.DB.prepare('SELECT * FROM products WHERE price < $1').bind(50).all();
const product = await env.DB.prepare('SELECT * FROM products WHERE id = $1').bind(id).first();
await env.DB.prepare('INSERT INTO products (name, price) VALUES ($1, $2)').bind('Mug', 12).run();
```

`lyrcloud dev` uses the real database. Launch includes 1 database (0.5 GB, 250k DPU a month), Scale 5 (5 GB, 3M DPU); past that, usage comes from Lyrcloud credit.

## Queues

Background jobs without running anything: one function sends, another consumes, with delays, retries and a dead-letter list.

```json
{ "queues": { "producers": { "JOBS": "jobs" }, "consumers": [{ "queue": "jobs", "maxRetries": 3, "retryDelay": 30 }] } }
```

```js
export default {
  async fetch(request, env) {
    await env.JOBS.send({ email: 'ana@example.com', template: 'welcome' });
    await env.JOBS.send({ remind: 42 }, { delaySeconds: 3600 });   // up to 12 hours
    return new Response('queued');
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      try {
        await sendEmail(message.body);
        message.ack();
      } catch {
        message.retry({ delaySeconds: 60 });
      }
    }
  },
};
```

Returning from `queue()` acknowledges every message; throwing retries the ones not yet acknowledged. After `maxRetries` (default 3; `retryDelay` doubles each time) a message goes to the dead-letter list, kept 14 days: `lyrcloud queues dead jobs`, then `lyrcloud queues replay jobs`. Messages sent while no function consumes the queue, or while the consumer is suspended, wait for it (4 days). Delivery is at least once, so make handlers safe to run twice. In `lyrcloud dev`, queues the project consumes run locally.

Launch includes 5 queues and 100k messages a month, Scale 50 and 5M, Enterprise 250 and 50M.

## Vector search

Semantic search and RAG: store text (or your own vectors) and find the closest matches. Indexes created with a model embed text for you through the AI Gateway.

```sh
lyrcloud vectors create docs --model titan-embed-v2
lyrcloud vectors add docs faq-1 "Refunds are processed within 5 days" --metadata '{"lang":"en"}'
lyrcloud vectors query docs "how long do refunds take?"
```

Add `"vectors": { "VECTORS": "docs" }` to lyrcloud.json:

```js
await env.VECTORS.upsert([{ id: 'faq-1', text: 'Refunds are processed within 5 days', metadata: { lang: 'en' } }]);
const { matches } = await env.VECTORS.query(question, { topK: 3, filter: { lang: 'en' } });
const context = matches.map((m) => m.metadata.text).join('\n');
const { response } = await env.AI.run('nova-lite', { system: `Answer from this:\n${context}`, prompt: question });
```

Bring your own vectors with `--dimensions 768` instead of `--model`, then upsert `{ id, values: [...] }` and query with an array. Launch includes 2 indexes and 200k writes and 200k queries a month, Scale 20 and 5M, Enterprise 100 and 50M. Embedding text counts toward your AI Gateway allowance.

## Email

Send email from your own domain: receipts, sign-in links, notifications.

```sh
lyrcloud email add example.com      # prints the DKIM records (added for you if the domain is on Lyrcloud DNS)
lyrcloud email status example.com   # "verified" once SES sees them, usually within minutes
```

Add `"email": "EMAIL"` to lyrcloud.json:

```js
await env.EMAIL.send({
  from: 'Shop <orders@example.com>',
  to: 'ana@example.com',
  subject: 'Your order',
  text: 'Thanks! It ships tomorrow.',
  html: '<p>Thanks! It ships <b>tomorrow</b>.</p>',
});
```

Up to 50 recipients a message (`to`, `cc`, `bcc`). Launch includes 3,000 emails a month (200 a day), Scale 50,000 (10,000 a day), Enterprise 500,000; past the monthly allowance it's $1 per 1,000 from Lyrcloud credit. Addresses that bounce or complain are suppressed, and sending pauses if more than 5% of a month's emails bounce or 0.3% are marked as spam. In `lyrcloud dev`, emails are really sent.

## Workflows

Durable multi-step jobs: sign-up flows, order fulfilment, billing runs, AI pipelines. Add `"workflows": { "ORDERS": "orders" }` to lyrcloud.json. This function then runs the workflow, and `env.ORDERS` starts it:

```js
export default {
  async fetch(request, env) {
    const run = await env.ORDERS.create({ params: { orderId: 42 } });   // or { id: 'order-42', params }
    return Response.json({ id: run.id });
  },
  workflows: {
    async orders(event, step, env) {
      const order = await step.do('load order', async () => getOrder(event.payload.orderId));
      await step.do('charge card', { retries: { limit: 5, delay: '30 seconds', backoff: 'exponential' } }, async () => charge(order));
      await step.sleep('wait for the warehouse', '2 hours');
      const shipped = await step.waitForEvent('shipped', { type: 'shipped', timeout: '7 days' });
      await step.do('email the customer', async () => env.EMAIL.send({ /* … */ }));
      return { tracking: shipped.payload.tracking };
    },
  },
};
```

Each step's result is saved. When a workflow sleeps, waits, retries a step or crashes, it stops, and nothing runs (or costs) in the meantime. When it's time, the function runs it again from the top: finished steps return their saved results instantly, so it carries on where it left off. Keep side effects inside `step.do`, and give steps names that don't depend on time or randomness. A step that keeps failing throws into your code after its last retry (catch it to handle it); throw an error named `NonRetryableError` to fail at once. Each step must finish within about 20 seconds; split longer work into more steps.

Send events with `env.ORDERS.get(id).sendEvent({ type: 'shipped', payload })`, the API, or `lyrcloud workflows event orders <id> shipped --payload '{}'`. Watch instances with `lyrcloud workflows status orders <id>` or in the dashboard. Under `lyrcloud dev`, workflows run locally in memory with real timers.

Launch includes 10 workflows and 20,000 steps a month, Scale 100 and 2M, Enterprise 1,000 and 20M. Past that it's $2 per 100,000 steps from Lyrcloud credit. Each attempt of each step (and each sleep and wait) counts as a step. Finished instances are kept for 30 days.

## Realtime

WebSocket channels for chat, live dashboards, notifications and multiplayer. Add `"realtime": "REALTIME"` to lyrcloud.json. Your function hands each browser a short-lived token that says which channels it may join and publish to:

```js
// GET /realtime-token: who the user is comes from your own sign-in
const { url, token } = await env.REALTIME.token({ user: 'ana', channels: ['room-*'], publish: true, presence: true, info: { name: 'Ana' } });
return Response.json({ url, token });

// Anywhere in your function: send to everyone in a channel
await env.REALTIME.publish('room-1', { text: 'Order shipped' });   // -> { delivered }
await env.REALTIME.presence('room-1');                             // -> { connections, members }
```

In the browser (or Node 22+, `import { LyrRealtime } from 'lyrcloud/realtime'`):

```html
<script src="https://www.lyrcloud.com/realtime.js"></script>
<script>
  const rt = new LyrRealtime({ auth: () => fetch('/realtime-token').then((r) => r.json()) });
  rt.subscribe('room-1', (data, message) => console.log(message.from, data));
  rt.on('join', (e) => console.log(e.user, 'joined'));
  rt.publish('room-1', { text: 'Hi!' }).then(({ delivered }) => console.log('sent to', delivered));
</script>
```

The client reconnects by itself with a fresh token, joins its channels again and keeps the connection alive. Try it from a terminal: `lyrcloud realtime listen room-1` in one, `lyrcloud realtime publish room-1 hello` in another. Launch includes 100 open connections, 500,000 messages and 1M connection-minutes a month; Scale 5,000, 10M and 20M; Enterprise 50,000, 100M and 200M. Past that, $1.50 per million messages and $0.50 per million connection-minutes from Lyrcloud credit. Each frame delivered to each connection is one message; keep-alives are free.

## Images

Store an image once and serve it at any size, in AVIF or WebP when the browser takes them, from a CDN. Add `"images": "IMAGES"` to lyrcloud.json:

```js
const image = await env.IMAGES.upload(await request.arrayBuffer(), { metadata: { alt: 'A red bike' } });
// or: await env.IMAGES.upload('https://example.com/bike.jpg')
image.urls.thumbnail;                     // https://<images CDN>/i/<account>/<id>/thumbnail
`${image.base}w=800,h=600,fit=cover`;     // any size: w, h, fit, g (gravity, or auto), q, f, dpr, blur, sharpen, rotate

// Big files straight from the browser (up to 20 MB): hand it a one-time form
const { id, uploadURL, fields } = await env.IMAGES.directUpload();
// Private images need a signed link
const { url } = await env.IMAGES.signedUrl(id, { variant: 'small', expiresIn: 3600 });
```

Named sizes are `public`, `large`, `medium`, `small`, `thumbnail` and `avatar`. From a terminal: `lyrcloud images upload photo.jpg`, `lyrcloud images url <id> w=400`. Launch includes 1,000 images and 5,000 transforms a month; Scale 100,000 and 100,000; Enterprise 1M and 1M. Only the first time a size is made counts: after that it comes from the CDN for free. Past the plan, $0.50 per 1,000 transforms from Lyrcloud credit; with no credit left, new sizes fall back to `public`.

## Browser rendering

A headless Chrome for screenshots, PDFs (invoices, reports, tickets), link previews and scraping. Add `"browser": "BROWSER"` to lyrcloud.json:

```js
const pdf = await env.BROWSER.pdf({ html: invoiceHtml, format: 'A4', margin: { top: '1cm', bottom: '1cm' } });
return new Response(pdf, { headers: { 'content-type': 'application/pdf' } });

const png = await env.BROWSER.screenshot({ url: 'https://example.com', viewport: { width: 1200, height: 630 } });
const html = await env.BROWSER.content({ url: 'https://example.com', waitUntil: 'networkidle0' });
const { prices } = await env.BROWSER.scrape({ url: 'https://example.com/shop', selectors: { prices: '.price' } });
```

Every call takes `url` or `html`, plus `viewport`, `waitUntil`, `waitForSelector`, `timeout` (up to 20 s), `userAgent`, `headers` and `emulateMedia`. Screenshots take `type` (png, jpeg, webp), `quality`, `fullPage`, `selector` and `omitBackground`; PDFs take `format`, `landscape`, `margin`, `scale`, `printBackground` and `pageRanges`. Results can be up to 4 MB. Pages can load anything public but never addresses inside a network.

From a terminal: `lyrcloud browser screenshot https://example.com -o shot.png`, `lyrcloud browser pdf invoice.html`, `lyrcloud browser scrape https://example.com title=h1`. Launch includes 1 browser hour a month, Scale 20 and Enterprise 200, billed per second with at least one second per render. Past that, $0.30 an hour from Lyrcloud credit.

## Bot challenge

A privacy-first "I'm human" check for sign-up, login and contact forms, in place of a CAPTCHA. Visitors don't pick pictures: their browser solves a small proof-of-work puzzle (about a second on a phone, longer for bots and automation tools). No cookies and no tracking. Make a site:

```sh
lyrcloud challenge create --name Shop --hosts shop.example.com --difficulty normal
```

That prints a public **sitekey** and a **secret** (shown once). Put the widget in your form:

```html
<script src="https://www.lyrcloud.com/challenge.js" async defer></script>
<form method="post" action="/signup">
  <div class="lyr-challenge" data-sitekey="lc_…"></div>
</form>
```

The form then posts `lyr-challenge-response`. Check it on your server before you trust the form. From a function, add `"challenge": "CHALLENGE"` to lyrcloud.json (no secret needed for your own sites):

```js
const form = await request.formData();
const { success, hostname } = await env.CHALLENGE.verify(form.get('lyr-challenge-response'));
if (!success) return new Response('Please try again', { status: 400 });
```

From any other server, `POST https://d2h5lrq5vx7ndf.cloudfront.net/v1/verify` with `secret` and `response` (form or JSON). It answers `{ success, error-codes, challenge_ts, hostname }`. Each token passes once, within 10 minutes. Widget options: `data-theme` (auto, light, dark), `data-size` (normal, compact, invisible), `data-start` (auto, focus, click) and `data-callback`, or `LyrChallenge.render(el, { sitekey })` from script.

Launch includes 3 sites and 100,000 verifications a month, Scale 50 and 2 million, Enterprise 500 and 20 million. Past that, $0.05 per 1,000 from Lyrcloud credit.

## Uptime monitors

Watch your websites and APIs and get told when one goes down:

```sh
lyrcloud monitors add https://shop.example.com --interval 1 --keyword "Add to cart" --webhook https://hooks.slack.com/services/…
lyrcloud monitors                          # status, 24 h uptime and response time
lyrcloud monitors show m_… --range 30d     # hourly history and outages
lyrcloud monitors test https://api.example.com/health
lyrcloud monitors page create acme --monitors m_…,m_… --title "Acme status"
```

Checks run every 1 to 60 minutes with `--expect` status codes (`200-299` by default; redirects are followed unless you expect them), `--keyword` (add `--absent` for text that must not appear), `--method GET|HEAD` and `--timeout` up to 15 s. A monitor goes down after 2 failed checks in a row. You get one alert when it goes down and one when it comes back, by email (`--emails`, your account email by default) and webhook (`--webhook`; Slack and Discord incoming webhooks work as they are). Status pages live at `https://www.lyrcloud.com/status/?p=<slug>` and never show the checked URLs.

Launch includes 10 monitors checked every 5 minutes and 1 status page, Scale 50 monitors every minute and 10 pages, Enterprise 500 and 100.

## Short links

Short, branded links with QR codes and click stats. Redirects are served from the edge; clicks are counted from the CDN's logs, with no cookies or scripts.

```sh
lyrcloud links create https://shop.example.com/sale --slug spring --qr
lyrcloud links                          # every link and its clicks
lyrcloud links show spring --days 30    # by day, country, device and referrer
lyrcloud links update spring --to https://shop.example.com/summer
lyrcloud links domains add go.example.com   # then add the two CNAME records it shows
lyrcloud links create https://example.com --domain go.example.com --slug hi
```

Launch includes 1,000 links, 1 domain and 100k clicks a month, Scale 50,000 links, 10 domains and 5M clicks, Enterprise 1M links, 100 domains and 50M clicks. Extra clicks are $1 per million from your credit.

## Sites security

Your domains on Lyrcloud Sites are guarded at the edge by Lyr Shield and your own IP and bot rules. See what was stopped, and who tried:

```sh
lyrcloud sites                                  # your sites, CDN and Lyr Shield status
lyrcloud sites security shop.example --range 24h   # blocked requests: why, top IPs, latest
lyrcloud sites block shop.example 203.0.113.9   # add an address (or CIDR) to the block list
lyrcloud sites security shop.example --alerts off  # stop the attack emails for this site
lyrcloud sites attack shop.example on            # Under Attack mode: browsers pass a short check first
lyrcloud sites dmarc shop.example --policy none  # DMARC record with reports sent to Lyrcloud
lyrcloud sites dmarc shop.example --range 30d    # who sends email as you; SPF, DKIM and DMARC pass rates
lyrcloud sites backups shop.example              # nightly restore points (7 days on Launch, 30 on Scale, + 12 months on Enterprise)
lyrcloud sites backups shop.example 2026-12-07   # what restoring that night would change; --zone-file prints a BIND zone file
lyrcloud sites restore shop.example 2026-12-07   # put the DNS records back as they were (--rules: security rules too)
lyrcloud email-check any-domain.com              # grade any domain's email security (no sign-in needed)
lyrcloud audit                                   # who changed what on your sites, domains, functions and account, and from where
```

Under Attack mode makes every visitor's browser solve a short proof-of-work at the edge (a few seconds, once a day) before the site loads. Bots and floods that can't run JavaScript never reach your origin. API clients and webhooks that aren't browsers can't pass either, so turn it off when the attack is over.

When Lyr Shield blocks a burst of attacks on a site (25 or more in 15 minutes), the owner gets an email, at most once a day. The same events are in the dashboard under the site's **Security events**.

## Backups

Every night Lyrcloud keeps a restore point of your account: key-value data, short links, uptime monitors and status pages, Edge Function settings and the files in your storage buckets. Your plan decides how far back you can go (7 days on Launch, 30 on Scale, 30 days plus 12 months on Enterprise), and your last 5 manual backups are kept too.

```sh
lyrcloud backups                                 # restore points, newest first
lyrcloud backups now                             # back up right away (every 10 minutes at most)
lyrcloud backups show 2026-12-07                 # what that night holds
lyrcloud backups restore 2026-12-07 kv:cache     # the namespace becomes exactly what it was
lyrcloud backups restore 2026-12-07 links        # deleted or changed links come back; newer ones stay
lyrcloud backups restore 2026-12-07 files:photos # files deleted or changed since come back
lyrcloud backups download 2026-12-07             # all of it as JSON
```

Sites have their own restore points for DNS records and security rules: `lyrcloud sites backups <domain>`.

## Deploying from CI

Make a deploy token for one function and keep it as a CI secret:

```sh
lyrcloud tokens create --label "GitHub Actions"
```

```yaml
# .github/workflows/deploy.yml
on: { push: { branches: [main] } }
jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 22 }
      - run: npx lyrcloud@latest deploy --message "${{ github.sha }}"
        env: { LYRCLOUD_TOKEN: "${{ secrets.LYRCLOUD_TOKEN }}" }
```

A token can deploy, roll back, and read status, releases and logs of its function, and nothing else. `lyrcloud tokens list` shows when each was last used; `lyrcloud tokens revoke <id>` stops one.

## lyrcloud.json

```json
{
  "name": "hello-edge",
  "main": "index.js",
  "vars": { "GREETING": "Hello" },
  "kv": { "CACHE": "cache" },
  "buckets": { "FILES": "uploads" },
  "ai": "AI",
  "access": { "allow": ["@yourcompany.com"], "paths": ["/admin"] },
  "crons": ["0 * * * *"],
  "databases": { "DB": "shop-db" },
  "queues": { "producers": { "JOBS": "jobs" }, "consumers": ["jobs"] },
  "email": "EMAIL",
  "vectors": { "VECTORS": "docs" },
  "realtime": "REALTIME",
  "workflows": { "ORDERS": "orders" },
  "images": "IMAGES",
  "browser": "BROWSER",
  "challenge": "CHALLENGE",
  "exclude": ["fixtures"]
}
```

`deploy` uploads the project folder plus the packages listed under `dependencies` in `package.json`. It never uploads `node_modules` dev packages, `.git` or `.env`. Uploads can be up to 4 MB zipped.

## Commands

| Command | What it does |
|---|---|
| `lyrcloud login [--email]` | Sign in in the browser (or with email and password) |
| `lyrcloud logout` / `whoami` | Sign out / show who you're signed in as |
| `lyrcloud init <name>` | Create a project in `./<name>` |
| `lyrcloud dev [--port 8787]` | Run locally with the production runtime, reloading on edits |
| `lyrcloud deploy [--name x]` | Deploy and print the address |
| `lyrcloud list` | Your functions |
| `lyrcloud logs [name] [-f] [--since 2h]` | Recent logs; `-f` follows |
| `lyrcloud delete [name] [--yes]` | Take a function offline and free its name |
| `lyrcloud status [name]` | Status, release, crons, secrets and bindings |
| `lyrcloud secrets list\|set\|unset` | Encrypted values for `env` |
| `lyrcloud releases` / `rollback [v]` | The last 10 deploys / put one back |
| `lyrcloud suspend` / `resume` | Pause a function and its crons / start again |
| `lyrcloud metrics [--range 24h]` | Requests, errors, p50 and p95 duration |
| `lyrcloud db list\|create\|query\|connect\|delete` | Serverless Postgres databases |
| `lyrcloud queues list\|create\|send\|dead\|replay\|purge\|delete` | Queues for background jobs |
| `lyrcloud vectors list\|create\|add\|import\|query\|delete` | Vector indexes for semantic search and RAG |
| `lyrcloud email list\|add\|status\|remove\|send` | Send email from your own domains |
| `lyrcloud realtime [status]\|publish\|listen\|who\|token\|disconnect` | WebSocket channels: send, watch and see who's online |
| `lyrcloud workflows [list]\|runs\|start\|status\|event\|terminate\|resume\|delete` | Durable multi-step workflows and their instances |
| `lyrcloud images [list]\|upload\|show\|url\|private\|public\|delete` | Upload images and get links at any size |
| `lyrcloud browser [status]\|screenshot\|pdf\|html\|scrape` | Screenshots, PDFs, rendered HTML and scraping from a headless Chrome |
| `lyrcloud challenge [list]\|create\|update\|rotate\|snippet\|verify\|delete` | Bot challenge sites for your forms: keys, secrets and verifications |
| `lyrcloud monitors [list]\|add\|show\|update\|pause\|resume\|test\|incidents\|delete\|pages\|page` | Uptime monitors, alerts and public status pages |
| `lyrcloud links [list]\|create\|show\|qr\|update\|delete\|domains` | Short links on the shared domain or yours, QR codes and click stats |
| `lyrcloud tokens list\|create\|revoke` | Deploy tokens for CI (`LYRCLOUD_TOKEN`) |

## .lyr addresses

`.dev.lyr` is part of Lyrcloud's own `.lyr` namespace. It opens on devices that use Lyr DNS and trust the Lyr Root CA. See https://www.lyrcloud.com/lyr/ for setup.

Sign-in is stored in `~/.config/lyrcloud/credentials.json`, readable only by you. Set `LYRCLOUD_API_URL` to use a different API.
