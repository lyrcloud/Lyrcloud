#!/usr/bin/env node
// The Lyrcloud CLI: build and deploy edge functions to https://<name>.dev.lyr.
import { fork } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, watch, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ApiError, api } from '../lib/api.mjs';
import { AuthError, browserLogin, decodeJwt, passwordLogin, revoke } from '../lib/auth.mjs';
import { CHALLENGE_URL, SITES_API_URL, credentialsPath, deleteCredentials, DOCS_URL, FUNCTIONS_DOMAIN, LYR_SETUP_URL, readCredentials } from '../lib/config.mjs';
import { CONFIG_FILE, collectFiles, loadProject, nameError, ProjectError, projectSize } from '../lib/project.mjs';
import { ask, bold, cyan, dim, fail, formatBytes, green, ok, red, relativeTime, table, warn, yellow } from '../lib/ui.mjs';
import { createZip } from '../lib/zip.mjs';
import { LyrRealtime } from '../lib/realtime-client.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(readFileSync(path.join(here, '..', 'package.json'), 'utf8'));
const MAX_ZIP = 4 * 1024 * 1024;

const HELP = `${bold('lyrcloud')} ${dim(`v${version}`)} — deploy edge functions to https://<name>.${FUNCTIONS_DOMAIN}

${bold('Usage')}
  lyrcloud <command> [options]

${bold('Commands')}
  login [--email]          Sign in (opens your browser; --email for email and password)
  logout                   Sign out on this computer
  whoami                   Show who you're signed in as
  init <name> [--static]   Create a new project in ./<name> (--static: a static site)
  dev [--port 8787]        Run the project locally, reloading on changes
  deploy [--name <name>]   Upload the project and make it live
  list                     List your functions
  logs [name] [-f] [--since 15m]   Show recent logs (-f keeps following)
  delete [name] [--yes]    Take a function down and free its name
  status [name]            Status, address, releases, crons and secrets of one function

${bold('Apps')}
  secrets list [name]              Secret names (values are never shown)
  secrets set <KEY> [value] [--name n]   Set a secret (reads stdin when no value is given)
  secrets unset <KEY> [--name n]   Remove a secret
  releases [name]                  The last 10 deploys
  rollback [version] [--name n]    Put an earlier release live again (the previous one by default)
  suspend [name] / resume [name]   Pause a function (and its crons) and start it again
  metrics [name] [--range 24h]     Requests, errors and duration (1h, 24h or 7d)

${bold('Databases')} ${dim('(serverless Postgres)')}
  db list                          Your databases, plan quota and this month's use
  db create <name>                 Make a database (ready in about a minute)
  db query <name> "<sql>" [--file f.sql]   Run SQL and print the rows
  db connect <name>                Connection details and a psql command (password lasts 1 hour)
  db resume                        Pay what's owed from credit and start paused databases
  db delete <name> [--yes]         Delete a database and all its data

${bold('Queues')} ${dim('(background jobs)')}
  queues list                      Your queues, consumers, dead letters and this month's messages
  queues create <name>             Make a queue (deploys also make the ones lyrcloud.json names)
  queues send <name> <json|text> [--delay s]   Send a message (JSON if it parses, else text)
  queues dead <name>               Messages that failed every retry
  queues replay <name>             Send the dead letters again
  queues purge <name> [--yes]      Drop the dead letters
  queues delete <name> [--yes]     Delete a queue no function consumes

${bold('Vectors')} ${dim('(semantic search and RAG)')}
  vectors list                     Your indexes and this month's writes and queries
  vectors create <name> --model titan-embed-v2   An index that embeds text for you (or --dimensions n)
  vectors add <name> <id> <text|json-array> [--metadata '{}']   Store one item
  vectors import <name> --file items.jsonl   Store many ({ id, text | values, metadata } per line)
  vectors query <name> <text|json-array> [--top-k 5] [--filter '{}']   Search
  vectors remove <name> <id…>      Remove items by id
  vectors delete <name> [--yes]    Delete an index and everything in it

${bold('Realtime')} ${dim('(WebSocket channels)')}
  realtime                         Your WebSocket URL, open connections, busy channels and this month's use
  realtime publish <channel> <json|text>   Send to everyone in a channel
  realtime listen <channel…>       Join channels and print what arrives; type a line to send it
  realtime who <channel>           Who is in a channel (presence)
  realtime token [--user u] [--channels 'room-*,lobby'] [--publish] [--presence] [--ttl s]   A client token
  realtime disconnect <user> | --all   Close a user's connections (or every connection)

${bold('Workflows')} ${dim('(durable multi-step jobs)')}
  workflows                        Your workflows, the functions that run them, and this month's steps
  workflows runs <workflow>        Its latest instances
  workflows start <workflow> [--params '{}'] [--id x]   Start an instance
  workflows status <workflow> <id> Status, output and every step
  workflows event <workflow> <id> <type> [--payload '{}']   Send an event for step.waitForEvent
  workflows terminate|resume <workflow> <id>   Stop an instance / resume a paused one
  workflows delete <workflow> [--yes]          Delete a workflow no function runs

${bold('Images')} ${dim('(store once, serve any size)')}
  images                           Your images, delivery URL and this month's transforms
  images upload <file|https-url> [--id x] [--private] [--metadata '{}']   Upload one (files up to 20 MB)
  images show <id>                 Size, format and its URLs
  images url <id> [variant] [--expires 3600]   A link (signed for private images), e.g. w=400,h=300,fit=cover
  images private|public <id>       Make it need a signed URL, or not
  images delete <id> [--yes]       Delete it and every size made from it

${bold('Browser')} ${dim('(headless Chrome: screenshots, PDFs, scraping)')}
  browser                          This month's browser time and renders
  browser screenshot <url|file.html> [-o shot.png] [--full-page] [--width 1280] [--height 800] [--type png|jpeg|webp]
  browser pdf <url|file.html> [-o page.pdf] [--format A4|Letter] [--landscape]   Print a page to PDF
  browser html <url>               The page's HTML after its scripts ran
  browser scrape <url> <name=css…> Text and links matching CSS selectors, as JSON

${bold('Challenge')} ${dim('(a privacy-first "I\'m human" check for your forms)')}
  challenge                        Your sites, their keys and this month's verifications
  challenge create [--name Shop] [--hosts a.com,b.com] [--difficulty low|normal|high]   Prints the secret once
  challenge update <sitekey> [--name] [--hosts] [--difficulty]   Change a site; puzzles follow within minutes
  challenge rotate <sitekey>       A new secret (the old one stops working at once)
  challenge snippet <sitekey>      The HTML to paste into your form
  challenge verify <token>         Check a token from your own site (no secret needed while signed in)
  challenge delete <sitekey> [--yes]

${bold('Links')} ${dim('(short links and redirects, on our domain or yours)')}
  links                            Your links and this month's clicks
  links create <url> [--slug spring] [--domain go.you.com] [--title text] [--qr]   A short link
  links show <slug|id> [--days 7|30|90]   Clicks by day, country, device and referrer
  links qr <slug|id>               Print a QR code for it
  links update <slug|id> --to <url> [--title text]   Point it somewhere else
  links delete <slug|id> [--yes]
  links domains [add|show|remove] <domain>   Your own short domain (HTTPS included)
  links domains root <domain> --to <url>   Where the bare domain goes

${bold('Sites')} ${dim('(your domains on Lyrcloud DNS, CDN and Lyr Shield)')}
  sites                            Your sites, their status and CDN
  sites security <domain> [--range 24h|7d|30d]   Requests Lyr Shield and your rules blocked: why, top IPs, latest
  sites security <domain> --alerts on|off   Attack emails for the site (on by default)
  sites block <domain> <ip|cidr>   Add an address to the site's block list
  sites attack <domain> on|off     Under Attack mode: every visitor's browser passes a short check first
  sites dmarc <domain> [--range 7d|30d|90d]   Who sends email as the domain, and whether it passes SPF and DKIM
  sites dmarc <domain> --policy none|quarantine|reject   Write the DMARC record (reports come to Lyrcloud)
  sites backups <domain> [point] [--zone-file]   Nightly restore points; what restoring one would change
  sites restore <domain> <point> [--rules]       Put DNS records (and security rules) back as they were
  email-check <domain>             Grade any domain's SPF, DKIM, DMARC, MX, MTA-STS and BIMI (no sign-in)
  audit [--limit 50] [--json]      Your audit log: every change to sites, DNS, security and domains

${bold('Backups')} ${dim('(every night: key-value data, links, monitors, function settings, files)')}
  backups                          Restore points your plan keeps, newest first
  backups now                      Back up the account right away (every 10 minutes at most)
  backups show <point>             What a restore point holds
  backups download <point> [--out file.json]   All of it as JSON
  backups restore <point> <what>   Put it back: kv:<namespace>, links, monitors, files or files:<bucket>

${bold('Monitors')} ${dim('(uptime checks, alerts and public status pages)')}
  monitors                         Your monitors: status, 24 h uptime and response time
  monitors add <url> [--name] [--interval 5] [--expect 200-299] [--keyword text] [--absent] [--method HEAD] [--timeout 10] [--emails a@x,b@y] [--webhook https://…]
  monitors show <id> [--range 24h|7d|30d|90d]   Uptime, hourly history and outages
  monitors update <id> [same flags as add]   Change a monitor
  monitors pause|resume <id>       Stop or restart checks
  monitors test <id|url>           Check now (nothing saved)
  monitors incidents               Recent outages
  monitors delete <id> [--yes]
  monitors pages                   Your public status pages
  monitors page create <slug> --monitors id,id [--title "Acme status"]   A page at www.lyrcloud.com/status/?p=<slug>
  monitors page update <slug> [--monitors id,id] [--title]   ·   monitors page delete <slug>

${bold('Email')} ${dim('(send from your domain)')}
  email list                       Sending domains, this month's emails and any pause
  email add <domain>               Add a sending domain and print the DNS records that prove it
  email status <domain>            Check whether SES sees the records yet
  email remove <domain>            Stop sending from a domain
  email send --from a@x --to b@y --subject s [--text t] [--html h]   Send one message

${bold('CI')}
  tokens list [name]               Deploy tokens for a function
  tokens create [--label l] [--name n]   Make a token for CI (shown once); set it as LYRCLOUD_TOKEN
  tokens revoke <id> [--name n]    Stop a token working

${bold('Storage')}
  storage                          Namespaces and buckets your functions use
  kv list <ns> [--prefix p]        List keys in a KV namespace
  kv get <ns> <key>                Print a value
  kv put <ns> <key> <value> [--ttl 3600]   Store a value (or --file <path>)
  kv delete <ns> <key>             Delete a key
  bucket list <bucket> [--prefix p]        List files in a bucket
  bucket put <bucket> <key> <file>         Upload a file (up to 4 MB)
  bucket get <bucket> <key> [--out path]   Download a file
  bucket delete <bucket> <key>             Delete a file

${bold('AI')}
  ai models                        Models you can use on your plan
  ai run [model] "<prompt>" [--system s] [--max-tokens n]   Ask a model
  ai usage [--month YYYY-MM]       Tokens used this month, by model

${bold('Access')}
  access log [name] [--since 7d]   Who signed in to a protected function, allowed or refused

${bold('Security')}
  security log [name] [--since 7d] Requests your security rules blocked or logged

${bold('Cache')}
  cache purge [name] [--path /p | --prefix /blog]   Clear cached responses (everything by default)

${bold('Options')}
  -h, --help               Show help
  -v, --version            Show the version

Docs: ${DOCS_URL}`;

// ---------------------------------------------------------------- arguments

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const aliases = { f: 'follow', y: 'yes', p: 'port', h: 'help', v: 'version', n: 'name', o: 'out' };
  const valued = new Set(['port', 'since', 'name', 'prefix', 'ttl', 'file', 'out', 'type', 'system', 'max-tokens', 'month', 'path', 'range', 'message', 'label', 'delay', 'from', 'to', 'subject', 'text', 'html', 'cc', 'reply-to', 'dimensions', 'metric', 'model', 'top-k', 'filter', 'metadata', 'id', 'user', 'channels', 'params', 'payload', 'limit', 'expires', 'width', 'height', 'format', 'wait', 'selector', 'output', 'hosts', 'difficulty', 'interval', 'keyword', 'expect', 'method', 'timeout', 'emails', 'webhook', 'title', 'monitors', 'slug', 'domain', 'days', 'policy']);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const long = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    const short = /^-([a-zA-Z])$/.exec(arg);
    if (long || short) {
      const key = long ? long[1] : aliases[short[1]] || short[1];
      if (long && long[2] !== undefined) flags[key] = long[2];
      else if (valued.has(key) && argv[i + 1] !== undefined && !argv[i + 1].startsWith('-')) flags[key] = argv[(i += 1)];
      else flags[key] = true;
    } else {
      positional.push(arg);
    }
  }
  return { command: positional[0], args: positional.slice(1), flags };
}

class UsageError extends Error {}

// ---------------------------------------------------------------- commands

async function login(_, flags) {
  if (flags.email) {
    const email = typeof flags.email === 'string' ? flags.email : await ask('Email: ');
    const password = await ask('Password: ', { hidden: true });
    if (!email || !password) throw new UsageError('Enter your email and password.');
    const who = await passwordLogin(email, password);
    ok(`Signed in as ${bold(who.email || email)}`);
    return;
  }
  const provider = flags.google ? 'GoogleOIDC' : undefined;
  const who = await browserLogin({ provider });
  ok(`Signed in as ${bold(who.email || who.name || 'your Lyrcloud account')}`);
}

async function logout() {
  await revoke();
  if (deleteCredentials()) ok('Signed out.');
  else console.log('You weren’t signed in.');
}

async function whoami() {
  const credentials = readCredentials();
  if (!credentials?.idToken) {
    console.log('Not signed in. Run lyrcloud login.');
    process.exitCode = 1;
    return;
  }
  const claims = decodeJwt(credentials.idToken);
  console.log(`${bold(credentials.email || claims.email || 'Signed in')}${credentials.name ? ` (${credentials.name})` : ''}`);
  console.log(dim(`Credentials: ${credentialsPath()}`));
}

const TEMPLATE = `// Your edge function. Every request to https://<name>.${FUNCTIONS_DOMAIN} calls fetch().
// request is a standard Request; return a standard Response.
// env holds the "vars" from lyrcloud.json. ctx.waitUntil(promise) finishes work after responding.
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/time') {
      return Response.json({ now: new Date().toISOString() });
    }

    return new Response(\`\${env.GREETING} from \${url.hostname}!\\n\`, {
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
  },
};
`;

const STATIC_TEMPLATE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title><name></title>
    <link rel="stylesheet" href="/style.css" />
  </head>
  <body>
    <h1><name></h1>
    <p>Served from <code>public/</code> by Lyrcloud. Edit this file and run <code>lyrcloud deploy</code>.</p>
  </body>
</html>
`;

async function init([name], flags) {
  if (!name) throw new UsageError('Give the project a name: lyrcloud init <name>');
  const problem = nameError(name);
  if (problem) throw new UsageError(problem);
  const dir = path.resolve(name);
  if (existsSync(dir) && readdirSync(dir).length && !flags.force) throw new UsageError(`${name}/ already exists and isn’t empty. Use --force to write into it.`);
  mkdirSync(dir, { recursive: true });
  const files = flags.static ? {
    [CONFIG_FILE]: `${JSON.stringify({ name, assets: { dir: 'public' } }, null, 2)}\n`,
    'public/index.html': STATIC_TEMPLATE.replaceAll('<name>', name),
    'public/style.css': 'body { font-family: system-ui, sans-serif; max-width: 40rem; margin: 15vh auto; padding: 0 1rem; line-height: 1.6; }\n',
    'package.json': `${JSON.stringify({ name, version: '0.0.0', private: true, scripts: { dev: 'lyrcloud dev', deploy: 'lyrcloud deploy' } }, null, 2)}\n`,
    '.gitignore': '.lyrcloud/\n',
  } : {
    [CONFIG_FILE]: `${JSON.stringify({ name, main: 'index.js', vars: { GREETING: 'Hello' } }, null, 2)}\n`,
    'index.js': TEMPLATE.replace('<name>', name),
    'package.json': `${JSON.stringify({ name, version: '0.0.0', private: true, type: 'module', scripts: { dev: 'lyrcloud dev', deploy: 'lyrcloud deploy' } }, null, 2)}\n`,
    '.gitignore': 'node_modules/\n.lyrcloud/\n.env\n',
  };
  for (const [file, content] of Object.entries(files)) {
    if (existsSync(path.join(dir, file)) && !flags.force) continue;
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  ok(`Created ${bold(name)} in ./${path.relative(process.cwd(), dir) || '.'}`);
  console.log(`
  cd ${name}
  lyrcloud dev      ${dim('# try it at http://localhost:8787')}
  lyrcloud deploy   ${dim(`# go live at https://${name}.${FUNCTIONS_DOMAIN}`)}`);
}

async function dev(_, flags) {
  const { root, config } = loadProject();
  const port = Number(flags.port || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError('Use a port between 1 and 65535.');
  let child;
  let restarting = false;
  const start = (first) => {
    child = fork(path.join(here, '..', 'lib', 'dev-server.mjs'), [root, String(port)], { stdio: 'inherit' });
    child.once('message', () => {
      if (first) {
        ok(`${bold(config.name || 'Your function')} is running at ${cyan(`http://localhost:${port}`)}`);
        console.log(dim('Edits reload automatically. Press Ctrl+C to stop.\n'));
      } else {
        console.log(dim('↻ reloaded'));
      }
    });
    child.once('exit', (code) => {
      if (!restarting && code) {
        fail('The dev server stopped.');
        process.exit(code);
      }
    });
  };
  start(true);
  let timer;
  const ignored = /(^|[/\\])(node_modules|\.git|\.lyrcloud)([/\\]|$)|\.log$|~$|\.sw[px]$/;
  try {
    watch(root, { recursive: true }, (_event, file) => {
      if (file && ignored.test(file)) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        restarting = true;
        child.once('exit', () => {
          restarting = false;
          start(false);
        });
        child.kill();
      }, 150);
    });
  } catch {
    warn('This system can’t watch folders, so restart lyrcloud dev after editing.');
  }
  const stop = () => {
    child?.kill();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await new Promise(() => {});
}

async function deploy(_, flags) {
  const { root, config } = loadProject();
  const name = typeof flags.name === 'string' ? flags.name : config.name;
  if (!name) throw new UsageError(`Set "name" in ${CONFIG_FILE} or pass --name.`);
  const problem = nameError(name);
  if (problem) throw new UsageError(problem);
  const files = collectFiles(root, config);
  const zip = createZip(files);
  if (zip.length > MAX_ZIP) {
    throw new UsageError(`The project is ${formatBytes(zip.length)} zipped; functions can be at most ${formatBytes(MAX_ZIP)}. Leave out large files with "exclude" in ${CONFIG_FILE}, or bundle your code.`);
  }
  console.log(dim(`Uploading ${files.length} file${files.length === 1 ? '' : 's'} (${formatBytes(projectSize(files))}, ${formatBytes(zip.length)} zipped)…`));
  const started = Date.now();
  const { function: fn } = await api('PUT', `/functions/${name}`, { body: { code: zip.toString('base64'), main: config.main, vars: config.vars || {}, kv: config.kv, buckets: config.buckets, ai: config.ai, databases: config.databases, queues: config.queues, email: config.email, vectors: config.vectors, realtime: config.realtime, workflows: config.workflows, images: config.images, browser: config.browser, challenge: config.challenge, access: config.access, security: config.security, assets: config.assets, crons: config.crons, message: typeof flags.message === 'string' ? flags.message : undefined } });
  ok(`Deployed ${bold(name)} ${dim(`in ${((Date.now() - started) / 1000).toFixed(1)}s`)}`);
  console.log(`  ${cyan(fn.url)}`);
  if (fn.access) {
    const who = fn.access.allow.length ? fn.access.allow.join(', ') : 'only you';
    console.log(`  ${dim(`Lyrcloud Access: ${fn.access.paths.length ? fn.access.paths.join(', ') : 'every path'} · ${who}`)}`);
  }
  if (fn.security) {
    const s = fn.security;
    const parts = [
      s.rateLimits.length && `${s.rateLimits.length} rate limit${s.rateLimits.length === 1 ? '' : 's'}`,
      s.waf !== 'off' && `WAF (${s.waf})`,
      s.bots.mode !== 'off' && `bots (${s.bots.mode})`,
      (s.blockIps.length || s.allowIps.length) && 'IP rules',
      s.headers && 'secure headers',
    ].filter(Boolean);
    if (parts.length) console.log(`  ${dim(`Security: ${parts.join(' · ')}`)}`);
  }
  if (fn.crons?.length) console.log(`  ${dim(`Crons (UTC): ${fn.crons.join(' · ')}`)}`);
  if (fn.consumes?.length) console.log(`  ${dim(`Consumes queue${fn.consumes.length === 1 ? '' : 's'}: ${fn.consumes.join(', ')}`)}`);
  if (fn.suspended) warn(`${name} is suspended. Run ${bold(`lyrcloud resume ${name}`)} to start answering again.`);
  if (fn.deploys === 1) {
    console.log(dim('\n  New addresses take about a minute to start answering.'));
    console.log(dim(`  .lyr addresses open on devices set up for Lyr DNS: ${LYR_SETUP_URL}`));
  }
}

async function list() {
  const { functions, limit, plan } = await api('GET', '/functions');
  if (!functions.length) {
    console.log(`No functions yet. Create one with ${bold('lyrcloud init <name>')}.`);
    return;
  }
  table(functions.map((fn) => [fn.name, fn.status, fn.url, relativeTime(fn.updatedAt || fn.createdAt)]), ['NAME', 'STATUS', 'URL', 'UPDATED']);
  console.log(dim(`\n${functions.length} of ${limit} functions on the ${plan} plan`));
}

function nameFor(args, flags) {
  if (args[0]) return args[0];
  if (typeof flags.name === 'string') return flags.name;
  try {
    const { config } = loadProject();
    if (config.name) return config.name;
  } catch {
    // no project here
  }
  throw new UsageError('Name the function, or run this inside its project folder.');
}

async function logs(args, flags) {
  const name = nameFor(args, flags);
  const since = typeof flags.since === 'string' ? flags.since : '15m';
  const seen = new Set();
  const print = (events) => {
    for (const event of events) {
      if (seen.has(event.id)) continue;
      seen.add(event.id);
      console.log(`${dim(event.time.replace('T', ' ').slice(0, 19))} ${event.message}`);
    }
  };
  let next = null;
  let printed = 0;
  do {
    const page = await api('GET', `/functions/${name}/logs`, { query: { since, next } });
    print(page.events);
    printed += page.events.length;
    next = page.next;
  } while (next);
  if (!flags.follow) {
    if (!printed) console.log(dim(`No logs for ${name} in the last ${since}.`));
    return;
  }
  console.log(dim(`Following ${name}… (Ctrl+C to stop)`));
  let from = Date.now() - 5000;
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const page = await api('GET', `/functions/${name}/logs`, { query: { since: String(from) } });
    print(page.events);
    if (page.events.length) from = Math.max(from, Date.parse(page.events.at(-1).time) - 1000);
    if (seen.size > 5000) seen.clear();
  }
}

async function remove(args, flags) {
  const name = nameFor(args, flags);
  if (!flags.yes) {
    if (!process.stdin.isTTY) throw new UsageError(`Add --yes to delete ${name} without a prompt.`);
    const answer = await ask(`Delete ${bold(name)} and take https://${name}.${FUNCTIONS_DOMAIN} offline? Type the name to confirm: `);
    if (answer !== name) {
      console.log('Nothing deleted.');
      return;
    }
  }
  await api('DELETE', `/functions/${name}`);
  ok(`Deleted ${bold(name)}.`);
}

// ---------------------------------------------------------------- storage

const enc = (part) => encodeURIComponent(part);
const need = (value, usage) => {
  if (!value) throw new UsageError(`Usage: lyrcloud ${usage}`);
  return value;
};
const typeFor = (file) => ({
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.ico': 'image/x-icon', '.pdf': 'application/pdf', '.zip': 'application/zip', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.woff2': 'font/woff2',
}[path.extname(file).toLowerCase()] || 'application/octet-stream');

async function storage() {
  const { kv, buckets } = await api('GET', '/storage');
  if (!kv.length && !buckets.length) {
    console.log(`None yet. Add ${bold('"kv": { "CACHE": "my-cache" }')} or ${bold('"buckets": { "FILES": "uploads" }')} to lyrcloud.json and deploy.`);
    return;
  }
  if (kv.length) console.log(`${bold('KV namespaces')}\n${kv.map((name) => `  ${name}`).join('\n')}`);
  if (buckets.length) console.log(`${bold('Buckets')}\n${buckets.map((name) => `  ${name}`).join('\n')}`);
}

async function kvCommand([action, ns, key, value], flags) {
  const usage = 'kv list|get|put|delete <namespace> [key] [value]';
  need(action, usage);
  need(ns, usage);
  const base = `/storage/kv/${enc(ns)}/keys`;
  if (action === 'list' || action === 'ls') {
    let cursor;
    let count = 0;
    do {
      const page = await api('GET', base, { query: { prefix: flags.prefix, cursor } });
      for (const item of page.keys) {
        console.log(item.expiration ? `${item.name}  ${dim(`expires ${new Date(item.expiration * 1000).toISOString()}`)}` : item.name);
      }
      count += page.keys.length;
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    if (!count) console.log(dim(`No keys${flags.prefix ? ` starting with ${flags.prefix}` : ''} in ${ns}.`));
    return;
  }
  need(key, usage);
  const url = `${base}/${enc(key)}`;
  if (action === 'get') {
    const found = await api('GET', url);
    process.stdout.write(Buffer.from(found.value, 'base64'));
    if (process.stdout.isTTY) process.stdout.write('\n');
    return;
  }
  if (action === 'put') {
    let bytes;
    if (typeof flags.file === 'string') bytes = readFileSync(flags.file);
    else if (value !== undefined) bytes = Buffer.from(value);
    else throw new UsageError('Give a value, or --file <path>.');
    const ttl = flags.ttl === undefined ? undefined : Number(flags.ttl);
    if (ttl !== undefined && !(ttl >= 60)) throw new UsageError('--ttl is in seconds, at least 60.');
    await api('PUT', url, { body: { value: bytes.toString('base64'), expirationTtl: ttl } });
    ok(`Stored ${bold(key)} in ${ns} ${dim(`(${formatBytes(bytes.length)}${ttl ? `, expires in ${ttl}s` : ''})`)}`);
    return;
  }
  if (action === 'delete' || action === 'rm') {
    await api('DELETE', url);
    ok(`Deleted ${bold(key)} from ${ns}.`);
    return;
  }
  throw new UsageError(`Usage: lyrcloud ${usage}`);
}

async function bucketCommand([action, bucket, key, file], flags) {
  const usage = 'bucket list|put|get|delete <bucket> [key] [file]';
  need(action, usage);
  need(bucket, usage);
  const base = `/storage/buckets/${enc(bucket)}/objects`;
  if (action === 'list' || action === 'ls') {
    const rows = [];
    let cursor;
    do {
      const page = await api('GET', base, { query: { prefix: flags.prefix, cursor } });
      rows.push(...page.objects.map((item) => [item.key, formatBytes(item.size), relativeTime(item.uploaded)]));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    if (!rows.length) console.log(dim(`No files${flags.prefix ? ` starting with ${flags.prefix}` : ''} in ${bucket}.`));
    else table(rows, ['KEY', 'SIZE', 'UPLOADED']);
    return;
  }
  need(key, usage);
  const url = `${base}/${key.split('/').map(enc).join('/')}`;
  if (action === 'put') {
    const source = file || (typeof flags.file === 'string' ? flags.file : null);
    if (!source) throw new UsageError('Usage: lyrcloud bucket put <bucket> <key> <file>');
    const bytes = readFileSync(source);
    if (bytes.length > MAX_ZIP) throw new UsageError(`Files can be at most ${formatBytes(MAX_ZIP)}.`);
    const contentType = typeof flags.type === 'string' ? flags.type : typeFor(source);
    await api('PUT', url, { body: { body: bytes.toString('base64'), contentType } });
    ok(`Uploaded ${bold(key)} to ${bucket} ${dim(`(${formatBytes(bytes.length)}, ${contentType})`)}`);
    return;
  }
  if (action === 'get') {
    const found = await api('GET', url);
    const bytes = Buffer.from(found.body, 'base64');
    if (typeof flags.out === 'string') {
      writeFileSync(flags.out, bytes);
      ok(`Saved ${bold(key)} to ${flags.out} ${dim(`(${formatBytes(bytes.length)})`)}`);
    } else {
      process.stdout.write(bytes);
    }
    return;
  }
  if (action === 'delete' || action === 'rm') {
    await api('DELETE', url);
    ok(`Deleted ${bold(key)} from ${bucket}.`);
    return;
  }
  throw new UsageError(`Usage: lyrcloud ${usage}`);
}

// ---------------------------------------------------------------- AI

async function aiCommand([action, ...rest], flags) {
  if (action === 'models') {
    const { models, plan } = await api('GET', '/ai/models');
    table(models.map((m) => [m.name, m.kind, m.available ? m.note : `${m.note} ${dim('(not on your plan)')}`]), ['MODEL', 'KIND', '']);
    console.log(dim(`\nYou’re on the ${plan} plan. Use a model with env.AI.run('<model>', { prompt }) or lyrcloud ai run.`));
    return;
  }
  if (action === 'usage') {
    const usage = await api('GET', '/ai/usage', { query: { month: flags.month } });
    if (!usage.models.length) console.log(dim(`No AI use in ${usage.month}.`));
    else table(usage.models.map((m) => [m.model, m.requests, m.inputTokens.toLocaleString('en-US'), m.outputTokens.toLocaleString('en-US'), m.cachedRequests]), ['MODEL', 'REQUESTS', 'INPUT TOKENS', 'OUTPUT TOKENS', 'CACHED']);
    const pct = Math.min(100, Math.round((usage.weightedTokens / usage.limits.monthlyTokens) * 100));
    console.log(dim(`\n${usage.weightedTokens.toLocaleString('en-US')} of ${usage.limits.monthlyTokens.toLocaleString('en-US')} plan tokens used in ${usage.month} (${pct}%), up to ${usage.limits.perMinute} requests a minute.`));
    return;
  }
  if (action === 'run') {
    const [model, prompt] = rest.length > 1 ? rest : [undefined, rest[0]];
    if (!prompt) throw new UsageError('Usage: lyrcloud ai run [model] "<prompt>"');
    const input = { prompt };
    if (typeof flags.system === 'string') input.system = flags.system;
    if (flags['max-tokens'] !== undefined) input.max_tokens = Number(flags['max-tokens']);
    const out = await api('POST', '/ai/run', { body: { model, input } });
    console.log(out.response);
    console.error(dim(`\n${out.model} · ${out.usage.input_tokens} in / ${out.usage.output_tokens} out${out.cached ? ' · cached' : ''}`));
    return;
  }
  throw new UsageError('Usage: lyrcloud ai models | run [model] "<prompt>" | usage');
}

// ---------------------------------------------------------------- access

async function accessCommand([action, ...rest], flags) {
  if (action !== 'log') throw new UsageError('Usage: lyrcloud access log [name] [--since 7d]');
  const name = nameFor(rest, flags);
  const since = typeof flags.since === 'string' ? flags.since : '7d';
  const { events } = await api('GET', `/functions/${name}/access-log`, { query: { since } });
  if (!events.length) {
    console.log(dim(`No sign-ins to ${name} in the last ${since}.`));
    return;
  }
  table(events.map((e) => [e.time.replace('T', ' ').slice(0, 19), e.allowed ? green('allowed') : red('refused'), e.email, e.path || '', e.ip || '']), ['TIME', 'RESULT', 'EMAIL', 'PATH', 'IP']);
}

async function securityCommand([action, ...rest], flags) {
  if (action !== 'log') throw new UsageError('Usage: lyrcloud security log [name] [--since 7d]');
  const name = nameFor(rest, flags);
  const since = typeof flags.since === 'string' ? flags.since : '7d';
  const { events } = await api('GET', `/functions/${name}/security-log`, { query: { since } });
  if (!events.length) {
    console.log(dim(`Nothing blocked on ${name} in the last ${since}.`));
    return;
  }
  table(events.map((e) => [e.time.replace('T', ' ').slice(0, 19), e.action === 'block' ? red('blocked') : yellow('logged'), e.rule, `${e.method || ''} ${e.path || ''}`.trim(), e.ip || '']), ['TIME', 'ACTION', 'RULE', 'REQUEST', 'IP']);
}

async function cacheCommand([action, ...rest], flags) {
  if (action !== 'purge') throw new UsageError('Usage: lyrcloud cache purge [name] [--path /p | --prefix /blog]');
  const name = nameFor(rest, flags);
  const body = typeof flags.path === 'string' ? { path: flags.path } : typeof flags.prefix === 'string' ? { prefix: flags.prefix } : {};
  const out = await api('POST', `/functions/${name}/purge`, { body });
  if (out.purged === 'all') ok(`Purged everything cached for ${bold(name)}.`);
  else if (out.purged === 'path') ok(`Purged ${bold(out.path)} on ${name}.`);
  else ok(`Purged ${out.count} cached response${out.count === 1 ? '' : 's'} under ${bold(out.prefix)} on ${name}.`);
}

// ---------------------------------------------------------------- apps

const statusColor = (status) => (status === 'live' ? green(status) : status === 'suspended' ? yellow(status) : status === 'failed' ? red(status) : status);

async function status(args, flags) {
  const name = nameFor(args, flags);
  const { function: fn, limits } = await api('GET', `/functions/${name}`);
  const rows = [
    ['Status', statusColor(fn.status)],
    ['Address', cyan(fn.url)],
    ['Release', `v${fn.deploys}${fn.updatedAt ? dim(` · ${relativeTime(fn.updatedAt)}`) : ''}`],
    ['Code', formatBytes(fn.codeBytes)],
    ['Entry', fn.main || dim('static site')],
    ['Variables', fn.vars.length ? fn.vars.join(', ') : dim('none')],
    ['Secrets', `${fn.secrets}${dim(` of ${limits.secrets}`)}`],
    ['Bindings', fn.bindings.length ? fn.bindings.map((b) => `${b.binding} (${b.type})`).join(', ') : dim('none')],
    ['Crons (UTC)', fn.crons.length ? fn.crons.join(' · ') : dim(`none · up to ${limits.crons.perFunction}`)],
    ['Consumes', fn.consumes?.length ? fn.consumes.join(', ') : dim('no queues')],
    ['Access', fn.access ? (fn.access.allow.join(', ') || 'only you') : dim('public')],
  ];
  if (fn.lastError) rows.push(['Last error', red(fn.lastError)]);
  const width = Math.max(...rows.map(([k]) => k.length));
  console.log(bold(fn.name));
  for (const [key, value] of rows) console.log(`  ${dim(key.padEnd(width))}  ${value}`);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function secretsCommand([action, ...rest], flags) {
  if (!action || action === 'list' || action === 'ls') {
    const name = nameFor(rest, flags);
    const { secrets } = await api('GET', `/functions/${name}/secrets`);
    if (!secrets.length) {
      console.log(`${name} has no secrets. Add one with ${bold('lyrcloud secrets set KEY')}.`);
      return;
    }
    table(secrets.map((s) => [s.name, s.digest || '', relativeTime(s.updatedAt)]), ['NAME', 'DIGEST', 'UPDATED']);
    return;
  }
  if (action === 'set') {
    const key = need(rest[0], 'secrets set <KEY> [value] [--name n]');
    const name = nameFor([], flags);
    let value = rest[1];
    if (value === undefined) {
      if (process.stdin.isTTY) value = await ask(`Value for ${key}: `);
      else value = await readStdin();
    }
    const out = await api('PUT', `/functions/${name}/secrets/${enc(key)}`, { body: { value } });
    ok(`Set ${bold(key)} on ${name} ${dim(`(digest ${out.secret.digest})`)}. Running copies pick it up within seconds.`);
    if (out.function?.needsRedeploy) warn(`${name} was deployed before secrets existed. Run ${bold('lyrcloud deploy')} once so it can read them.`);
    return;
  }
  if (action === 'unset' || action === 'delete' || action === 'rm') {
    const key = need(rest[0], 'secrets unset <KEY> [--name n]');
    const name = nameFor([], flags);
    await api('DELETE', `/functions/${name}/secrets/${enc(key)}`);
    ok(`Removed ${bold(key)} from ${name}.`);
    return;
  }
  throw new UsageError('Usage: lyrcloud secrets list|set|unset');
}

async function releasesCommand(args, flags) {
  const name = nameFor(args, flags);
  const { releases } = await api('GET', `/functions/${name}/releases`);
  if (!releases.length) {
    console.log(`No releases kept for ${name} yet. They start with the next deploy.`);
    return;
  }
  table(releases.map((r) => [`${r.current ? green('●') : ' '} v${r.version}`, relativeTime(r.at), r.by || '', formatBytes(r.codeBytes), r.note || '']), ['RELEASE', 'WHEN', 'BY', 'CODE', 'NOTE']);
  console.log(dim(`\nRoll back with ${bold('lyrcloud rollback <version>')}.`));
}

async function rollbackCommand(args, flags) {
  const name = nameFor([], flags);
  const version = args[0] ? Number(String(args[0]).replace(/^v/, '')) : undefined;
  if (args[0] && !Number.isInteger(version)) throw new UsageError('Usage: lyrcloud rollback [version] [--name n]');
  const out = await api('POST', `/functions/${name}/rollback`, { body: version ? { version } : {} });
  ok(`Rolled ${bold(name)} back. It is now release v${out.release}.`);
}

async function suspendCommand(args, flags) {
  const name = nameFor(args, flags);
  await api('POST', `/functions/${name}/suspend`);
  ok(`Suspended ${bold(name)}. It answers 503 and its crons are paused until ${bold(`lyrcloud resume ${name}`)}.`);
}

async function resumeCommand(args, flags) {
  const name = nameFor(args, flags);
  await api('POST', `/functions/${name}/resume`);
  ok(`Resumed ${bold(name)}.`);
}

const SPARKS = '▁▂▃▄▅▆▇█';
const spark = (values) => {
  const max = Math.max(1, ...values.map((v) => v || 0));
  return values.map((v) => SPARKS[Math.min(7, Math.round(((v || 0) / max) * 7))]).join('');
};

async function metricsCommand(args, flags) {
  const name = nameFor(args, flags);
  const range = typeof flags.range === 'string' ? flags.range : '24h';
  const m = await api('GET', `/functions/${name}/metrics`, { query: { range } });
  const p50 = m.series.p50.filter((v) => v !== null);
  const p95 = m.series.p95.filter((v) => v !== null);
  const avg = (list) => (list.length ? Math.round(list.reduce((a, b) => a + b, 0) / list.length) : null);
  console.log(`${bold(name)} ${dim(`· last ${range}`)}`);
  console.log(`  ${dim('Requests')}  ${String(m.totals.requests).padStart(8)}  ${cyan(spark(m.series.requests))}`);
  console.log(`  ${dim('Errors  ')}  ${String(m.totals.errors).padStart(8)}  ${m.totals.errors ? red(spark(m.series.errors)) : dim(spark(m.series.errors))}`);
  console.log(`  ${dim('Duration')}  ${p50.length ? `p50 ${avg(p50)} ms · p95 ${avg(p95)} ms` : dim('no requests')}`);
  console.log(dim('  Cached responses are served by the router and don’t count here.'));
}

async function tokensCommand([action, ...rest], flags) {
  if (!action || action === 'list' || action === 'ls') {
    const name = nameFor(rest, flags);
    const { tokens, max } = await api('GET', `/functions/${name}/tokens`);
    if (!tokens.length) {
      console.log(`${name} has no deploy tokens. Make one for CI with ${bold('lyrcloud tokens create --label "GitHub Actions"')}.`);
      return;
    }
    table(tokens.map((t) => [t.id, t.label || '', relativeTime(t.createdAt), t.lastUsedAt ? relativeTime(t.lastUsedAt) : dim('never')]), ['ID', 'LABEL', 'CREATED', 'LAST USED']);
    console.log(dim(`\n${tokens.length} of ${max}`));
    return;
  }
  if (action === 'create' || action === 'new') {
    const name = nameFor(rest, flags);
    const out = await api('POST', `/functions/${name}/tokens`, { body: { label: typeof flags.label === 'string' ? flags.label : undefined } });
    ok(`Deploy token ${bold(out.id)} for ${bold(name)}. Copy it now: it isn’t shown again.`);
    console.log(`\n  ${cyan(out.token)}\n`);
    console.log(dim('  In CI, set it as the secret LYRCLOUD_TOKEN and run:'));
    console.log(dim('    npx lyrcloud@latest deploy'));
    console.log(dim(`  It can deploy, roll back and read status, releases and logs of ${name}, nothing else.`));
    return;
  }
  if (action === 'revoke' || action === 'delete' || action === 'rm') {
    const id = need(rest[0], 'tokens revoke <id> [--name n]');
    const name = nameFor([], flags);
    await api('DELETE', `/functions/${name}/tokens/${enc(id)}`);
    ok(`Revoked ${bold(id)}.`);
    return;
  }
  throw new UsageError('Usage: lyrcloud tokens list|create|revoke');
}

const money = (cents) => `$${(cents / 100).toFixed(2)}`;
const compactNumber = (n) => new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n);

async function dbCommand([action, name, ...rest], flags) {
  if (!action || action === 'list' || action === 'ls') {
    const { databases, usage, credit, plan } = await api('GET', '/databases');
    if (databases.length) {
      table(databases.map((d) => [d.name, d.status === 'active' ? green(d.status) : d.status === 'paused' ? red(d.status) : yellow(d.status), d.storageBytes === null ? dim('—') : formatBytes(d.storageBytes), relativeTime(d.createdAt)]), ['NAME', 'STATUS', 'SIZE', 'CREATED']);
    } else {
      console.log(`No databases yet. Make one with ${bold('lyrcloud db create my-db')}.`);
    }
    const q = usage.quota;
    console.log(dim(`\n${databases.length} of ${q.databases} on the ${plan} plan · ${usage.month}: ${compactNumber(usage.dpu)} of ${compactNumber(q.dpu)} DPU, ${(usage.storageGbHours / 730).toFixed(2)} of ${q.storageGb} GB-months`));
    if (usage.owedCents) console.log(red(`Owed: ${money(usage.owedCents)}. Add credit, then run lyrcloud db resume.`));
    console.log(dim(`Credit: ${money(credit)} · past the quota: ${money(usage.prices.centsPerMillionDpu)} per million DPU, ${money(usage.prices.centsPerGbMonth)} per GB-month`));
    return;
  }
  if (action === 'resume') {
    const out = await api('POST', '/databases/resume');
    ok(`Databases running again. Credit left: ${money(out.credit)}.`);
    return;
  }
  need(name, `db ${action} <name>`);
  if (action === 'create' || action === 'new') {
    await api('PUT', `/databases/${enc(name)}`);
    process.stdout.write(dim(`Creating ${name}…`));
    for (let i = 0; i < 60; i += 1) {
      const { database } = await api('GET', `/databases/${enc(name)}`);
      if (database.status === 'active') {
        process.stdout.write('\n');
        ok(`${bold(name)} is ready. Bind it with ${bold(`"databases": { "DB": "${name}" }`)} in ${CONFIG_FILE}, or try ${bold(`lyrcloud db query ${name} "select now()"`)}.`);
        return;
      }
      if (database.status === 'failed') throw new UsageError(`${name} couldn’t be created. Delete it and try again.`);
      process.stdout.write(dim('.'));
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    console.log(`\n${name} is still starting. Check with lyrcloud db list.`);
    return;
  }
  if (action === 'query' || action === 'sql') {
    const sql = typeof flags.file === 'string' ? readFileSync(flags.file, 'utf8') : rest.join(' ');
    if (!sql.trim()) throw new UsageError('Usage: lyrcloud db query <name> "<sql>" (or --file query.sql)');
    const out = await api('POST', `/databases/${enc(name)}/query`, { body: { sql } });
    if (out.columns.length) {
      const show = (v) => (v === null ? dim('NULL') : typeof v === 'object' ? JSON.stringify(v) : String(v));
      table(out.rows.map((row) => row.map(show)), out.columns.map((c) => c.toUpperCase()));
    }
    console.log(dim(`${out.command || 'OK'} · ${out.rowCount ?? out.rows.length} row${out.rowCount === 1 ? '' : 's'} · ${out.ms} ms${out.truncated ? ' · first 1000 rows shown' : ''}`));
    return;
  }
  if (action === 'connect') {
    const c = await api('POST', `/databases/${enc(name)}/connect`, { body: {} });
    console.log(`${dim('Host    ')} ${c.host}\n${dim('Port    ')} ${c.port}\n${dim('User    ')} ${c.user}\n${dim('Database')} ${c.database}\n${dim('SSL     ')} required\n${dim('Expires ')} ${new Date(c.expiresAt).toLocaleTimeString()}`);
    console.log(`\n${dim('psql:')}\n  PGPASSWORD='${c.password}' psql "host=${c.host} user=${c.user} dbname=${c.database} sslmode=require"`);
    console.log(dim('\nThe password is a token that stops working when it expires; run connect again for a new one.'));
    return;
  }
  if (action === 'delete' || action === 'rm') {
    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new UsageError(`Add --yes to delete ${name} without a prompt.`);
      const answer = await ask(`Delete ${bold(name)} and ALL its data? Type the name to confirm: `);
      if (answer !== name) {
        console.log('Nothing deleted.');
        return;
      }
    }
    await api('DELETE', `/databases/${enc(name)}`);
    ok(`Deleted ${bold(name)}.`);
    return;
  }
  throw new UsageError('Usage: lyrcloud db list|create|query|connect|resume|delete');
}

async function queuesCommand([action, name, ...rest], flags) {
  if (!action || action === 'list' || action === 'ls') {
    const { queues, usage, plan } = await api('GET', '/queues');
    if (queues.length) {
      table(queues.map((q) => [
        q.name, q.consumer ? (q.paused ? yellow(`${q.consumer} (suspended)`) : q.consumer) : dim('none'), compactNumber(q.sent),
        q.held ? yellow(String(q.held)) : dim('0'), q.dead ? red(String(q.dead)) : dim('0'), `${q.maxRetries}${q.retryDelay ? dim(` · ${q.retryDelay}s`) : ''}`,
      ]), ['NAME', 'CONSUMER', 'SENT', 'WAITING', 'DEAD', 'RETRIES']);
    } else {
      console.log(`No queues yet. Add ${bold('"queues": { "producers": { "JOBS": "jobs" }, "consumers": ["jobs"] }')} to ${CONFIG_FILE} and deploy.`);
    }
    console.log(dim(`\n${queues.length} of ${usage.limits.queues} queues on the ${plan} plan · ${usage.month}: ${compactNumber(usage.messages)} of ${compactNumber(usage.limits.messages)} messages`));
    return;
  }
  need(name, `queues ${action} <name>`);
  if (action === 'create' || action === 'new') {
    await api('PUT', `/queues/${enc(name)}`);
    ok(`Made ${bold(name)}. Send to it with ${bold(`"queues": { "producers": { "JOBS": "${name}" } }`)} and consume it with ${bold(`"consumers": ["${name}"]`)}.`);
    return;
  }
  if (action === 'send') {
    const text = rest.join(' ');
    if (!text) throw new UsageError('Usage: lyrcloud queues send <name> <json|text> [--delay seconds]');
    let message;
    try {
      message = { body: JSON.parse(text), contentType: 'json' };
    } catch {
      message = { body: text, contentType: 'text' };
    }
    if (flags.delay !== undefined) message.delaySeconds = Number(flags.delay);
    const out = await api('POST', `/queues/${enc(name)}/messages`, { body: { messages: [message] } });
    ok(`Queued ${out.ids[0]}${message.delaySeconds ? ` (in ${message.delaySeconds}s)` : ''}.`);
    return;
  }
  if (action === 'dead') {
    const { messages } = await api('GET', `/queues/${enc(name)}/dead`);
    if (!messages.length) {
      console.log(`No dead letters in ${name}.`);
      return;
    }
    const show = (m) => (m.contentType === 'json' ? JSON.stringify(m.body) : m.contentType === 'bytes' ? dim(`${m.body.length} base64 chars`) : String(m.body));
    table(messages.map((m) => [m.id, relativeTime(m.failedAt), String(m.attempts), show(m).slice(0, 60), (m.error || '').split('\n')[0].slice(0, 60)]), ['ID', 'FAILED', 'TRIES', 'BODY', 'ERROR']);
    console.log(dim(`\nSend them again with lyrcloud queues replay ${name}. Dead letters are kept 14 days.`));
    return;
  }
  if (action === 'replay') {
    const out = await api('POST', `/queues/${enc(name)}/replay`);
    ok(`Sent ${out.replayed} message${out.replayed === 1 ? '' : 's'} again.`);
    return;
  }
  if (action === 'purge' || action === 'delete' || action === 'rm') {
    const what = action === 'purge' ? `the dead letters in ${bold(name)}` : `the queue ${bold(name)} and any messages waiting in it`;
    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new UsageError(`Add --yes to drop ${name} without a prompt.`);
      const answer = await ask(`Drop ${what}? Type the name to confirm: `);
      if (answer !== name) {
        console.log('Nothing changed.');
        return;
      }
    }
    if (action === 'purge') {
      const out = await api('DELETE', `/queues/${enc(name)}/dead`);
      ok(`Dropped ${out.purged} dead letter${out.purged === 1 ? '' : 's'}.`);
    } else {
      await api('DELETE', `/queues/${enc(name)}`);
      ok(`Deleted ${bold(name)}.`);
    }
    return;
  }
  throw new UsageError('Usage: lyrcloud queues list|create|send|dead|replay|purge|delete');
}

function printDomain(d) {
  const color = d.status === 'verified' ? green : d.status === 'failed' ? red : yellow;
  console.log(`${bold(d.domain)}  ${color(d.status)}${d.dnsManaged ? dim('  · DNS records added on Lyrcloud DNS') : ''}`);
  if (d.status !== 'verified') {
    console.log(dim(d.dnsManaged ? '\n  SES usually sees the records within a few minutes.' : '\n  Add these records at your DNS provider:'));
    if (!d.dnsManaged) table(d.records.map((r) => [r.type, r.name, r.value, r.optional ? dim('recommended') : '']), ['TYPE', 'NAME', 'VALUE', '']);
  }
}

async function emailCommand([action, domain], flags) {
  if (!action || action === 'list' || action === 'ls') {
    const { domains, usage, paused, plan } = await api('GET', '/email');
    if (paused) warn(`Sending is paused: ${paused.reason} Contact support to start again.`);
    if (domains.length) {
      table(domains.map((d) => [d.domain, d.status === 'verified' ? green(d.status) : d.status === 'failed' ? red(d.status) : yellow(d.status), d.dnsManaged ? 'Lyrcloud DNS' : dim('your DNS'), relativeTime(d.createdAt)]), ['DOMAIN', 'STATUS', 'DNS', 'ADDED']);
    } else {
      console.log(`No sending domains yet. Add one with ${bold('lyrcloud email add example.com')}.`);
    }
    const l = usage.limits;
    console.log(dim(`\n${domains.length} of ${l.domains} domains on the ${plan} plan · ${usage.month}: ${compactNumber(usage.sent)} of ${compactNumber(l.monthly)} emails · today ${usage.today} of ${compactNumber(l.daily)}`));
    console.log(dim(`Past the monthly allowance: $1 per 1,000 from Lyrcloud credit${usage.overCents ? ` (${money(usage.overCents)} so far)` : ''}.`));
    return;
  }
  if (action === 'send') {
    const message = { from: flags.from, to: flags.to, subject: flags.subject, text: typeof flags.text === 'string' ? flags.text : undefined, html: typeof flags.html === 'string' ? flags.html : undefined };
    if (typeof flags.cc === 'string') message.cc = flags.cc;
    if (typeof flags['reply-to'] === 'string') message.replyTo = flags['reply-to'];
    if (!message.from || !message.to || !message.subject || (!message.text && !message.html)) throw new UsageError('Usage: lyrcloud email send --from you@yourdomain.com --to them@example.com --subject "Hi" --text "Hello"');
    const out = await api('POST', '/email/send', { body: message });
    ok(`Sent to ${out.recipients} recipient${out.recipients === 1 ? '' : 's'} (${dim(out.id)}).`);
    return;
  }
  need(domain, `email ${action} <domain>`);
  if (action === 'add') {
    const { domain: d } = await api('PUT', `/email/domains/${enc(domain)}`);
    printDomain(d);
    if (d.status !== 'verified') console.log(dim(`\nCheck with lyrcloud email status ${d.domain}. Then add "email": "EMAIL" to ${CONFIG_FILE} and call env.EMAIL.send().`));
    return;
  }
  if (action === 'status') {
    const { domain: d } = await api('GET', `/email/domains/${enc(domain)}`);
    printDomain(d);
    if (d.status === 'verified') console.log(dim(`\nReady. Send from any address @${d.domain} with env.EMAIL.send() or lyrcloud email send.`));
    return;
  }
  if (action === 'remove' || action === 'rm' || action === 'delete') {
    await api('DELETE', `/email/domains/${enc(domain)}`);
    ok(`${bold(domain)} can no longer send email through Lyrcloud.`);
    return;
  }
  throw new UsageError('Usage: lyrcloud email list|add|status|remove|send');
}

async function vectorsCommand([action, name, ...rest], flags) {
  if (!action || action === 'list' || action === 'ls') {
    const { indexes, usage, plan } = await api('GET', '/vectors');
    if (indexes.length) {
      table(indexes.map((i) => [i.name, String(i.dimensions), i.metric, i.model || dim('your vectors'), relativeTime(i.createdAt)]), ['NAME', 'DIMENSIONS', 'METRIC', 'EMBEDS WITH', 'CREATED']);
    } else {
      console.log(`No vector indexes yet. Make one with ${bold('lyrcloud vectors create docs --model titan-embed-v2')}.`);
    }
    const l = usage.limits;
    console.log(dim(`\n${indexes.length} of ${l.indexes} indexes on the ${plan} plan · ${usage.month}: ${compactNumber(usage.writes)} of ${compactNumber(l.writes)} writes, ${compactNumber(usage.queries)} of ${compactNumber(l.queries)} queries`));
    return;
  }
  need(name, `vectors ${action} <name>`);
  const path = `/vectors/${enc(name)}`;
  const vectorOrText = (text) => {
    if (text.trim().startsWith('[')) {
      try {
        return JSON.parse(text);
      } catch {
        throw new UsageError('That looks like a vector but isn’t valid JSON. Use [0.1, 0.2, …].');
      }
    }
    return text;
  };
  const jsonFlag = (flag) => {
    if (typeof flags[flag] !== 'string') return undefined;
    try {
      return JSON.parse(flags[flag]);
    } catch {
      throw new UsageError(`--${flag} must be JSON, such as '{"lang":"en"}'.`);
    }
  };
  if (action === 'create' || action === 'new') {
    const body = { metric: typeof flags.metric === 'string' ? flags.metric : undefined, model: typeof flags.model === 'string' ? flags.model : undefined, dimensions: flags.dimensions ? Number(flags.dimensions) : undefined };
    if (!body.model && !body.dimensions) throw new UsageError('Usage: lyrcloud vectors create <name> --model titan-embed-v2 (stores text) or --dimensions 768 (your own vectors)');
    const { index } = await api('PUT', path, { body });
    ok(`Made ${bold(index.name)}: ${index.dimensions} dimensions, ${index.metric}${index.model ? `, embeds text with ${index.model}` : ''}. Bind it with ${bold(`"vectors": { "VECTORS": "${index.name}" }`)}.`);
    return;
  }
  if (action === 'add' || action === 'upsert') {
    const [id, ...words] = rest;
    if (!id || !words.length) throw new UsageError('Usage: lyrcloud vectors add <name> <id> <text or [numbers]> [--metadata \'{"k":"v"}\']');
    const value = vectorOrText(words.join(' '));
    const item = { id, metadata: jsonFlag('metadata'), ...(Array.isArray(value) ? { values: value } : { text: value }) };
    await api('POST', `${path}/upsert`, { body: { vectors: [item] } });
    ok(`Stored ${bold(id)} in ${name}.`);
    return;
  }
  if (action === 'import') {
    if (typeof flags.file !== 'string') throw new UsageError('Usage: lyrcloud vectors import <name> --file items.jsonl (one { "id", "text" | "values", "metadata" } per line)');
    const items = readFileSync(flags.file, 'utf8').split('\n').filter((line) => line.trim()).map((line, i) => {
      try {
        return JSON.parse(line);
      } catch {
        throw new UsageError(`Line ${i + 1} of ${flags.file} isn’t valid JSON.`);
      }
    });
    let done = 0;
    for (let i = 0; i < items.length; i += 100) {
      await api('POST', `${path}/upsert`, { body: { vectors: items.slice(i, i + 100) } });
      done += Math.min(100, items.length - i);
      process.stdout.write(dim(`\r${done} of ${items.length}`));
    }
    process.stdout.write('\n');
    ok(`Stored ${items.length} item${items.length === 1 ? '' : 's'} in ${name}.`);
    return;
  }
  if (action === 'query' || action === 'search') {
    const text = rest.join(' ');
    if (!text) throw new UsageError('Usage: lyrcloud vectors query <name> <text or [numbers]> [--top-k 5] [--filter \'{"k":"v"}\']');
    const out = await api('POST', `${path}/query`, { body: { vector: vectorOrText(text), topK: flags['top-k'] ? Number(flags['top-k']) : 5, filter: jsonFlag('filter') } });
    if (!out.matches.length) {
      console.log('No matches.');
      return;
    }
    const preview = (m) => {
      const meta = { ...(m.metadata || {}) };
      const t = meta.text;
      delete meta.text;
      return [t ? String(t).replace(/\s+/g, ' ').slice(0, 60) : '', Object.keys(meta).length ? JSON.stringify(meta).slice(0, 50) : ''].filter(Boolean).join(dim(' · '));
    };
    table(out.matches.map((m) => [m.score.toFixed(4), m.id, preview(m)]), ['SCORE', 'ID', 'CONTENT']);
    return;
  }
  if (action === 'remove' || action === 'forget') {
    if (!rest.length) throw new UsageError('Usage: lyrcloud vectors remove <name> <id> [id…]');
    await api('POST', `${path}/delete`, { body: { ids: rest } });
    ok(`Removed ${rest.length} item${rest.length === 1 ? '' : 's'} from ${name}.`);
    return;
  }
  if (action === 'delete' || action === 'rm') {
    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new UsageError(`Add --yes to delete ${name} without a prompt.`);
      const answer = await ask(`Delete the index ${bold(name)} and everything in it? Type the name to confirm: `);
      if (answer !== name) {
        console.log('Nothing deleted.');
        return;
      }
    }
    await api('DELETE', path);
    ok(`Deleted ${bold(name)}.`);
    return;
  }
  throw new UsageError('Usage: lyrcloud vectors list|create|add|import|query|remove|delete');
}

async function realtimeCommand([action, ...rest], flags) {
  const dataOf = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  if (!action || action === 'status' || action === 'list' || action === 'ls') {
    const { url, connections, channels, usage, plan } = await api('GET', '/realtime');
    const l = usage.limits;
    console.log(`${bold('WebSocket URL')}  ${cyan(url)}`);
    console.log(`${bold('Open now')}       ${connections} of ${compactNumber(l.connections)} connections`);
    if (channels.length) {
      console.log('');
      table(channels.map((c) => [c.channel, String(c.connections)]), ['CHANNEL', 'CONNECTIONS']);
    }
    console.log(dim(`\n${plan} plan · ${usage.month}: ${compactNumber(usage.messages)} of ${compactNumber(l.messages)} messages, ${compactNumber(usage.minutes)} of ${compactNumber(l.minutes)} connection-minutes${usage.chargedCents ? ` · ${money(usage.chargedCents)} from credit` : ''}`));
    if (usage.blocked) warn('New connections are paused until you add Lyrcloud credit.');
    if (!channels.length && !connections) console.log(dim(`Try it: ${bold('lyrcloud realtime listen room-1')} here, and ${bold('lyrcloud realtime publish room-1 hello')} in another terminal.`));
    return;
  }
  if (action === 'publish' || action === 'send') {
    const [channel, ...words] = rest;
    if (!channel || !words.length) throw new UsageError('Usage: lyrcloud realtime publish <channel> <json|text>');
    const out = await api('POST', '/realtime/publish', { body: { channel, data: dataOf(words.join(' ')) } });
    ok(`Delivered to ${out.delivered} connection${out.delivered === 1 ? '' : 's'} in ${bold(channel)}.`);
    return;
  }
  if (action === 'who' || action === 'presence') {
    const [channel] = rest;
    need(channel, 'realtime who <channel>');
    const out = await api('GET', `/realtime/channels/${enc(channel)}`);
    if (!out.connections) {
      console.log(`Nobody is in ${bold(channel)}.`);
      return;
    }
    if (out.members.length) table(out.members.map((m) => [m.user, String(m.connections), m.info ? JSON.stringify(m.info).slice(0, 60) : '']), ['USER', 'CONNECTIONS', 'INFO']);
    console.log(dim(`${out.connections} connection${out.connections === 1 ? '' : 's'}${out.anonymous ? `, ${out.anonymous} without a user` : ''}`));
    return;
  }
  if (action === 'token') {
    const body = {
      user: typeof flags.user === 'string' ? flags.user : undefined,
      channels: typeof flags.channels === 'string' ? flags.channels.split(',').map((c) => c.trim()).filter(Boolean) : undefined,
      publish: flags.publish === true ? true : undefined,
      presence: flags.presence === true ? true : undefined,
      ttl: flags.ttl ? Number(flags.ttl) : undefined,
    };
    const out = await api('POST', '/realtime/token', { body });
    console.log(JSON.stringify({ url: out.url, token: out.token, expiresAt: out.expiresAt }, null, 2));
    console.log(dim(`\nIn a page: new LyrRealtime({ url, token }) from <script src="https://www.lyrcloud.com/realtime.js">. In production, make tokens in your function with env.REALTIME.token().`));
    return;
  }
  if (action === 'listen' || action === 'join') {
    if (!rest.length) throw new UsageError('Usage: lyrcloud realtime listen <channel…>');
    const user = typeof flags.user === 'string' ? flags.user : 'cli';
    const rt = new LyrRealtime({ auth: () => api('POST', '/realtime/token', { body: { user, channels: rest, publish: true, presence: true } }) });
    rt.on('status', (status) => console.log(dim(status === 'open' ? `Connected as ${user}. Listening to ${rest.join(', ')}.${process.stdin.isTTY ? ' Type a line to send it; Ctrl+C to stop.' : ''}` : `(${status})`)));
    rt.on('join', (e) => console.log(dim(`${e.user} joined ${e.channel}`)));
    rt.on('leave', (e) => console.log(dim(`${e.user} left ${e.channel}`)));
    rt.on('error', (err) => warn(err.message));
    for (const channel of rest) {
      rt.subscribe(channel, (data, message) => {
        const time = new Date(message.at || Date.now()).toLocaleTimeString();
        console.log(`${dim(time)} ${cyan(channel)} ${message.from ? bold(message.from) : dim('server')}  ${typeof data === 'string' ? data : JSON.stringify(data)}`);
      });
    }
    if (process.stdin.isTTY) {
      process.stdin.setEncoding('utf8');
      let buffer = '';
      process.stdin.on('data', (chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (line) rt.publish(rest[0], dataOf(line)).catch((err) => warn(err.message));
        }
      });
    }
    await new Promise((resolve) => process.once('SIGINT', resolve));
    rt.close();
    console.log('');
    return;
  }
  if (action === 'disconnect' || action === 'kick') {
    const [user] = rest;
    if (!user && !flags.all) throw new UsageError('Usage: lyrcloud realtime disconnect <user>, or --all to close every connection');
    const out = await api('POST', '/realtime/disconnect', { body: { user: user || null } });
    ok(`Closed ${out.closed} connection${out.closed === 1 ? '' : 's'}.`);
    return;
  }
  throw new UsageError('Usage: lyrcloud realtime [status]|publish|listen|who|token|disconnect');
}

const WORKFLOW_COLORS = { complete: green, errored: red, terminated: dim, running: cyan, sleeping: yellow, waiting: yellow, paused: red, queued: dim };
const workflowStatus = (status) => (WORKFLOW_COLORS[status] || ((x) => x))(status);

async function workflowsCommand([action, workflow, id, type], flags) {
  const jsonFlag = (flag) => {
    if (typeof flags[flag] !== 'string') return undefined;
    try {
      return JSON.parse(flags[flag]);
    } catch {
      throw new UsageError(`--${flag} must be JSON, such as '{"email":"ana@example.com"}'.`);
    }
  };
  const showInstances = (list) => {
    if (!list.length) return console.log(dim('No instances yet.'));
    table(list.map((i) => [i.id, workflowStatus(i.status), String(i.steps), i.waitingFor ? `waits for ${i.waitingFor}` : i.wakeAt ? `wakes ${relativeTime(i.wakeAt)}` : i.error ? red(String(i.error).split('\n')[0].slice(0, 50)) : '', relativeTime(i.createdAt)]), ['ID', 'STATUS', 'STEPS', 'NEXT', 'STARTED']);
  };
  if (!action || action === 'list' || action === 'ls') {
    const { workflows, usage, plan } = await api('GET', '/workflows');
    if (workflows.length) table(workflows.map((w) => [w.name, w.fn || red('no function'), relativeTime(w.createdAt)]), ['WORKFLOW', 'RUNS IN', 'CREATED']);
    else console.log(`No workflows yet. Add ${bold('"workflows": { "SIGNUP": "signup" }')} to ${CONFIG_FILE}, export workflows.signup(event, step, env), and deploy.`);
    const l = usage.limits;
    console.log(dim(`\n${workflows.length} of ${l.workflows} workflows on the ${plan} plan · ${usage.month}: ${compactNumber(usage.steps)} of ${compactNumber(l.steps)} steps, ${compactNumber(usage.instances)} instances started${usage.chargedCents ? ` · ${money(usage.chargedCents)} from credit` : ''}`));
    return;
  }
  need(workflow, `workflows ${action} <workflow>`);
  const base = `/workflows/${enc(workflow)}`;
  if (action === 'runs' || action === 'instances') {
    showInstances((await api('GET', `${base}/instances`)).instances);
    return;
  }
  if (action === 'start' || action === 'run' || action === 'create') {
    const out = await api('POST', `${base}/instances`, { body: { id: typeof flags.id === 'string' ? flags.id : undefined, params: jsonFlag('params') } });
    ok(`Started ${bold(out.id)}. Follow it with ${bold(`lyrcloud workflows status ${workflow} ${out.id}`)}.`);
    return;
  }
  if (action === 'delete' || action === 'rm') {
    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new UsageError(`Add --yes to delete ${workflow} without a prompt.`);
      const answer = await ask(`Delete the workflow ${bold(workflow)} and stop its unfinished instances? Type the name to confirm: `);
      if (answer !== workflow) {
        console.log('Nothing deleted.');
        return;
      }
    }
    await api('DELETE', base);
    ok(`Deleted ${bold(workflow)}.`);
    return;
  }
  need(id, `workflows ${action} ${workflow} <id>`);
  const path = `${base}/instances/${enc(id)}`;
  if (action === 'status' || action === 'show') {
    const { instance: i } = await api('GET', path);
    console.log(`${bold(i.id)}  ${workflowStatus(i.status)}${i.waitingFor ? dim(` · waits for ${i.waitingFor} until ${new Date(i.wakeAt).toLocaleString()}`) : i.wakeAt ? dim(` · wakes ${new Date(i.wakeAt).toLocaleString()}`) : ''}`);
    if (i.params !== null) console.log(dim(`params  ${JSON.stringify(i.params).slice(0, 200)}`));
    if (i.reason) warn(i.reason);
    if (i.stepLog?.length) {
      console.log('');
      const stepColor = (status) => ({ done: green, failed: red }[status] || yellow)(status);
      table(i.stepLog.map((st) => [st.step, stepColor(st.status), String(st.attempts || ''), st.error ? red(String(st.error).slice(0, 60)) : st.result !== undefined && st.result !== null ? JSON.stringify(st.result).slice(0, 60) : '']), ['STEP', 'STATUS', 'TRIES', 'RESULT']);
    }
    if (i.status === 'complete') console.log(`\n${green('output')}  ${JSON.stringify(i.output)}`);
    if (i.error) console.log(`\n${red('error')}  ${i.error}`);
    return;
  }
  if (action === 'event' || action === 'send') {
    if (!type) throw new UsageError('Usage: lyrcloud workflows event <workflow> <id> <type> [--payload \'{}\']');
    await api('POST', `${path}/events`, { body: { type, payload: jsonFlag('payload') } });
    ok(`Sent ${bold(type)} to ${id}.`);
    return;
  }
  if (action === 'terminate' || action === 'stop') {
    await api('POST', `${path}/terminate`);
    ok(`Terminated ${bold(id)}.`);
    return;
  }
  if (action === 'resume') {
    await api('POST', `${path}/resume`);
    ok(`Resumed ${bold(id)}.`);
    return;
  }
  throw new UsageError('Usage: lyrcloud workflows [list]|runs|start|status|event|terminate|resume|delete');
}

const IMAGE_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml' };

async function imagesCommand([action, id, variant], flags) {
  const showImage = (i) => {
    console.log(`${bold(i.id)}  ${i.status === 'ready' ? green('ready') : yellow(i.status)}${i.private ? dim(' · private') : ''}${i.width ? dim(` · ${i.width}×${i.height} ${i.format}`) : ''}${i.bytes ? dim(` · ${formatBytes(i.bytes)}`) : ''}`);
    if (i.metadata) console.log(dim(`metadata  ${JSON.stringify(i.metadata)}`));
    if (i.urls) for (const [name, url] of Object.entries(i.urls)) console.log(`  ${name.padEnd(10)} ${cyan(url)}`);
    else if (i.private && i.status === 'ready') console.log(dim(`Private: make a link with ${bold(`lyrcloud images url ${i.id}`)}.`));
    if (i.status === 'ready') console.log(dim(`Any size: ${i.base}w=400,h=300,fit=cover`));
  };
  if (!action || action === 'list' || action === 'ls') {
    const { images, usage, deliveryUrl, cursor } = await api('GET', '/images');
    if (images.length) table(images.map((i) => [i.id, i.status === 'ready' ? green('ready') : yellow(i.status), i.width ? `${i.width}×${i.height}` : '', i.format || '', i.private ? 'private' : 'public', relativeTime(i.createdAt)]), ['ID', 'STATUS', 'SIZE', 'FORMAT', 'ACCESS', 'UPLOADED']);
    else console.log(`No images yet. Try ${bold('lyrcloud images upload photo.jpg')}.`);
    if (cursor) console.log(dim('…and more. The dashboard lists every one.'));
    const l = usage.limits;
    console.log(dim(`\nDelivery: ${deliveryUrl}<id>/<variant> · ${compactNumber(usage.images)} of ${compactNumber(l.images)} images · ${usage.month}: ${compactNumber(usage.transforms)} of ${compactNumber(l.transforms)} transforms${usage.chargedCents ? ` · ${money(usage.chargedCents)} from credit` : ''}`));
    return;
  }
  if (action === 'upload' || action === 'add') {
    const source = id;
    need(source, 'images upload <file|https-url>');
    let metadata;
    if (typeof flags.metadata === 'string') {
      try {
        metadata = JSON.parse(flags.metadata);
      } catch {
        throw new UsageError(`--metadata must be JSON, such as '{"alt":"A red bike"}'.`);
      }
    }
    const options = { id: typeof flags.id === 'string' ? flags.id : undefined, metadata, private: flags.private === true ? true : undefined };
    if (/^https?:\/\//i.test(source)) {
      const { image } = await api('POST', '/images', { body: { url: source, ...options } });
      ok(`Uploaded ${bold(image.id)}.`);
      showImage(image);
      return;
    }
    if (!existsSync(source)) throw new UsageError(`There is no file ${source}.`);
    const type = IMAGE_TYPES[path.extname(source).slice(1).toLowerCase()];
    if (!type) throw new UsageError('Upload a JPEG, PNG, WebP, GIF, AVIF, HEIC, TIFF or SVG file.');
    const bytes = readFileSync(source);
    if (bytes.length > 20 * 1024 * 1024) throw new UsageError('Images can be at most 20 MB.');
    // Straight to storage with a one-time form, then wait for Lyrcloud to check it.
    const form = await api('POST', '/images/direct-upload', { body: options });
    const body = new FormData();
    for (const [k, v] of Object.entries(form.fields)) body.append(k, v);
    body.append('Content-Type', type);
    body.append('file', new Blob([bytes], { type }), path.basename(source));
    const res = await fetch(form.uploadURL, { method: 'POST', body });
    if (!res.ok) throw new Error(`The upload was refused (${res.status}).`);
    for (let tries = 0; tries < 30; tries += 1) {
      const image = await api('GET', `/images/${enc(form.id)}`).then((out) => out.image).catch((err) => {
        if (err instanceof ApiError && err.status === 404) throw new Error('Lyrcloud couldn’t read that file as an image.');
        throw err;
      });
      if (image.status === 'ready') {
        ok(`Uploaded ${bold(image.id)} (${formatBytes(bytes.length)}).`);
        showImage(image);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`The upload is still being checked. See it with lyrcloud images show ${form.id}.`);
  }
  need(id, `images ${action} <id>`);
  const base = `/images/${enc(id)}`;
  if (action === 'show' || action === 'get' || action === 'info') {
    showImage((await api('GET', base)).image);
    return;
  }
  if (action === 'url' || action === 'link') {
    const { image } = await api('GET', base);
    const name = variant || 'public';
    if (!image.private && flags.expires === undefined) {
      console.log(`${image.base}${name}`);
      return;
    }
    const expiresIn = flags.expires === undefined ? 3600 : Number(flags.expires);
    const out = await api('POST', `${base}/signed-url`, { body: { variant: name, expiresIn } });
    console.log(out.url);
    console.error(dim(`Works until ${new Date(out.expiresAt).toLocaleString()}.`));
    return;
  }
  if (action === 'private' || action === 'public') {
    const { image } = await api('POST', base, { body: { private: action === 'private' } });
    ok(`${bold(image.id)} is ${action} now.${action === 'private' ? ' Copies on the CDN are being removed.' : ''}`);
    return;
  }
  if (action === 'delete' || action === 'rm') {
    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new UsageError(`Add --yes to delete ${id} without a prompt.`);
      const answer = await ask(`Delete the image ${bold(id)} and every size made from it? Type the id to confirm: `);
      if (answer !== id) {
        console.log('Nothing deleted.');
        return;
      }
    }
    await api('DELETE', base);
    ok(`Deleted ${bold(id)}.`);
    return;
  }
  throw new UsageError('Usage: lyrcloud images [list]|upload|show|url|private|public|delete');
}

async function browserCommand([action, target, ...rest], flags) {
  if (!action || action === 'status' || action === 'usage') {
    const { usage, plan } = await api('GET', '/browser');
    const hours = (s) => `${(s / 3600).toFixed(s < 36_000 ? 2 : 0)} h`;
    console.log(`${usage.month}: ${bold(hours(usage.seconds))} of ${hours(usage.limits.seconds)} browser time on the ${plan} plan · ${compactNumber(usage.renders)} renders · ${usage.limits.concurrent} at a time${usage.chargedCents ? ` · ${money(usage.chargedCents)} from credit` : ''}`);
    console.log(dim(`Try it: ${bold('lyrcloud browser screenshot https://example.com')}`));
    return;
  }
  const kinds = { screenshot: 'screenshot', shot: 'screenshot', pdf: 'pdf', html: 'content', content: 'content', scrape: 'scrape' };
  const kind = kinds[action];
  if (!kind) throw new UsageError('Usage: lyrcloud browser [status]|screenshot|pdf|html|scrape');
  need(target, `browser ${action} <url|file.html>`);
  const source = /^https?:\/\//i.test(target) ? { url: target } : existsSync(target) ? { html: readFileSync(target, 'utf8') } : null;
  if (!source) throw new UsageError(`${target} is neither a URL (https://…) nor an HTML file here.`);
  const num = (flag) => (flags[flag] === undefined ? undefined : Number(flags[flag]));
  const body = { ...source };
  if (flags.width || flags.height) body.viewport = { width: num('width') || 1280, height: num('height') || 800 };
  if (typeof flags.wait === 'string') body.waitUntil = flags.wait;
  if (kind === 'screenshot') {
    body.type = typeof flags.type === 'string' ? flags.type : 'png';
    if (flags['full-page']) body.fullPage = true;
    if (typeof flags.selector === 'string') body.selector = flags.selector;
  }
  if (kind === 'pdf') {
    if (typeof flags.format === 'string') body.format = flags.format;
    if (flags.landscape) body.landscape = true;
  }
  if (kind === 'scrape') {
    if (!rest.length) throw new UsageError('Usage: lyrcloud browser scrape <url> title=h1 links=a');
    body.selectors = Object.fromEntries(rest.map((pair) => {
      const at = pair.indexOf('=');
      if (at < 1) throw new UsageError(`Write selectors as name=css, such as title=h1 (not ${pair}).`);
      return [pair.slice(0, at), pair.slice(at + 1)];
    }));
  }
  const out = await api('POST', `/browser/${kind}`, { body });
  const took = dim(`${(out.durationMs / 1000).toFixed(1)} s, billed ${out.billedMs / 1000} s${out.status ? ` · HTTP ${out.status}` : ''}${out.title ? ` · ${out.title.slice(0, 60)}` : ''}`);
  if (kind === 'content') {
    process.stdout.write(out.text.endsWith('\n') ? out.text : `${out.text}\n`);
    console.error(took);
    return;
  }
  if (kind === 'scrape') {
    console.log(JSON.stringify(out.result, null, 2));
    console.error(took);
    return;
  }
  const ext = kind === 'pdf' ? 'pdf' : body.type === 'jpeg' ? 'jpg' : body.type;
  const file = typeof flags.out === 'string' ? flags.out : typeof flags.output === 'string' ? flags.output : `${kind}-${Date.now()}.${ext}`;
  const bytes = Buffer.from(out.data, 'base64');
  writeFileSync(file, bytes);
  ok(`Saved ${bold(file)} (${formatBytes(bytes.length)}). ${took}`);
}

const CHALLENGE_SCRIPT = 'https://www.lyrcloud.com/challenge.js';
function challengeSnippet(sitekey) {
  return `<script src="${CHALLENGE_SCRIPT}" async defer></script>\n<form method="post" action="/signup">\n  <!-- … your fields … -->\n  <div class="lyr-challenge" data-sitekey="${sitekey}"></div>\n  <button type="submit">Sign up</button>\n</form>`;
}
function challengeBody(flags) {
  const body = {};
  if (typeof flags.name === 'string') body.name = flags.name;
  if (typeof flags.difficulty === 'string') body.difficulty = flags.difficulty;
  if (typeof flags.hosts === 'string') body.hosts = flags.hosts.split(',').map((h) => h.trim()).filter(Boolean);
  return body;
}

async function challengeCommand([action, target], flags) {
  const site = (key) => `/challenge/sites/${encodeURIComponent(need(key, `challenge ${action} <sitekey>`))}`;
  const showSecret = (secret) => {
    console.log(`  Secret   ${bold(secret)}`);
    console.log(dim('  Shown once. Keep it on your server (lyrcloud secrets set CHALLENGE_SECRET) and never in the page.'));
  };
  if (!action || action === 'list' || action === 'ls' || action === 'status') {
    const { sites, usage, plan } = await api('GET', '/challenge');
    console.log(`${usage.month}: ${bold(compactNumber(usage.verifications))} of ${compactNumber(usage.limits.verifications)} verifications on the ${plan} plan · ${compactNumber(usage.failed)} failed${usage.chargedCents ? ` · ${money(usage.chargedCents)} from credit` : ''} · ${sites.length} of ${usage.limits.sites} sites`);
    if (!sites.length) {
      console.log(dim(`No sites yet. Make one: ${bold('lyrcloud challenge create --name Shop --hosts shop.example.com')}`));
      return;
    }
    for (const s of sites) console.log(`  ${bold(s.sitekey)}  ${s.name}  ${dim(`${s.difficulty} · ${s.hosts.length ? s.hosts.join(', ') : 'any host'}`)}`);
    return;
  }
  if (action === 'create' || action === 'new' || action === 'add') {
    const { site: made, secret } = await api('POST', '/challenge/sites', { body: challengeBody(flags) });
    ok(`Made ${bold(made.name)} (${made.difficulty}${made.hosts.length ? `, ${made.hosts.join(', ')}` : ', any host'}).`);
    console.log(`  Sitekey  ${bold(made.sitekey)}  ${dim('(public: it goes in the page)')}`);
    showSecret(secret);
    console.log(`\n${challengeSnippet(made.sitekey)}\n`);
    console.log(dim(`A new site answers puzzles within a couple of minutes. On submit, check the token server-side with env.CHALLENGE.verify(token) or POST ${CHALLENGE_URL}/v1/verify (secret + response).`));
    return;
  }
  if (action === 'update' || action === 'set') {
    const body = challengeBody(flags);
    if (!Object.keys(body).length) throw new UsageError('Give --name, --hosts or --difficulty to change.');
    const { site: next } = await api('POST', site(target), { body });
    ok(`Updated ${bold(next.name)}: ${next.difficulty}, ${next.hosts.length ? next.hosts.join(', ') : 'any host'}.`);
    return;
  }
  if (action === 'rotate' || action === 'rotate-secret') {
    const { secret } = await api('POST', `${site(target)}/rotate-secret`);
    ok(`New secret for ${bold(target)}. The old one no longer works.`);
    showSecret(secret);
    return;
  }
  if (action === 'snippet' || action === 'embed') {
    need(target, 'challenge snippet <sitekey>');
    console.log(challengeSnippet(target));
    return;
  }
  if (action === 'verify' || action === 'check') {
    const out = await api('POST', '/challenge/verify', { body: { response: need(target, 'challenge verify <token>') } });
    console.log(JSON.stringify(out, null, 2));
    if (!out.success) process.exitCode = 1;
    return;
  }
  if (action === 'delete' || action === 'rm' || action === 'remove') {
    const path = site(target);
    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new UsageError(`Add --yes to delete ${target} without a prompt.`);
      const answer = await ask(`Delete the challenge site ${bold(target)}? Forms using it stop passing. Type the sitekey to confirm: `);
      if (answer !== target) {
        console.log('Nothing deleted.');
        return;
      }
    }
    await api('DELETE', path);
    ok(`Deleted ${bold(target)}.`);
    return;
  }
  throw new UsageError('Usage: lyrcloud challenge [list]|create|update|rotate|snippet|verify|delete');
}

const STATUS_DOT = { up: '●', down: '●', pending: '◌', paused: '❙❙' };
function statusText(status, width = 0) {
  const label = `${STATUS_DOT[status] || '◌'} ${status}`.padEnd(width);
  return status === 'up' ? green(label) : status === 'down' ? red(label) : dim(label);
}
function monitorBody(flags, url) {
  const body = {};
  if (url) body.url = url;
  for (const k of ['name', 'expect', 'keyword', 'method', 'webhook']) if (typeof flags[k] === 'string') body[k] = flags[k];
  for (const k of ['interval', 'timeout']) if (flags[k] !== undefined) body[k] = Number(flags[k]);
  if (typeof flags.emails === 'string') body.emails = flags.emails.split(',').map((e) => e.trim()).filter(Boolean);
  if (flags.absent) body.keywordMode = 'absent';
  return body;
}
const sparkline = (values) => values.map((v) => (v === null ? dim('·') : v >= 100 ? green('▇') : v >= 99 ? yellow('▅') : red('▂'))).join('');

async function monitorsCommand([action, target, ...rest], flags) {
  const one = (id) => `/monitors/${encodeURIComponent(need(id, `monitors ${action} <id>`))}`;
  if (!action || action === 'list' || action === 'ls' || action === 'status') {
    const { monitors, limits, plan } = await api('GET', '/monitors');
    console.log(`${monitors.length} of ${limits.monitors} monitors on the ${plan} plan ${dim(`(checks as often as every ${limits.minInterval} min)`)}`);
    if (!monitors.length) {
      console.log(dim(`Add one: ${bold('lyrcloud monitors add https://example.com')}`));
      return;
    }
    for (const m of monitors) {
      const uptime = m.uptime24h === null ? dim('  —   ') : `${m.uptime24h.toFixed(2).padStart(6)}%`;
      const ms = m.last?.ms !== undefined && m.last ? `${m.last.ms} ms` : '';
      console.log(`  ${statusText(m.status, 10)} ${bold(m.id)}  ${uptime}  ${m.name}  ${dim(`${m.url} · every ${m.interval} min${ms ? ` · ${ms}` : ''}`)}`);
      if (m.status === 'down' && m.lastError) console.log(`      ${red(m.lastError)} ${dim(`since ${new Date(m.since).toLocaleString()}`)}`);
    }
    return;
  }
  if (action === 'add' || action === 'create' || action === 'new') {
    const { monitor } = await api('POST', '/monitors', { body: monitorBody(flags, need(target, 'monitors add <url>')) });
    ok(`Watching ${bold(monitor.url)} every ${monitor.interval} min as ${bold(monitor.id)}.`);
    console.log(dim(`Alerts go to ${monitor.emails.length ? monitor.emails.join(', ') : 'your account email'}${monitor.webhook ? ' and your webhook' : ''} when it goes down (2 failed checks in a row) and when it comes back.`));
    return;
  }
  if (action === 'show' || action === 'get' || action === 'info') {
    const range = typeof flags.range === 'string' ? flags.range : '24h';
    const d = await api('GET', `${one(target)}?range=${encodeURIComponent(range)}`);
    const m = d.monitor;
    console.log(`${bold(m.name)}  ${statusText(m.status)}  ${dim(m.url)}`);
    console.log(`  Every ${m.interval} min · ${m.method} · expect ${m.expect}${m.keyword ? ` · ${m.keywordMode === 'absent' ? 'without' : 'with'} “${m.keyword}”` : ''} · timeout ${m.timeout} s`);
    console.log(`  Uptime (${range}): ${d.uptime === null ? 'no checks yet' : bold(`${d.uptime}%`)}${d.last ? ` · last ${d.last.ok ? green('ok') : red(d.last.error || 'failed')} in ${d.last.ms} ms at ${new Date(d.last.at).toLocaleTimeString()}` : ''}`);
    if (d.history.length) console.log(`  ${sparkline(d.history.slice(-72).map((h) => (h.checks ? (h.ups / h.checks) * 100 : null)))} ${dim('hourly')}`);
    for (const i of d.incidents) console.log(`  ${red('outage')} ${new Date(i.start).toLocaleString()} → ${i.end ? new Date(i.end).toLocaleString() : bold('ongoing')} ${dim(i.error || '')}`);
    return;
  }
  if (action === 'update' || action === 'set' || action === 'edit') {
    const body = monitorBody(flags, typeof flags.url === 'string' ? flags.url : undefined);
    if (!Object.keys(body).length) throw new UsageError('Give something to change, such as --interval 1 or --keyword "Add to cart".');
    const { monitor } = await api('POST', one(target), { body });
    ok(`Updated ${bold(monitor.name)}.`);
    return;
  }
  if (action === 'pause' || action === 'resume') {
    const { monitor } = await api('POST', one(target), { body: { paused: action === 'pause' } });
    ok(`${action === 'pause' ? 'Paused' : 'Resumed'} ${bold(monitor.name)}.`);
    return;
  }
  if (action === 'test' || action === 'check') {
    need(target, 'monitors test <id|url>');
    const { result } = /^https?:\/\//i.test(target) ? await api('POST', '/monitors/test', { body: monitorBody(flags, target) }) : await api('POST', `${one(target)}/test`);
    if (result.ok) ok(`Up: HTTP ${result.status} in ${result.ms} ms.`);
    else {
      console.log(red(`✗ Down: ${result.error}`) + dim(` (${result.ms} ms)`));
      process.exitCode = 1;
    }
    return;
  }
  if (action === 'incidents' || action === 'outages') {
    const { incidents } = await api('GET', '/monitors/incidents');
    if (!incidents.length) return console.log(green('No outages in the last 90 days.'));
    for (const i of incidents) console.log(`  ${i.end ? dim('resolved') : red('ongoing ')} ${bold(i.name)}  ${new Date(i.start).toLocaleString()}${i.end ? ` → ${new Date(i.end).toLocaleString()}` : ''}  ${dim(i.error || '')}`);
    return;
  }
  if (action === 'delete' || action === 'rm' || action === 'remove') {
    const path = one(target);
    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new UsageError(`Add --yes to delete ${target} without a prompt.`);
      const answer = await ask(`Delete the monitor ${bold(target)} and its history? Type the id to confirm: `);
      if (answer !== target) return console.log('Nothing deleted.');
    }
    await api('DELETE', path);
    ok(`Deleted ${bold(target)}.`);
    return;
  }
  if (action === 'pages') {
    const { pages } = await api('GET', '/monitors');
    if (!pages.length) return console.log(dim(`No status pages yet. Make one: ${bold('lyrcloud monitors page create acme-status --monitors <id>,<id>')}`));
    for (const p of pages) console.log(`  ${bold(p.slug)}  ${p.title}  ${dim(`${p.monitors.length} monitors · ${p.url}`)}`);
    return;
  }
  if (action === 'page') {
    const [slug] = rest;
    const sub = target;
    const ids = typeof flags.monitors === 'string' ? flags.monitors.split(',').map((x) => x.trim()).filter(Boolean) : undefined;
    if (sub === 'create' || sub === 'add') {
      const { page } = await api('POST', '/monitors/pages', { body: { slug: need(slug, 'monitors page create <slug> --monitors id,id'), title: typeof flags.title === 'string' ? flags.title : undefined, monitors: ids || [] } });
      ok(`Status page ${bold(page.title)} is live at ${bold(page.url)}`);
      console.log(dim(`Badge for your README: https://d2h5lrq5vx7ndf.cloudfront.net/status/${page.slug}/badge.svg`));
      return;
    }
    if (sub === 'update' || sub === 'set') {
      const { page } = await api('POST', `/monitors/pages/${encodeURIComponent(need(slug, 'monitors page update <slug>'))}`, { body: { ...(typeof flags.title === 'string' ? { title: flags.title } : {}), ...(ids ? { monitors: ids } : {}) } });
      ok(`Updated ${bold(page.url)}`);
      return;
    }
    if (sub === 'delete' || sub === 'rm') {
      await api('DELETE', `/monitors/pages/${encodeURIComponent(need(slug, 'monitors page delete <slug>'))}`);
      ok(`Deleted the status page ${bold(slug)}.`);
      return;
    }
    throw new UsageError('Usage: lyrcloud monitors page create|update|delete <slug>');
  }
  throw new UsageError('Usage: lyrcloud monitors [list]|add|show|update|pause|resume|test|incidents|delete|pages|page');
}

// Lyrcloud Links: short links on the shared domain or your own, with click counts.
function printQr(text) {
  return import('../lib/qrcode.mjs').then(({ default: qrcode }) => {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const dark = (r, c) => r >= 0 && c >= 0 && r < n && c < n && qr.isDark(r, c);
    for (let r = -2; r < n + 2; r += 2) {
      let line = '  ';
      for (let c = -2; c < n + 2; c += 1) {
        const top = dark(r, c);
        const bottom = dark(r + 1, c);
        line += top && bottom ? ' ' : top ? '▄' : bottom ? '▀' : '█';
      }
      console.log(line);
    }
  });
}
async function linkIdOf(target, usage) {
  need(target, usage);
  if (/^lk_/.test(target)) return target;
  const { links } = await api('GET', '/links');
  const bare = target.replace(/^https?:\/\//, '');
  const found = links.find((l) => l.slug === target || l.url.replace(/^https?:\/\//, '') === bare);
  if (!found) throw new UsageError(`No link ${target}. See ${bold('lyrcloud links')}.`);
  return found.id;
}
const domainStatus = (status) => (status === 'live' ? green(`● ${status}`) : status === 'failed' ? red(`● ${status}`) : dim(`◌ ${status}`));
const linkBar = (n, max, width = 24) => '█'.repeat(max ? Math.max(n ? 1 : 0, Math.round((n / max) * width)) : 0);

async function linksCommand([action, target, ...rest], flags) {
  const str = (key) => (typeof flags[key] === 'string' ? flags[key] : undefined);
  if (!action || action === 'list' || action === 'ls') {
    const { links, domains, usage, plan } = await api('GET', '/links');
    const { limits } = usage;
    console.log(`${links.length} of ${limits.links.toLocaleString()} links on the ${plan} plan ${dim(`· ${usage.clicks.toLocaleString()} of ${limits.clicks.toLocaleString()} clicks this month`)}`);
    if (!links.length) console.log(dim(`Make one: ${bold('lyrcloud links create https://example.com/a/very/long/page')}`));
    for (const l of links) console.log(`  ${bold(l.url.replace(/^https:\/\//, ''))}  ${String(l.clicks).padStart(6)} ${dim('clicks')}  ${dim('→')} ${l.target.length > 60 ? `${l.target.slice(0, 59)}…` : l.target}  ${dim(l.id)}`);
    if (domains.length) {
      console.log(bold('\nDomains'));
      for (const d of domains) console.log(`  ${d.domain}  ${domainStatus(d.status)}`);
    }
    return;
  }
  if (action === 'create' || action === 'add' || action === 'new' || action === 'shorten') {
    const { link } = await api('POST', '/links', { body: { target: need(target, 'links create <url> [--slug name] [--domain go.you.com]'), slug: str('slug'), domain: str('domain'), title: str('title') } });
    ok(`${bold(link.url)} → ${link.target}`);
    if (flags.qr) await printQr(link.url);
    return;
  }
  if (action === 'show' || action === 'get' || action === 'stats' || action === 'info') {
    const id = await linkIdOf(target, 'links show <slug|id>');
    const days = Number(str('days') || str('range')?.replace(/d$/, '') || 30);
    const { link, stats } = await api('GET', `/links/${encodeURIComponent(id)}?days=${days}`);
    console.log(`${bold(link.url)}  ${dim('→')} ${link.target}${link.title ? dim(`  “${link.title}”`) : ''}`);
    console.log(`  ${bold(link.clicks.toLocaleString())} clicks in all · ${bold(stats.clicks.toLocaleString())} in the last ${days} days ${dim('(counted every 15 minutes)')}`);
    const max = Math.max(...stats.byDay.map((d) => d.clicks));
    if (max) console.log(`  ${stats.byDay.map((d) => (d.clicks ? '▁▂▃▄▅▆▇█'[Math.min(7, Math.floor((d.clicks / max) * 7.99))] : dim('·'))).join('')} ${dim('daily')}`);
    for (const [label, list] of [['Countries', stats.countries], ['Devices', stats.devices], ['Referrers', stats.referrers]]) {
      if (!list.length) continue;
      console.log(bold(`  ${label}`));
      const top = list[0].clicks;
      for (const item of list.slice(0, 5)) console.log(`    ${item.name.padEnd(22).slice(0, 22)} ${String(item.clicks).padStart(6)} ${dim(linkBar(item.clicks, top))}`);
    }
    return;
  }
  if (action === 'qr') {
    const id = await linkIdOf(target, 'links qr <slug|id>');
    const { link } = await api('GET', `/links/${encodeURIComponent(id)}?days=7`);
    await printQr(link.url);
    console.log(`  ${bold(link.url)}`);
    return;
  }
  if (action === 'update' || action === 'set' || action === 'edit') {
    const id = await linkIdOf(target, 'links update <slug|id> --to https://…');
    const body = { ...(str('to') || str('target') ? { target: str('to') || str('target') } : {}), ...(str('title') !== undefined ? { title: str('title') } : {}) };
    if (!Object.keys(body).length) throw new UsageError('Give something to change: --to https://new.example.com or --title "Spring sale".');
    const { link } = await api('POST', `/links/${encodeURIComponent(id)}`, { body });
    ok(`${bold(link.url)} → ${link.target} ${dim('(live within a minute)')}`);
    return;
  }
  if (action === 'delete' || action === 'rm' || action === 'remove') {
    const id = await linkIdOf(target, 'links delete <slug|id>');
    if (!flags.yes) {
      if (!process.stdin.isTTY) throw new UsageError(`Add --yes to delete ${target} without a prompt.`);
      const answer = await ask(`Delete ${bold(target)}? Visitors will land on a "link not found" page. Type ${bold('yes')}: `);
      if (answer !== 'yes') return console.log('Nothing deleted.');
    }
    await api('DELETE', `/links/${encodeURIComponent(id)}`);
    ok(`Deleted ${bold(target)}.`);
    return;
  }
  if (action === 'domains' || action === 'domain') {
    const [name] = rest;
    const sub = target || 'list';
    const printDomain = (d) => {
      console.log(`${bold(d.domain)}  ${domainStatus(d.status)}${d.message ? `  ${d.message}` : ''}`);
      if (d.records.length && d.status !== 'live') {
        console.log(dim('  Add these DNS records where the domain is hosted:'));
        for (const r of d.records) console.log(`    ${r.type}  ${r.name}  →  ${r.value}  ${dim(r.purpose)}`);
      }
    };
    if (sub === 'list' || sub === 'ls') {
      const { domains, sharedDomain } = await api('GET', '/links');
      console.log(dim(`Shared domain: ${sharedDomain}`));
      if (!domains.length) return console.log(dim(`Use your own: ${bold('lyrcloud links domains add go.yourbrand.com')}`));
      for (const d of domains) printDomain(d);
      return;
    }
    const path = () => `/links/domains/${encodeURIComponent(need(name, `links domains ${sub} <domain>`))}`;
    if (sub === 'add') {
      const { domain } = await api('POST', '/links/domains', { body: { domain: need(name, 'links domains add <domain>') } });
      printDomain(domain);
      console.log(dim(`Check progress with ${bold(`lyrcloud links domains show ${domain.domain}`)} — certificates usually take a few minutes once the records exist.`));
      return;
    }
    if (sub === 'show' || sub === 'status') return printDomain((await api('GET', path())).domain);
    if (sub === 'root') {
      const result = await api('POST', `${path()}/root`, { body: { target: str('to') || rest[1] || null } });
      ok(result.root ? `${name} now goes to ${result.root}` : `${name} no longer redirects its home page.`);
      return;
    }
    if (sub === 'remove' || sub === 'delete' || sub === 'rm') {
      await api('DELETE', path());
      ok(`Removing ${bold(name)} (its certificate and CDN tenant go within a few minutes).`);
      return;
    }
    throw new UsageError('Usage: lyrcloud links domains [list]|add|show|root|remove <domain>');
  }
  throw new UsageError('Usage: lyrcloud links [list]|create|show|qr|update|delete|domains');
}

async function sitesCommand([action, domain, ip], flags) {
  const str = (key) => (typeof flags[key] === 'string' ? flags[key] : undefined);
  const path = (d, part = '') => `/domains/sites/${encodeURIComponent(need(d, `sites ${action} <domain>`).toLowerCase())}${part}`;
  if (!action || action === 'list' || action === 'ls') {
    const { sites } = await api('GET', '/domains/sites', { sites: true });
    if (!sites.length) return console.log(dim(`No sites yet. Add one on ${bold('https://www.lyrcloud.com/dashboard.html#/sites')}`));
    table(sites.map((s) => [s.domain, s.status, s.cdn ? s.cdn.status : 'off', s.protect?.firewall === 'on' ? 'on' : 'off', s.protect?.attack === 'on' ? 'ON' : 'off']), ['DOMAIN', 'STATUS', 'CDN', 'LYR SHIELD', 'UNDER ATTACK']);
    return;
  }
  if (action === 'security' || action === 'events' || action === 'attacks') {
    const alerts = str('alerts');
    if (alerts) {
      if (!['on', 'off'].includes(alerts)) { process.exitCode = 1; return fail('Use --alerts on or --alerts off.'); }
      const answer = await api('PUT', path(domain, '/security'), { sites: true, body: { alerts: alerts === 'on' } });
      return ok(`Attack emails are ${answer.alerts ? 'on' : 'off'} for ${domain}.`);
    }
    const range = ['24h', '7d', '30d'].includes(str('range')) ? str('range') : '7d';
    const { security: ev, alerts: emailOn } = await api('GET', path(domain, '/security'), { sites: true, query: { range } });
    if (flags.json) return console.log(JSON.stringify(ev, null, 2));
    console.log(`${bold(domain)}  ${bold(ev.blocked.toLocaleString())} requests blocked in ${range} ${dim(`· ${ev.byShield.toLocaleString()} by Lyr Shield, ${ev.byRules.toLocaleString()} by your rules · attack emails ${emailOn ? 'on' : 'off'}`)}`);
    const max = Math.max(0, ...ev.series.map((p) => p.blocked));
    if (max) console.log(`  ${ev.series.map((p) => (p.blocked ? '▁▂▃▄▅▆▇█'[Math.min(7, Math.floor((p.blocked / max) * 7.99))] : dim('·'))).join('')} ${dim(range === '24h' ? 'hourly' : 'daily')}`);
    if (ev.reasons.length) {
      console.log(bold('\nWhat was blocked'));
      for (const r of ev.reasons) console.log(`  ${String(r.blocked).padStart(7)}  ${r.reason} ${dim(r.source)}`);
    }
    if (ev.ips.length) {
      console.log(bold('\nTop IPs'));
      for (const r of ev.ips) console.log(`  ${String(r.blocked).padStart(7)}  ${r.ip}`);
      console.log(dim(`  Block one: lyrcloud sites block ${domain} <ip>`));
    }
    if (ev.recent.length) {
      console.log(bold('\nLatest'));
      table(ev.recent.slice(0, 15).map((r) => [String(r.at).slice(0, 16), r.reason, r.source, r.host, r.ip]), ['TIME (UTC)', 'WHY', 'BY', 'HOST', 'IP']);
    }
    if (!ev.blocked) console.log(dim('Nothing blocked in this period.'));
    return;
  }
  if (action === 'block') {
    const address = need(ip, 'sites block <domain> <ip|cidr>');
    const { site } = await api('GET', path(domain), { sites: true });
    if (site.protect?.ips?.allow?.length) return fail(`${domain} uses an allow list, so everything else is already blocked.`);
    const block = [...new Set([...(site.protect?.ips?.block || []), address])];
    await api('PUT', path(domain, '/protect'), { sites: true, body: { ips: { allow: [], block } } });
    return ok(`${address} is blocked on ${domain}. It reaches every edge location within a minute.`);
  }
  if (action === 'backups') {
    const id = ip;
    if (!id) {
      const b = await api('GET', path(domain, '/backups'), { sites: true });
      if (flags.json) return console.log(JSON.stringify(b, null, 2));
      if (!b.points.length) return console.log(dim('No restore points yet. The first one is made tonight.'));
      table(b.points.map((p) => [p.id, p.kind]), ['RESTORE POINT', 'KIND']);
      return console.log(dim(`\nYour ${b.plan} plan keeps ${b.keep.daily} days${b.keep.monthly ? ` and ${b.keep.monthly} months` : ''}. See one: lyrcloud sites backups ${domain} <point>`));
    }
    const p = await api('GET', path(domain, `/backups/${encodeURIComponent(id)}`), { sites: true });
    if (flags['zone-file']) return process.stdout.write(p.zoneFile);
    if (flags.json) return console.log(JSON.stringify(p, null, 2));
    const rec = (r) => `${r.type} ${r.label} ${dim(r.values.join(', '))}`;
    const r = p.restore;
    if (!r.add.length && !r.remove.length && !r.change.length) console.log(green(`DNS records are the same as on ${id}.`));
    for (const x of r.add) console.log(`${green('+ add back')}  ${rec(x)}`);
    for (const x of r.change) console.log(`${yellow('~ change')}    ${rec(x.before)} → ${x.after.values.join(', ')}`);
    for (const x of r.remove) console.log(`${red('- remove')}    ${rec(x)} ${dim('(added since)')}`);
    if (r.rulesDiffer) console.log(dim('Security rules differ too (restore them with --rules).'));
    return console.log(dim(`\nRestore: lyrcloud sites restore ${domain} ${id}${r.rulesDiffer ? ' [--rules]' : ''}   Zone file: --zone-file`));
  }
  if (action === 'restore') {
    const id = need(ip, 'sites restore <domain> <restore point>');
    const { restored } = await api('POST', path(domain, `/backups/${encodeURIComponent(id)}/restore`), { sites: true, body: { dns: true, rules: flags.rules === true } });
    return ok(`Restored ${restored.dns} DNS change${restored.dns === 1 ? '' : 's'}${restored.rules ? ' and the security rules' : ''} on ${domain} from ${id}.`);
  }
  if (action === 'dmarc') {
    const policy = str('policy');
    if (policy) {
      if (!['none', 'quarantine', 'reject'].includes(policy)) {
        process.exitCode = 1;
        return fail('Use --policy none, quarantine or reject.');
      }
      const { record } = await api('PUT', path(domain, '/dmarc'), { sites: true, body: { policy } });
      return ok(`_dmarc.${domain} TXT "${record}"`);
    }
    const range = ['7d', '30d', '90d'].includes(str('range')) ? str('range') : '30d';
    const d = await api('GET', path(domain, '/dmarc'), { sites: true, query: { range } });
    if (flags.json) return console.log(JSON.stringify(d, null, 2));
    const r = d.dmarc;
    console.log(`${bold(`_dmarc.${domain}`)}  ${d.record ? d.record : dim('no record')}  ${d.reporting ? green('reports come to Lyrcloud') : yellow('not reporting here')}`);
    if (!d.reporting) console.log(dim(`  Send reports here: lyrcloud sites dmarc ${domain} --policy none`));
    if (!r.messages) return console.log(dim(d.reporting ? 'No reports yet: each provider sends one a day, so allow 24–48 hours.' : 'No reports.'));
    const pct = (n, of) => (of ? `${Math.round((n / of) * 100)}%` : '—');
    console.log(`  ${bold(r.messages.toLocaleString())} messages in ${range} · ${bold(pct(r.pass, r.messages))} passed DMARC · ${r.reports} reports ${dim(`(last ${relativeTime(r.lastReportAt)})`)}`);
    console.log(bold('\nSending sources'));
    table(r.sources.map((s) => [s.ip, s.host || '—', s.messages.toLocaleString(), pct(s.pass, s.messages), pct(s.spf, s.messages), pct(s.dkim, s.messages)]), ['IP', 'HOST', 'MESSAGES', 'DMARC', 'SPF', 'DKIM']);
    if (r.reporters.length) console.log(dim(`\nReported by ${r.reporters.map((o) => o.org).join(', ')}`));
    return;
  }
  if (action === 'attack' || action === 'under-attack') {
    const value = ip;
    if (!['on', 'off'].includes(value)) {
      process.exitCode = 1;
      return fail('Use lyrcloud sites attack <domain> on (or off).');
    }
    await api('PUT', path(domain, '/protect'), { sites: true, body: { attack: value } });
    return ok(value === 'on'
      ? `Under Attack mode is on for ${domain}. Visitors' browsers pass a short check first (once a day); bots and floods stop at the edge. Turn it off when it's over: non-browser clients can't get through.`
      : `Under Attack mode is off for ${domain}.`);
  }
  process.exitCode = 1;
  fail(`Unknown sites command: ${action}. Try lyrcloud sites, sites security <domain>, sites block <domain> <ip> or sites attack <domain> on.`);
}

async function auditCommand(_, flags) {
  const limit = Math.min(Number(flags.limit) || 50, 200);
  const { entries, keepDays } = await api('GET', '/domains/audit', { sites: true, query: { limit } });
  if (flags.json) return console.log(JSON.stringify(entries, null, 2));
  if (!entries.length) return console.log(dim('No changes yet.'));
  table(entries.map((e) => [e.at.replace('T', ' ').slice(0, 16), e.ok ? e.action : `${e.action} ${red(`(failed ${e.status})`)}`, e.target || '—', e.actor, `${e.ip} ${dim(e.browser)}`]), ['TIME (UTC)', 'WHAT', 'TARGET', 'WHO', 'FROM']);
  console.log(dim(`\nKept ${keepDays} days. Older entries: the dashboard's Audit log page.`));
}

async function backupsCommand([sub, id, what], flags) {
  const kinds = { daily: 'nightly', monthly: 'monthly', manual: 'by you' };
  if (!sub) {
    const { points, keep, plan } = await api('GET', '/backups');
    if (flags.json) return console.log(JSON.stringify(points, null, 2));
    if (!points.length) return console.log(dim('No backups yet. The first is made tonight at 03:30 UTC, or run `lyrcloud backups now`.'));
    table(points.map((p) => [p.id, kinds[p.kind] || p.kind, p.at.replace('T', ' ').slice(0, 16)]), ['POINT', 'KIND', 'TIME (UTC)']);
    return console.log(dim(`\nYour ${plan} plan keeps ${keep.daily} nightly${keep.monthly ? ` and ${keep.monthly} monthly` : ''} backups, plus your last ${keep.manual} manual ones.`));
  }
  if (sub === 'now') {
    const { point } = await api('POST', '/backups');
    return console.log(`${green('✓')} Backed up as ${bold(point.id)}: ${point.items} items, ${point.files} files.`);
  }
  if (sub === 'show') {
    need(id, 'backups show <point>');
    const p = await api('GET', `/backups/${encodeURIComponent(id)}`);
    if (flags.json) return console.log(JSON.stringify(p, null, 2));
    const rows = [...p.collections.map((c) => [c.restorable ? c.name : dim(c.name), c.label, String(c.count)]), ...p.files.buckets.map((b) => [`files:${b.name}`, `Files in bucket ${b.name}`, String(b.count)])];
    if (!rows.length) return console.log(dim('Nothing in this backup.'));
    table(rows, ['RESTORE WITH', 'WHAT', 'ITEMS']);
    return console.log(dim(`\nlyrcloud backups restore ${p.id} <restore with>`));
  }
  if (sub === 'download') {
    need(id, 'backups download <point> [--out file.json]');
    const data = await api('GET', `/backups/${encodeURIComponent(id)}`, { query: { download: '1' } });
    const out = flags.out || `lyrcloud-backup-${id}.json`;
    writeFileSync(out, JSON.stringify(data, null, 2));
    return console.log(`${green('✓')} Saved ${bold(out)}`);
  }
  if (sub === 'restore') {
    need(id && what, 'backups restore <point> <kv:namespace|links|monitors|files|files:bucket>');
    const r = await api('POST', `/backups/${encodeURIComponent(id)}/restore`, { body: { collection: what } });
    console.log(`${green('✓')} Restored ${r.restored}${r.removed ? `, removed ${r.removed} added since` : ''} from ${r.from}.`);
    for (const skip of r.skipped || []) console.log(`  ${yellow('!')} ${skip}`);
    if (r.more) console.log(dim(`${r.more} more files: run the same command again.`));
    return;
  }
  throw new ApiError(0, 'Use: lyrcloud backups [now | show <point> | download <point> | restore <point> <what>]');
}

// The free email security check (no sign-in): the same as lyrcloud.com/tools/email-check/.
async function emailCheckCommand([domain], flags) {
  need(domain, 'email-check <domain>');
  let response;
  try {
    response = await fetch(`${SITES_API_URL}/public/email-check?domain=${encodeURIComponent(domain)}`);
  } catch (err) {
    throw new ApiError(0, `Couldn’t reach Lyrcloud (${err.cause?.code || err.message}).`);
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, data.error || `Lyrcloud answered ${response.status}.`);
  if (flags.json) return console.log(JSON.stringify(data, null, 2));
  const paint = { A: green, B: green, C: yellow, D: yellow, F: red }[data.grade] || bold;
  console.log(`${bold(data.domain)}  grade ${paint(bold(data.grade))} ${dim(`(${data.score}/100)`)}`);
  const mark = { pass: green('✓'), warn: yellow('!'), fail: red('✗'), info: dim('·') };
  for (const c of data.checks) {
    console.log(`  ${mark[c.status]} ${bold(c.label)}  ${c.detail}`);
    if (c.record) console.log(`      ${dim(c.record)}`);
    if (c.fix) console.log(`      ${cyan('Fix:')} ${c.fix}`);
  }
  console.log(dim(`\nShare: https://www.lyrcloud.com/tools/email-check/?domain=${encodeURIComponent(data.domain)}`));
}

const COMMANDS = { login, logout, whoami, init, dev, deploy, list, ls: list, logs, tail: logs, delete: remove, rm: remove, storage, kv: kvCommand, bucket: bucketCommand, buckets: bucketCommand, ai: aiCommand, access: accessCommand, security: securityCommand, cache: cacheCommand, status, info: status, secrets: secretsCommand, secret: secretsCommand, releases: releasesCommand, rollback: rollbackCommand, suspend: suspendCommand, resume: resumeCommand, metrics: metricsCommand, tokens: tokensCommand, token: tokensCommand, db: dbCommand, database: dbCommand, databases: dbCommand, queues: queuesCommand, queue: queuesCommand, email: emailCommand, mail: emailCommand, vectors: vectorsCommand, vector: vectorsCommand, realtime: realtimeCommand, rt: realtimeCommand, workflows: workflowsCommand, workflow: workflowsCommand, wf: workflowsCommand, images: imagesCommand, image: imagesCommand, img: imagesCommand, browser: browserCommand, render: browserCommand, challenge: challengeCommand, captcha: challengeCommand, monitors: monitorsCommand, monitor: monitorsCommand, uptime: monitorsCommand, links: linksCommand, link: linksCommand, short: linksCommand, sites: sitesCommand, site: sitesCommand, zones: sitesCommand, 'email-check': emailCheckCommand, emailcheck: emailCheckCommand, audit: auditCommand, 'audit-log': auditCommand, backups: backupsCommand, backup: backupsCommand };

// ---------------------------------------------------------------- main

const { command, args, flags } = parseArgs(process.argv.slice(2));
if (flags.version && !command) {
  console.log(version);
} else if (!command || flags.help || command === 'help') {
  console.log(HELP);
} else if (!COMMANDS[command]) {
  fail(`Unknown command “${command}”.`);
  console.log(`\n${HELP}`);
  process.exitCode = 1;
} else {
  try {
    await COMMANDS[command](args, flags);
  } catch (err) {
    if (err instanceof UsageError || err instanceof ProjectError || err instanceof AuthError || err instanceof ApiError) {
      fail(err.message);
    } else {
      fail(err.stack || String(err));
    }
    process.exitCode = 1;
  }
}
