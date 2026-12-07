// Calls to the Edge Functions API with your sign-in attached.
import { idToken } from './auth.mjs';
import { readFileSync } from 'node:fs';
import { API_URL, SITES_API_URL } from './config.mjs';

// Sent with every call, so the audit log can say a change came from the CLI.
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return 'dev';
  }
})();
export const USER_AGENT = `lyrcloud/${VERSION} (node ${process.versions.node}; ${process.platform})`;

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// In CI, LYRCLOUD_TOKEN (a deploy token from `lyrcloud tokens create`) replaces your sign-in. It works for
// one function: deploy, status, releases, rollback and logs go to the API's /ci routes.
const DEPLOY_TOKEN = process.env.LYRCLOUD_TOKEN?.trim();
export const usingDeployToken = () => Boolean(DEPLOY_TOKEN);

// { sites: true } sends the call to the Sites API (domains, DNS, CDN, security) instead.
export async function api(method, path, { body, query, sites = false } = {}) {
  if (sites && DEPLOY_TOKEN) throw new ApiError(0, 'LYRCLOUD_TOKEN only works for Edge Functions. Unset it to use your own sign-in.');
  if (API_URL.endsWith('.invalid')) throw new ApiError(0, 'This build of the CLI has no Lyrcloud API address. Update it with npm install -g lyrcloud@latest.');
  if (DEPLOY_TOKEN && !/^\/functions\/[^/]+/.test(path)) throw new ApiError(0, 'LYRCLOUD_TOKEN only works for deploy, status, releases, rollback and logs of one function. Unset it to use your own sign-in.');
  const token = DEPLOY_TOKEN || (await idToken());
  const url = new URL(sites ? SITES_API_URL + path : API_URL + (DEPLOY_TOKEN ? `/ci${path}` : path));
  for (const [key, value] of Object.entries(query || {})) if (value !== undefined && value !== null) url.searchParams.set(key, value);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}`, 'user-agent': USER_AGENT, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new ApiError(0, `Couldn’t reach Lyrcloud (${err.cause?.code || err.message}). Check your connection.`);
  }
  const text = await response.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text.slice(0, 300) };
  }
  if (response.status === 401) throw new ApiError(401, DEPLOY_TOKEN ? data.error || 'LYRCLOUD_TOKEN was refused.' : 'Your sign-in was refused. Run lyrcloud login again.');
  if (response.status === 413) throw new ApiError(413, data.error || 'The upload is too large.');
  if (!response.ok) throw new ApiError(response.status, data.error || data.message || `Lyrcloud answered ${response.status}.`);
  return data;
}
