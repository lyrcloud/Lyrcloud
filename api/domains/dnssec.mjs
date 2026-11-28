// DNSSEC for a site's Route 53 zone. Order matters, or the domain stops resolving:
//   on:  sign the zone (a key-signing key from one shared KMS key) -> once Route 53 serves signatures, publish
//        the DS record at the registrar (automatically for domains registered here, by the owner otherwise)
//        -> on once the DS record is public.
//   off: remove the DS record -> wait until it's gone from public DNS and a day more for caches -> stop
//        signing and delete the key. A zone whose DS record never went public stops signing straight away.
// The scheduled run (and every read of the site) moves these steps on.
import {
  CreateKeySigningKeyCommand, DeactivateKeySigningKeyCommand, DeleteKeySigningKeyCommand, DisableHostedZoneDNSSECCommand,
  EnableHostedZoneDNSSECCommand, GetDNSSECCommand,
} from '@aws-sdk/client-route-53';

export const KSK_NAME = 'lyrcloud';
const DS_CACHE_MS = 26 * 3600_000; // DS records are usually cached for a day
const now = () => new Date().toISOString();

// "12345 13 2 ABCD…" (Route 53's DSRecord) -> its parts.
export function parseDs(text) {
  const [keyTag, algorithm, digestType, digest] = String(text || '').trim().split(/\s+/);
  if (!digest) return null;
  return { keyTag: Number(keyTag), algorithm: Number(algorithm), digestType: Number(digestType), digest: digest.toUpperCase() };
}

// The DS records public DNS answers for `domain` (DNS-over-HTTPS, since node:dns can't ask for DS).
export async function publicDs(domain, fetchImpl = fetch) {
  const res = await fetchImpl(`https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=DS`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`DS lookup answered ${res.status}`);
  const answer = await res.json();
  return (answer.Answer || []).filter((record) => record.type === 43).map((record) => parseDs(record.data)).filter(Boolean);
}

export class DnssecError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// `registrar(site)` returns { publish(ds), remove(), signed() } for a domain registered here, or null.
export function createDnssec({ route53, kmsKeyArn, save, registrar, lookupDs = publicDs }) {
  const zone = (site) => site.zoneId;

  async function enable(site) {
    if (!kmsKeyArn) throw new DnssecError(503, 'DNSSEC isn’t switched on for Lyrcloud yet.');
    if (site.status !== 'active') throw new DnssecError(409, 'Point the domain at Lyrcloud’s name servers first.');
    if (site.dnssec && !['off'].includes(site.dnssec.status)) {
      if (['unpublishing', 'remove-ds'].includes(site.dnssec.status)) throw new DnssecError(409, 'DNSSEC is still turning off. Try again once it has.');
      return site;
    }
    try {
      await route53.send(new CreateKeySigningKeyCommand({
        HostedZoneId: zone(site), Name: KSK_NAME, KeyManagementServiceArn: kmsKeyArn, Status: 'ACTIVE', CallerReference: `ksk-${site.domain}-${Date.now()}`,
      }));
    } catch (err) {
      if (err.name !== 'KeySigningKeyAlreadyExists') throw err;
    }
    await route53.send(new EnableHostedZoneDNSSECCommand({ HostedZoneId: zone(site) }));
    return advance(await save(site, { dnssec: { status: 'signing', startedAt: now(), message: 'Signing the zone.' } }));
  }

  async function disable(site) {
    const state = site.dnssec;
    if (!state || state.status === 'off') return site;
    if (['unpublishing', 'remove-ds'].includes(state.status)) return site;
    const api = registrar(site);
    if (api && ['publishing', 'on'].includes(state.status)) {
      await api.remove();
      return save(site, { dnssec: { ...state, status: 'unpublishing', since: now(), message: 'Removing the DS record at the registry.' } });
    }
    if (state.status === 'on' || state.status === 'waiting-ds') {
      return advance(await save(site, { dnssec: { ...state, status: 'remove-ds', since: now(), message: 'Remove the DS record at your registrar. Signing stops a day after it’s gone.' } }));
    }
    return stopSigning(site); // still signing: no DS record was ever published
  }

  async function stopSigning(site) {
    await route53.send(new DisableHostedZoneDNSSECCommand({ HostedZoneId: zone(site) })).catch((err) => {
      if (!['DNSSECNotFound', 'KeySigningKeyInParentDSRecord'].includes(err.name)) throw err;
      if (err.name === 'KeySigningKeyInParentDSRecord') throw new DnssecError(409, 'The DS record is still published at the registry.');
    });
    await route53.send(new DeactivateKeySigningKeyCommand({ HostedZoneId: zone(site), Name: KSK_NAME })).catch((err) => {
      if (!['NoSuchKeySigningKey', 'KeySigningKeyInactive', 'InvalidKeySigningKeyStatus'].includes(err.name)) throw err;
    });
    await route53.send(new DeleteKeySigningKeyCommand({ HostedZoneId: zone(site), Name: KSK_NAME })).catch((err) => {
      if (err.name !== 'NoSuchKeySigningKey') throw err;
    });
    return save(site, {}, ['dnssec']);
  }

  // Moves DNSSEC on as far as it can go now. Never throws for slow steps.
  async function advance(site) {
    const state = site.dnssec;
    if (!state || state.status === 'on') return site;
    try {
      if (state.status === 'signing') {
        const info = await route53.send(new GetDNSSECCommand({ HostedZoneId: zone(site) }));
        const ksk = (info.KeySigningKeys || []).find((key) => key.Name === KSK_NAME);
        if (info.Status?.ServeSignature !== 'SIGNING' || ksk?.Status !== 'ACTIVE' || !ksk.DSRecord) return site;
        const ds = parseDs(ksk.DSRecord);
        const api = registrar(site);
        if (api) {
          await api.publish(ds);
          return save(site, { dnssec: { ...state, status: 'publishing', ds, message: 'Publishing the DS record at the registry.' } });
        }
        return save(site, { dnssec: { ...state, status: 'waiting-ds', ds, message: 'Add this DS record at your registrar to finish.' } });
      }
      if (state.status === 'publishing' || state.status === 'waiting-ds') {
        const api = state.status === 'publishing' ? registrar(site) : null;
        const live = api ? await api.signed() : (await lookupDs(site.domain)).some((ds) => ds.keyTag === state.ds?.keyTag);
        if (live) return save(site, { dnssec: { ...state, status: 'on', onAt: now(), message: null } });
        return site;
      }
      if (state.status === 'unpublishing' || state.status === 'remove-ds') {
        const still = (await lookupDs(site.domain)).some((ds) => ds.keyTag === state.ds?.keyTag);
        if (still) return state.dsGoneAt ? save(site, { dnssec: { ...state, dsGoneAt: null } }) : site;
        if (!state.dsGoneAt) return save(site, { dnssec: { ...state, dsGoneAt: now(), message: 'The DS record is gone. Signing stops once caches have forgotten it (about a day).' } });
        if (Date.now() - Date.parse(state.dsGoneAt) < DS_CACHE_MS) return site;
        return stopSigning(site);
      }
    } catch (err) {
      console.error('DNSSEC step failed', site.domain, state.status, err.name, err.message);
      return save(site, { dnssec: { ...state, message: err instanceof DnssecError ? err.message : `Retrying: ${err.message}` } }).catch(() => site);
    }
    return site;
  }

  const publicState = (site) => (site.dnssec ? { status: site.dnssec.status, ds: site.dnssec.ds || null, message: site.dnssec.message || null, onAt: site.dnssec.onAt || null } : { status: 'off' });

  return { enable, disable, advance, publicState, available: () => Boolean(kmsKeyArn) };
}
