// Product catalog. Each entry renders /products/<slug>/ and appears in the nav mega-menu; an entry with its own
// `href` (Domains, which has a full page at /domains/) links there instead of getting a product page.
export const productHref = (product) => product.href || `/products/${product.slug}/`;

export const products = [
  {
    slug: 'domains',
    href: '/domains/',
    icon: '🌐',
    name: 'Domains',
    group: 'Domains & DNS',
    tagline: 'Search, register and transfer, with free WHOIS privacy.',
    summary: 'Register or transfer a domain with free WHOIS privacy and Lyrcloud DNS, paid by card or with Lyrpay.',
  },
  {
    slug: 'cdn',
    icon: '⚡',
    name: 'Global CDN',
    group: 'Application services',
    tagline: 'Cache answers. Serve files. Purge in one command.',
    summary: 'Response caching, static files and whole static sites for your edge functions, with cache headers you control and purges from the CLI.',
    features: [
      ['Response caching', 'Answer with <code>Cache-Control: public, max-age=60</code> and repeat requests are served from cache without running your code.'],
      ['Static files & sites', '<code>"assets": "public"</code> serves a folder with content types, ETags and clean URLs. A project can be just a static site.'],
      ['Single-page apps', 'Set <code>"spa": true</code> and unknown routes get <code>index.html</code>.'],
      ['Purge from the CLI', '<code>lyrcloud cache purge</code> clears everything, one path or a prefix. Every deploy starts with a fresh cache.'],
      ['Safe by default', 'Private, cookie-setting, signed-in and Access-protected responses are never cached. <code>x-lyr-cache</code> shows HIT, MISS or BYPASS.'],
      ['Image optimization', 'Resize and convert images to AVIF or WebP from the URL with <a href="/products/images/">Lyrcloud Images</a>.'],
      ['Path routing for your own domain', 'Put your domain on the CDN and send paths like <code>/api/*</code> to your API while the rest comes from your server, cloud app or a private S3 bucket. Single-page apps get <code>index.html</code> for page paths.'],
    ],
    code: `// lyrcloud.json: "assets": "public"
export default {
  async fetch(request) {
    const data = await expensiveLookup();
    return Response.json(data, {
      headers: { 'cache-control': 'public, max-age=300' },
    });
  },
};

// $ lyrcloud cache purge --prefix /blog`,
  },
  {
    slug: 'security',
    icon: '🔒',
    name: 'Application Security',
    group: 'Security',
    tagline: 'Stop attacks before they reach your code.',
    summary: 'Rate limits, IP rules, a firewall for common attacks, bot checks and secure headers for your edge functions, set in lyrcloud.json and enforced before your code runs.',
    features: [
      ['Rate limiting', 'Requests per visitor per path, per 10 s, 1 m, 10 m or 1 h. Over the limit gets 429 with <code>Retry-After</code>.'],
      ['Firewall (WAF)', 'Blocks SQL injection, XSS, path traversal, Log4Shell, command injection and probes for secret files. Start in <code>"log"</code> mode to see what it would catch.'],
      ['Bot checks', '<code>"challenge"</code> asks browsers for a quick proof of work that scripts can’t do. <code>"block"</code> refuses automation tools outright.'],
      ['IP rules', 'Block addresses or ranges, or allow only your own, with CIDR for IPv4 and IPv6.'],
      ['Secure headers & TLS', 'HSTS, nosniff, frame and referrer policies added for you; every address gets HTTPS automatically.'],
      ['Security log', '<code>lyrcloud security log</code> shows what was blocked or logged, by rule, path and IP. Country rules are coming soon.'],
    ],
    code: `// lyrcloud.json
"security": {
  "rateLimits": [{ "path": "/api", "requests": 100, "per": "1m" }],
  "waf": "block",
  "bots": { "mode": "challenge", "paths": ["/login"] },
  "blockIps": ["203.0.113.0/24"],
  "headers": true
}`,
  },
  {
    slug: 'edge-functions',
    icon: '{}',
    name: 'Edge Functions',
    group: 'Developer platform',
    tagline: 'Apps, APIs and cron jobs. Live in seconds.',
    summary: 'Deploy JavaScript apps from the lyrcloud CLI, with encrypted secrets, cron triggers, one-click rollbacks and metrics. Each function runs in its own isolated sandbox and goes live at https://<name>.dev.lyr.',
    features: [
      ['Deploys in seconds', '<code>lyrcloud deploy</code> uploads your project and it’s live in about five seconds. Every deploy is a release you can roll back to.'],
      ['Encrypted secrets', '<code>lyrcloud secrets set API_KEY</code> stores it encrypted, shows it to nobody, and hands it to your code as <code>env.API_KEY</code> within seconds.'],
      ['Cron triggers', 'Add <code>"crons": ["*/15 * * * *"]</code> and export <code>scheduled()</code>: jobs run on time with no server to keep up.'],
      ['One-click rollback', 'The last 10 releases are kept. Put one back from the dashboard or with <code>lyrcloud rollback</code>.'],
      ['Suspend and resume', 'Pause an app and its crons without deleting code, data or secrets.'],
      ['Deploy from CI', 'Per-function deploy tokens: push to GitHub and GitHub Actions ships it with <code>lyrcloud deploy</code>.'],
      ['Metrics and live logs', 'Requests, error rate and p95 time in the dashboard; <code>lyrcloud logs -f</code> streams your <code>console.log</code>.'],
      ['Standard Web APIs', 'Request, Response, URL and fetch: the same code runs in <code>lyrcloud dev</code> and in production.'],
      ['Isolated by design', 'Every function runs in its own sandbox with no access to any other customer’s code or data.'],
      ['Pay for what runs', 'No idle servers: you pay nothing while nobody calls your app. Included in every plan.'],
    ],
    code: `export default {
  async fetch(request, env) {
    const res = await fetch('https://api.example.com/orders', {
      headers: { authorization: \`Bearer \${env.API_KEY}\` }, // a secret
    });
    return Response.json(await res.json());
  },
  async scheduled(controller, env) {   // "crons": ["0 * * * *"]
    console.log('hourly job', controller.cron);
  },
};`,
  },
  {
    slug: 'databases',
    icon: '⛁',
    name: 'SQL Databases',
    group: 'Developer platform',
    tagline: 'Serverless Postgres that costs nothing while idle.',
    summary: 'Postgres-compatible SQL databases that start in a minute, scale on their own and are billed only for the work they do. Query them from Edge Functions, psql or any Postgres library.',
    features: [
      ['Scales to zero', 'No instance sizes, no servers to patch, no idle bill. Each database grows with your traffic and costs nothing while nobody uses it.'],
      ['Postgres-compatible', 'Standard SQL with psql and the Postgres drivers you already use. Built on Amazon Aurora DSQL.'],
      ['Built into Edge Functions', 'Add <code>"databases": { "DB": "my-db" }</code> to lyrcloud.json and query <code>env.DB</code>: no passwords to store.'],
      ['SQL console', 'Run queries and browse results in the dashboard, or with <code>lyrcloud db query</code>.'],
      ['Safe connections', 'psql passwords are signed tokens that expire within an hour, so nothing long-lived can leak.'],
      ['Isolated and durable', 'Every database is its own cluster, encrypted and replicated across three availability zones.'],
      ['Included in every plan', 'Launch: 1 database, 0.5 GB and 250k DPU a month. Scale: 5 databases, 5 GB and 3M DPU. Past that, $14 per million DPU and $0.60 per GB-month from Lyrcloud credit.'],
    ],
    code: `// lyrcloud.json: "databases": { "DB": "shop-db" }
export default {
  async fetch(request, env) {
    const { results } = await env.DB
      .prepare('SELECT id, name, price FROM products WHERE price < $1')
      .bind(50)
      .all();
    return Response.json(results);
  },
};

// $ lyrcloud db create shop-db
// $ lyrcloud db query shop-db "select count(*) from products"`,
  },
  {
    slug: 'queues',
    icon: '⇶',
    name: 'Queues',
    group: 'Developer platform',
    tagline: 'Background jobs for Edge Functions, with nothing idle to pay for.',
    summary: 'Send work from one function and process it in another: emails, webhooks, image resizing, imports. Retries with backoff, delayed jobs and a dead-letter list are built in, and a quiet queue costs nothing.',
    features: [
      ['Two lines to set up', 'Name a producer and a consumer in lyrcloud.json, then <code>await env.JOBS.send(body)</code>. No brokers, pollers or workers to run.'],
      ['Retries with backoff', 'Throw from <code>queue()</code>, or call <code>message.retry()</code>, and the message comes back later. Delays double each time.'],
      ['Dead-letter list', 'Messages that fail every retry are kept for 14 days. Inspect them and replay them from the dashboard or <code>lyrcloud queues replay</code>.'],
      ['Delayed jobs', '<code>send(body, { delaySeconds: 3600 })</code> runs work up to 12 hours later: reminders, follow-ups, cleanups.'],
      ['Nothing is lost', 'Messages sent before a consumer exists, or while it is suspended, wait for it. Delivery is at least once.'],
      ['Works locally', '<code>lyrcloud dev</code> runs your queue handler in-process, with the same retries.'],
      ['Included in every plan', 'Launch: 5 queues and 100k messages a month. Scale: 50 queues and 5M messages. Enterprise: 250 queues and 50M messages.'],
    ],
    code: `// lyrcloud.json:
// "queues": { "producers": { "JOBS": "emails" },
//             "consumers": [{ "queue": "emails", "maxRetries": 3, "retryDelay": 30 }] }
export default {
  async fetch(request, env) {
    await env.JOBS.send({ to: 'ana@example.com', template: 'welcome' });
    return new Response('Thanks for signing up!');
  },
  async queue(batch, env) {
    for (const message of batch.messages) {
      await sendEmail(message.body);   // throw to retry later
    }
  },
};

// $ lyrcloud queues dead emails
// $ lyrcloud queues replay emails`,
  },
  {
    slug: 'email',
    icon: '✉',
    name: 'Email Sending',
    group: 'Developer platform',
    tagline: 'Send email from your own domain with one line of code.',
    summary: 'Receipts, sign-in links and notifications from addresses at your domain, signed with DKIM so they reach the inbox. Send from Edge Functions, the API, the CLI or the dashboard, and pay only for what you send.',
    features: [
      ['Your domain, verified in minutes', 'Add a domain and Lyrcloud gives you three DNS records. On Lyrcloud DNS they are added for you.'],
      ['One line in a function', 'Add <code>"email": "EMAIL"</code> to lyrcloud.json and call <code>env.EMAIL.send({ from, to, subject, html })</code>.'],
      ['Lands in the inbox', 'Every message is DKIM-signed for your domain and sent over infrastructure with a strong reputation.'],
      ['Reputation guard', 'Addresses that bounce or report spam are suppressed automatically, and sending pauses before a problem spreads.'],
      ['Up to 50 recipients a message', 'To, Cc, Bcc and Reply-To, with text and HTML bodies.'],
      ['Included in every plan', 'Launch: 2 domains, 3,000 emails a month. Scale: 10 domains, 50,000 a month. Enterprise: 50 domains, 500,000 a month. Past that, $1 per 1,000 from Lyrcloud credit.'],
    ],
    code: `// lyrcloud.json: "email": "EMAIL"
export default {
  async fetch(request, env) {
    const { email } = await request.json();
    await env.EMAIL.send({
      from: 'Shop <orders@example.com>',
      to: email,
      subject: 'Your order is confirmed',
      html: '<h1>Thanks!</h1><p>It ships tomorrow.</p>',
    });
    return new Response('ok');
  },
};

// $ lyrcloud email add example.com
// $ lyrcloud email send --from hi@example.com --to you@gmail.com --subject Hi --text Hello`,
  },
  {
    slug: 'vectors',
    icon: '⌖',
    name: 'Vector Search',
    group: 'Developer platform',
    tagline: 'Search by meaning and build RAG on your own content.',
    summary: 'Store documents, products or FAQs and find the closest matches by meaning, not keywords. Indexes with a model turn text into embeddings for you, so semantic search and AI answers grounded in your own data take a few lines of code. There are no servers to size and nothing idle to pay for.',
    features: [
      ['Text in, text out', 'Create an index with the <code>titan-embed-v2</code> model and send plain text. Lyrcloud embeds it and keeps the text with each match.'],
      ['Or bring your own vectors', 'Any embedding up to 4,096 dimensions, with cosine or euclidean distance.'],
      ['Filters on metadata', 'Attach strings, numbers, booleans and lists, then filter with <code>$eq</code>, <code>$in</code>, <code>$gte</code>, <code>$and</code> and more.'],
      ['Built for RAG', 'Bind <code>env.VECTORS</code> next to <code>env.AI</code>: query for context, then answer with any model on the AI Gateway.'],
      ['Durable and cheap at rest', 'Vectors live on object storage built for billions of entries, so a big index costs little to keep.'],
      ['Included in every plan', 'Launch: 2 indexes, 200,000 writes and 200,000 queries a month. Scale: 20 indexes, 5M each. Enterprise: 100 indexes, 50M each.'],
    ],
    code: `// lyrcloud.json: "vectors": { "DOCS": "docs" }, "ai": "AI"
export default {
  async fetch(request, env) {
    const question = new URL(request.url).searchParams.get('q');
    const { matches } = await env.DOCS.query(question, { topK: 3 });
    const context = matches.map((m) => m.metadata.text).join('\\n');
    const { response } = await env.AI.run('nova-lite', {
      system: \`Answer only from this:\\n\${context}\`,
      prompt: question,
    });
    return Response.json({ answer: response });
  },
};

// $ lyrcloud vectors create docs --model titan-embed-v2
// $ lyrcloud vectors add docs faq-1 "Refunds take five business days."
// $ lyrcloud vectors query docs "how long is a refund?"`,
  },
  {
    slug: 'realtime',
    icon: '⇄',
    name: 'Realtime',
    group: 'Developer platform',
    tagline: 'Live chat, dashboards and multiplayer over WebSockets.',
    summary: 'Push updates to every open browser the moment something happens: chat messages, order status, live scores, cursors, notifications. Channels, presence and permissions are built in, the client reconnects by itself, and you pay for messages and connected time with nothing idle to run.',
    features: [
      ['Channels with permissions', 'Your function gives each browser a signed token naming the channels it may join and publish to, with wildcards like <code>room-*</code>.'],
      ['Send from anywhere', '<code>env.REALTIME.publish()</code> in a function, <code>rt.publish()</code> in the browser, the API, or <code>lyrcloud realtime publish</code>.'],
      ['Presence', 'See who is in a channel, and get join and leave events with each user’s name or avatar.'],
      ['A client that copes', 'One script tag or <code>lyrcloud/realtime</code>. It reconnects with a fresh token, rejoins its channels and keeps the connection alive.'],
      ['Scales without servers', 'Thousands of connections on managed WebSockets, with no sockets server to size, patch or keep warm.'],
      ['Included in every plan', 'Launch: 100 connections, 500,000 messages a month. Scale: 5,000 and 10M. Enterprise: 50,000 and 100M. Past that, $1.50 per million messages from Lyrcloud credit.'],
    ],
    code: `// lyrcloud.json: "realtime": "REALTIME"
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // The browser asks for a token after your own sign-in
    if (url.pathname === '/realtime-token') {
      return Response.json(await env.REALTIME.token({
        user: 'ana', channels: ['room-*'], publish: true, presence: true,
      }));
    }
    // Something happened: tell everyone in the room
    await env.REALTIME.publish('room-1', { text: 'Order #42 shipped' });
    return new Response('ok');
  },
};

// <script src="https://www.lyrcloud.com/realtime.js"></script>
// const rt = new LyrRealtime({ auth: () => fetch('/realtime-token').then((r) => r.json()) });
// rt.subscribe('room-1', (data, msg) => console.log(msg.from, data));`,
  },
  {
    slug: 'workflows',
    icon: '⤳',
    name: 'Workflows',
    group: 'Developer platform',
    tagline: 'Multi-step jobs that never lose their place.',
    summary: 'Sign-up flows, order fulfilment, billing runs and AI pipelines as plain JavaScript. Each step’s result is saved, steps retry with backoff, and a workflow can sleep for days or wait for a payment or an approval. Nothing runs, and nothing is billed, while it waits.',
    features: [
      ['Steps that remember', 'Wrap work in <code>step.do()</code>. After a sleep, a retry or a crash, finished steps return their saved results and the workflow carries on.'],
      ['Retries with backoff', 'Set a limit, a delay and constant, linear or exponential backoff per step. After the last try, the error reaches your code to handle.'],
      ['Sleep for days', '<code>step.sleep(\'3 days\')</code> or <code>step.sleepUntil(date)</code>, for reminders, trials and follow-ups.'],
      ['Wait for events', '<code>step.waitForEvent()</code> pauses until a webhook, payment or human approval arrives, with a timeout.'],
      ['Every step visible', 'Inputs, results, errors and attempts for every instance in the dashboard and <code>lyrcloud workflows status</code>.'],
      ['Included in every plan', 'Launch: 10 workflows, 20,000 steps a month. Scale: 100 and 2M. Enterprise: 1,000 and 20M. Past that, $2 per 100,000 steps from Lyrcloud credit.'],
    ],
    code: `// lyrcloud.json: "workflows": { "ORDERS": "orders" }, "email": "EMAIL"
export default {
  async fetch(request, env) {
    const run = await env.ORDERS.create({ params: await request.json() });
    return Response.json({ id: run.id });
  },
  workflows: {
    async orders(event, step, env) {
      const order = await step.do('charge card', { retries: { limit: 5, delay: '30 seconds' } },
        () => chargeCard(event.payload));
      await step.sleep('let the warehouse pack it', '2 hours');
      const shipped = await step.waitForEvent('shipped', { type: 'shipped', timeout: '7 days' });
      await step.do('email the customer', () => env.EMAIL.send({
        from: 'Shop <orders@example.com>', to: order.email,
        subject: 'On its way!', text: \`Tracking: \${shipped.payload.tracking}\`,
      }));
      return { tracking: shipped.payload.tracking };
    },
  },
};

// $ lyrcloud workflows event orders <id> shipped --payload '{"tracking":"1Z…"}'`,
  },
  {
    slug: 'images',
    icon: '▣',
    name: 'Images',
    group: 'Developer platform',
    tagline: 'Store an image once. Serve it at any size.',
    summary: 'Upload an image and get URLs for every size you need, as AVIF or WebP for the browsers that take them. Sizes are made the first time they are asked for and then served from the CDN, so you pay for a size once, not for every view.',
    features: [
      ['Any size from the URL', '<code>w=800,h=600,fit=cover</code>, gravity (or <code>auto</code> for the interesting part), quality, format, device pixel ratio, blur, sharpen and rotate. Named sizes too: thumbnail, avatar, small, medium, large.'],
      ['AVIF and WebP automatically', 'One URL; each browser gets the smallest format it can show. Transparent images stay transparent.'],
      ['Pay once per size', 'A size counts as a transform the first time it is made. Every view after that comes from the CDN, free.'],
      ['Private images', 'Mark an image private and it is only served with a signed link that expires.'],
      ['Uploads from anywhere', '<code>env.IMAGES.upload()</code> from a function, a URL to fetch, the CLI, the dashboard, or a one-time form the browser posts straight to storage (up to 20 MB).'],
      ['Included in every plan', 'Launch: 1,000 images and 5,000 transforms a month. Scale: 100,000 and 100,000. Enterprise: 1M and 1M. Past that, $0.50 per 1,000 transforms from Lyrcloud credit.'],
    ],
    code: `// lyrcloud.json: "images": "IMAGES"
export default {
  async fetch(request, env) {
    const image = await env.IMAGES.upload(await request.arrayBuffer(), {
      metadata: { alt: 'A red bike' },
    });
    return Response.json({
      thumbnail: image.urls.thumbnail,             // 200×200, cropped
      hero: image.base + 'w=1600,h=900,fit=cover',  // any size, AVIF or WebP
    });
  },
};

// $ lyrcloud images upload bike.jpg
// $ lyrcloud images url <id> w=400,h=300,fit=cover`,
  },
  {
    slug: 'browser',
    icon: '⧉',
    name: 'Browser Rendering',
    group: 'Developer platform',
    tagline: 'A headless Chrome, one call away.',
    summary: 'Screenshots, PDFs, fully rendered HTML and scraped text from a real Chrome, called from your edge function, the API or the CLI. Invoices and reports as PDFs, social preview images, page monitoring and data extraction, billed by the second with nothing running in between.',
    features: [
      ['Screenshots', 'PNG, JPEG or WebP of a URL or your own HTML: any viewport, the full page, or one element.'],
      ['PDFs', 'Invoices, receipts, tickets and reports from HTML, with paper size, margins, landscape and page ranges.'],
      ['Rendered HTML and scraping', 'The page after its scripts ran, or the text and links matching CSS selectors, as JSON.'],
      ['Safe by design', 'Every render gets a fresh private browser. Pages can load anything public and never an address inside a network.'],
      ['Fonts for the world', 'Latin, Cyrillic, Greek, Chinese, Japanese, Korean, Arabic, Hebrew, Bengali, Devanagari, Thai and emoji out of the box.'],
      ['Included in every plan', 'Launch: 1 browser hour a month. Scale: 20 hours. Enterprise: 200 hours. Billed per second; past that, $0.30 an hour from Lyrcloud credit.'],
    ],
    code: `// lyrcloud.json: "browser": "BROWSER"
export default {
  async fetch(request, env) {
    const order = await request.json();
    const pdf = await env.BROWSER.pdf({
      html: \`<h1>Invoice \${order.id}</h1><p>Total: \${order.total}</p>\`,
      format: 'A4', margin: { top: '1cm', bottom: '1cm' },
    });
    return new Response(pdf, { headers: { 'content-type': 'application/pdf' } });
  },
};

// $ lyrcloud browser screenshot https://example.com -o shot.png
// $ lyrcloud browser scrape https://example.com title=h1 links=a`,
  },
  {
    slug: 'challenge',
    icon: '✓',
    name: 'Bot Challenge',
    group: 'Security',
    tagline: 'Stop bots, not people.',
    summary: 'A privacy-first “I’m human” check for sign-up, login, checkout and contact forms. No pictures to pick and no cookies: the visitor’s browser quietly solves a small puzzle while they type, and your server checks the answer once. A drop-in alternative to CAPTCHAs, with 100,000 checks a month on the free plan.',
    demo: 'lc_zoV0Cd7CBqzpvh-P9M3T',
    features: [
      ['No puzzles for people', 'The widget works in the background, usually finished before the visitor reaches the submit button. Most people only see a green tick.'],
      ['Harder for bots', 'Each answer costs real computing time, so mass sign-ups and credential stuffing get slow and expensive. Automated browsers get harder puzzles.'],
      ['Private by design', 'No cookies, no tracking, no fingerprinting and nothing sold. Puzzles are issued at the edge in milliseconds.'],
      ['Locked to your sites', 'Each sitekey only works on the hosts you list, and each answer passes once, within 10 minutes. Secrets can be rotated at any time.'],
      ['Easy to check', '<code>env.CHALLENGE.verify(token)</code> in a function, or one POST from any server with your secret. Drop-in shape for code written for other CAPTCHAs.'],
      ['Included in every plan', 'Launch: 3 sites, 100,000 checks a month. Scale: 50 sites, 2 million. Enterprise: 500 sites, 20 million. Past that, $0.05 per 1,000 from credit.'],
    ],
    code: `<!-- In your form -->
<script async
  src="https://www.lyrcloud.com/challenge.js">
</script>
<form method="post">
  <input name="email" type="email" />
  <div class="lyr-challenge"
       data-sitekey="lc_…"></div>
  <button>Sign up</button>
</form>

// On your server
const form = await request.formData();
const token = form.get(
  'lyr-challenge-response');
const { success } =
  await env.CHALLENGE.verify(token);

// $ lyrcloud challenge create`,
  },
  {
    slug: 'monitors',
    icon: '◉',
    name: 'Uptime Monitors',
    group: 'Developer platform',
    tagline: 'Know before your customers do.',
    summary: 'Lyrcloud checks your websites and APIs as often as every minute and tells you the moment one goes down, by email, Slack, Discord or any webhook. Every monitor keeps 90 days of uptime and response times, and a public status page keeps your customers informed during an outage.',
    features: [
      ['Checks every minute', 'HTTP and HTTPS checks every 1 to 60 minutes with your choice of status codes, timeouts and redirects. TLS and DNS errors count as failures.'],
      ['Keyword checks', 'Make sure a page says what it should (“Add to cart”) or doesn’t say what it shouldn’t (“Error”), not just that it answered.'],
      ['Alerts without the noise', 'A monitor goes down only after two failed checks in a row. You get one alert when it goes down and one when it comes back, with how long it was down.'],
      ['Email, Slack, Discord, webhooks', 'Alerts go to up to five addresses and any HTTPS webhook. Slack and Discord incoming webhooks work as they are.'],
      ['Public status pages', 'A page at lyrcloud.com/status with 30 days of uptime bars and recent incidents, plus a badge for your README. The checked URLs stay private.'],
      ['Included in every plan', 'Launch: 10 monitors every 5 minutes and a status page. Scale: 50 monitors every minute, 10 pages. Enterprise: 500 monitors, 100 pages.'],
    ],
    code: `# Watch your shop and its checkout
$ lyrcloud monitors add https://shop.example.com \\
    --keyword "Add to cart" --interval 1
✓ Watching https://shop.example.com every 1 min

$ lyrcloud monitors
  ● up    m_6KH5LyvuLCY  100.00%  Shop
  ● down  m_3kZJ7tkAQ-k   98.61%  API
      HTTP 503, expected 200-299

# A public status page for your customers
$ lyrcloud monitors page create acme \\
    --monitors m_6KH5LyvuLCY,m_3kZJ7tkAQ-k
✓ Live at lyrcloud.com/status/?p=acme`,
  },
  {
    slug: 'links',
    icon: '🔗',
    name: 'Links',
    group: 'Developer platform',
    tagline: 'Short links on your own domain.',
    summary: 'Turn long URLs into short, branded links such as go.yourbrand.com/spring, with a QR code for each and click stats by day, country, device and referrer. Change where a link goes at any time, even after it is printed. Redirects are served from the edge in milliseconds, with no cookies and no tracking scripts.',
    features: [
      ['Your own domain', 'Add go.yourbrand.com with two DNS records. The HTTPS certificate is issued and renewed for you.'],
      ['Change it after you print it', 'Point a link somewhere new and every visitor goes there within a minute. Query strings such as UTM tags are passed through.'],
      ['QR codes', 'Every link has a QR code you can download as SVG for posters, menus and packaging.'],
      ['Privacy-friendly stats', 'Clicks by day, country, device and referrer, counted from the CDN’s logs. No cookies, no scripts, no personal data kept.'],
      ['Safe by default', 'Links can’t point to private networks or other shorteners, and abuse reports are acted on quickly.'],
      ['Included in every plan', 'Launch: 1,000 links, 1 domain, 100k clicks a month. Scale: 50,000 links, 10 domains, 5M clicks. Enterprise: 1M links, 100 domains, 50M clicks. Extra clicks are $1 per million.'],
    ],
    code: `# Shorten a link on your own domain
$ lyrcloud links domains add go.acme.com
  CNAME _3f1….go.acme.com  →  _9c2….acm-validations.aws
  CNAME go.acme.com        →  d1x….cloudfront.net

$ lyrcloud links create https://acme.com/sale \\
    --domain go.acme.com --slug spring --qr
✓ https://go.acme.com/spring → https://acme.com/sale

$ lyrcloud links show spring
  1,284 clicks in the last 30 days
  ▁▂▂▃▅▇█▆▄▃▃▂▁▁▂▃▄▅▅▆▇▆▅▄▃▃▂▂▁▁ daily`,
  },
  {
    slug: 'zero-trust',
    icon: '🛡',
    name: 'Zero Trust Access',
    group: 'Security',
    tagline: 'Only the right people get in.',
    summary: 'Put any edge function, or just some of its paths, behind Lyrcloud sign-in with an allow-list of emails and domains. Every decision is logged.',
    features: [
      ['Allow-lists', 'Allow exact emails or whole domains such as <code>@yourcompany.com</code>. You, the owner, always get in.'],
      ['Protect some paths or all', 'Lock <code>/admin</code> and leave the rest public, or protect the whole function.'],
      ['Checked before your code runs', 'Requests without a valid session never reach your function. Forged identity headers are removed.'],
      ['Identity in your code', 'Your function reads the signed-in email from the <code>lyr-access-email</code> header.'],
      ['Audit log', '<code>lyrcloud access log</code> shows every sign-in, allowed or refused, with time, path and IP. Kept 90 days.'],
      ['Device posture & tunnels', 'Coming soon.'],
    ],
    code: `// lyrcloud.json
{
  "name": "team-dashboard",
  "main": "index.js",
  "access": {
    "allow": ["ada@example.com", "@yourcompany.com"],
    "paths": ["/admin"]
  }
}`,
  },
  {
    slug: 'ai',
    icon: '🤖',
    name: 'AI Gateway & Inference',
    group: 'Developer platform',
    tagline: 'Call AI models from your functions with one line.',
    summary: 'env.AI gives your edge functions chat models and embeddings, with fallbacks, response caching, per-plan limits and usage by model. Models run on Amazon Bedrock.',
    features: [
      ['One line to a model', '<code>env.AI.run(model, { prompt })</code> or a full conversation with <code>messages</code> and <code>system</code>.'],
      ['Fallbacks', 'Pass <code>{ fallback: \'nova-lite\' }</code> and the gateway tries the next model when one is busy or unavailable.'],
      ['Response caching', 'Pass <code>{ cache: 3600 }</code> and identical requests are answered from cache, free and in milliseconds.'],
      ['Embeddings', '<code>env.AI.embed(texts)</code> returns Titan vectors in 256, 512 or 1024 dimensions.'],
      ['Usage by model', '<code>lyrcloud ai usage</code> shows requests and tokens per model, against your plan’s monthly budget.'],
      ['Guardrails & vector search', 'Coming soon.'],
    ],
    code: `// lyrcloud.json: "ai": "AI"
export default {
  async fetch(request, env) {
    const { response } = await env.AI.run('claude-haiku-4.5', {
      prompt: 'Summarize edge computing in one line.',
      max_tokens: 100,
    }, { cache: 3600, fallback: 'nova-lite' });
    return new Response(response);
  },
};`,
  },
  {
    slug: 'storage',
    icon: '▣',
    name: 'Storage & Databases',
    group: 'Developer platform',
    tagline: 'Keys and files, right beside your code.',
    summary: 'Key-value namespaces and file buckets your edge functions use through env, managed from the lyrcloud CLI. Each account’s data is kept apart.',
    features: [
      ['Key-value store', '<code>env.CACHE.get/put/list/delete</code> for config, sessions and counters, with optional expiry and metadata.'],
      ['File buckets', '<code>env.FILES.put/get/list/delete</code> for uploads and assets, up to 4 MB per file, with content types kept.'],
      ['From the CLI', '<code>lyrcloud kv</code> and <code>lyrcloud bucket</code> read, write and list your data without writing code.'],
      ['Works offline', '<code>lyrcloud dev</code> keeps the same data in <code>.lyrcloud/</code> in your project, so local and live code match.'],
      ['Private by default', 'Each function gets a signed token that only opens its owner’s data. Files are encrypted at rest.'],
      ['Serverless SQL', 'Coming soon: SQL databases for your functions.'],
    ],
    code: `// lyrcloud.json: "kv": { "CACHE": "cache" }, "buckets": { "FILES": "uploads" }
export default {
  async fetch(request, env) {
    const visits = Number(await env.CACHE.get('visits') ?? 0) + 1;
    await env.CACHE.put('visits', String(visits));
    const logo = await env.FILES.get('logo.svg');
    return new Response(\`Visit #\${visits}\`);
  },
};`,
  },
];
