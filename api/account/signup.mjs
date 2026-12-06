// POST /public/sign-up  { email, password, name, validationData }  email-and-password sign-ups for lyrcloud-users.
// Lyrcloud and Lyrsoft send sign-ups here instead of calling Cognito from the browser, so they can be checked
// before Cognito emails anyone:
//   1. sign-ups per IP (5 an hour, 20 a day) and in all (SIGNUPS_PER_DAY, under Cognito's 50 emails a day);
//   2. the caller's IP against Lyr Shield's lists: Spamhaus DROP and Tor exit relays (api/shield/feeds.mjs),
//      fetched once per Lambda instance and kept 6 hours; if they can't be fetched, sign-ups aren't blocked;
//   3. the email and name rules shared with the pool's trigger (api/auth-guard/rules.mjs), plus the email
//      domain's MX records (throwaway inbox hosts, or a domain that doesn't exist);
//   4. the proof of work (src/pow.js), passed on to Cognito, whose trigger checks it again.
// Then it calls SignUp with its own app client (GATE_CLIENT_ID), whose secret only this API reads. The pool's
// trigger refuses sign-ups from any other client (REQUIRE_GATE), so going straight to Cognito no longer works.
import { createHmac } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { checkProof } from '../auth-guard/index.mjs';
import { emailProblem, MESSAGES, mxIsDisposable, nameProblem } from '../auth-guard/rules.mjs';
import { fetchFeeds, ip4, toRanges } from '../shield/feeds.mjs';

export const PER_IP_HOUR = 5;
export const PER_IP_DAY = 20;
const LIST_TTL_MS = 6 * 3600 * 1000;
const MX_TIMEOUT_MS = 2000;
export const BLOCKED_IP = 'Sign-ups aren’t accepted from this network. Turn off your VPN or Tor and try again.';
export const TOO_MANY = 'Too many sign-ups from your network. Try again later.';
export const PAUSED = 'Sign-ups are paused for today. Try again tomorrow or contact support@lyrcloud.com.';

// [start, end] ranges, sorted and merged: is `ip` in one?
export function inRanges(ranges, ip) {
  const n = ip4(ip);
  if (n === null) return false; // IPv6 isn't on these lists
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (n < ranges[mid][0]) hi = mid - 1;
    else if (n > ranges[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

async function lookupMx(domain) {
  let timer;
  try {
    const records = await Promise.race([
      dns.resolveMx(domain),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), MX_TIMEOUT_MS); }),
    ]);
    return { hosts: records.map((r) => r.exchange) };
  } catch (err) {
    return { hosts: [], missing: err.code === 'ENOTFOUND' };
  } finally {
    clearTimeout(timer);
  }
}

const respond = (statusCode, body) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const refuse = (statusCode, type, message) => respond(statusCode, { type, message });

export function createSignUp({ countUse, cognito, commands, userPoolId, gateClientId, perDay = 50, feeds = fetchFeeds, mx = lookupMx, now = Date.now }) {
  let lists = { ranges: null, at: 0 };
  let secret = null;

  async function badIp(ip) {
    if (!lists.ranges || now() - lists.at > LIST_TTL_MS) {
      try {
        lists = { ranges: toRanges((await feeds(['drop', 'tor'])).entries), at: now() };
      } catch (err) {
        console.error('Sign-up IP lists unavailable:', err.message);
        lists = { ranges: lists.ranges || [], at: now() - LIST_TTL_MS + 10 * 60 * 1000 }; // try again in 10 minutes
      }
    }
    return inRanges(lists.ranges, ip);
  }

  async function clientSecret() {
    if (!secret) {
      const { UserPoolClient } = await cognito.send(new commands.DescribeUserPoolClientCommand({ UserPoolId: userPoolId, ClientId: gateClientId }));
      secret = UserPoolClient.ClientSecret;
    }
    return secret;
  }

  return async function signUp(event, body) {
    if (!gateClientId || !userPoolId) return refuse(503, 'ServiceUnavailable', 'Sign-up isn’t set up yet.');
    const ip = event.requestContext?.http?.sourceIp || 'unknown';
    const email = String(body?.email || '').trim().toLowerCase();
    const password = String(body?.password || '');
    const name = String(body?.name || '').trim().slice(0, 100);
    if (!email || email.length > 254 || !password || password.length > 256) return refuse(400, 'InvalidParameterException', 'Check the details and try again.');
    const log = (reason) => console.log(JSON.stringify({ event: 'sign-up refused', reason, ip, emailDomain: email.split('@')[1] || '' }));

    if ((await countUse(`signup#${ip}`, 'hour')) > PER_IP_HOUR || (await countUse(`signup#${ip}`, 'day')) > PER_IP_DAY) {
      log('ip-limit');
      return refuse(429, 'TooManyRequestsException', TOO_MANY);
    }
    if ((await countUse('signup#all', 'day')) > perDay) {
      log('daily-limit');
      return refuse(429, 'TooManyRequestsException', PAUSED);
    }
    if (await badIp(ip)) {
      log('bad-ip');
      return refuse(403, 'BlockedNetwork', BLOCKED_IP);
    }
    let problem = emailProblem(email) || nameProblem(name);
    if (!problem) {
      const found = await mx(email.split('@')[1]);
      if (found.missing) problem = 'bad-email';
      else if (mxIsDisposable(found.hosts)) problem = 'disposable-email';
    }
    if (problem) {
      log(problem);
      return refuse(400, 'InvalidParameterException', MESSAGES[problem]);
    }
    const validationData = (Array.isArray(body?.validationData) ? body.validationData : [])
      .filter((item) => item && typeof item.Name === 'string' && typeof item.Value === 'string')
      .slice(0, 5);
    const proof = Object.fromEntries(validationData.map((item) => [item.Name, item.Value]));
    const proofProblem = checkProof(email, proof);
    if (proofProblem) {
      log(`proof-${proofProblem}`);
      return refuse(400, 'InvalidParameterException', 'We couldn’t verify this sign-up. Reload the page and try again.');
    }

    try {
      const result = await cognito.send(new commands.SignUpCommand({
        ClientId: gateClientId,
        SecretHash: createHmac('sha256', await clientSecret()).update(email + gateClientId).digest('base64'),
        Username: email,
        Password: password,
        UserAttributes: [{ Name: 'email', Value: email }, ...(name ? [{ Name: 'name', Value: name }] : [])],
        ValidationData: validationData,
      }));
      return respond(200, { UserSub: result.UserSub, UserConfirmed: result.UserConfirmed, CodeDeliveryDetails: result.CodeDeliveryDetails });
    } catch (err) {
      if (!err.$metadata || err.$fault === 'server') console.error('Sign-up failed', err);
      return refuse(err.$fault === 'server' ? 502 : 400, err.name || 'Error', err.message || 'Something went wrong. Please try again.');
    }
  };
}
