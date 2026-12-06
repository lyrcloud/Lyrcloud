// Lyrcloud Images: store images once, serve any size and format from a URL. The rules (plans, ids,
// variants and their options, keys, signed URLs); image-service.mjs keeps the records, image-engine.mjs
// transforms with sharp, images-handler.mjs is the Lambda behind the delivery CDN.
//
// Delivery: https://<images CDN>/i/<account hash>/<image id>/<variant>
//   variant: a named one (public, thumbnail, avatar, small, medium, large) or options such as
//   w=400,h=300,fit=cover,q=80,f=webp. A CloudFront Function adds the format to the path (/avif, /webp or
//   /jpeg from the browser's Accept header, or /x when the options name one), so one cache entry serves
//   each format. CloudFront tries S3 first (i/… is every variant made so far); on a miss the images Lambda
//   makes it, saves it there and returns it. Only the first time a variant is made counts as a transform.
//
// Bucket: o/<owner>/<id> originals (private) · i/<hash>/<id>/<variant>/<fmt> public variants ·
//         p/<hash>/<id>/<variant>/<fmt> variants of private images (served only with a valid signature).
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const IMAGE_LIMITS = {
  launch: { images: 1_000, transforms: 5_000 },
  scale: { images: 100_000, transforms: 100_000 },
  enterprise: { images: 1_000_000, transforms: 1_000_000 },
};
export const imageLimitsFor = (plan) => IMAGE_LIMITS[plan] || IMAGE_LIMITS.launch;
export const TRANSFORM_CENTS_PER_THOUSAND = 50; // $0.50 per 1,000 unique transforms past the plan
export const overageCents = (transforms, included) => Math.max(0, Math.ceil(((transforms - included) * TRANSFORM_CENTS_PER_THOUSAND) / 1000 - 1e-9));

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const MAX_PIXELS = 100_000_000;
export const MAX_SIDE = 4096; // output
export const MAX_METADATA_BYTES = 1024;
export const INPUT_FORMATS = new Set(['jpeg', 'png', 'webp', 'gif', 'avif', 'heif', 'tiff', 'svg']);
export const OUTPUT_FORMATS = new Set(['avif', 'webp', 'jpeg', 'png']);

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export function imageIdError(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) return 'Image ids are 1–64 letters, digits, _ and -.';
  return null;
}
export const newImageId = () => randomBytes(12).toString('base64url');

// The account's part of every image URL: stable, and it doesn't reveal the account id.
export const accountHash = (owner) => createHash('sha256').update(`lyrcloud-images\n${owner}`).digest('hex').slice(0, 12);

export const NAMED_VARIANTS = {
  public: { w: 2048, fit: 'inside' },
  large: { w: 2048, fit: 'inside' },
  medium: { w: 1024, fit: 'inside' },
  small: { w: 480, fit: 'inside' },
  thumbnail: { w: 200, h: 200, fit: 'cover' },
  avatar: { w: 96, h: 96, fit: 'cover' },
};

const FITS = new Set(['cover', 'contain', 'inside', 'fill', 'outside']);
const FIT_ALIASES = { 'scale-down': 'inside', crop: 'cover', pad: 'contain' };
const GRAVITY = new Set(['center', 'north', 'south', 'east', 'west', 'northeast', 'northwest', 'southeast', 'southwest', 'auto']);
const ORDER = ['w', 'h', 'fit', 'g', 'q', 'f', 'dpr', 'blur', 'sharpen', 'rotate'];
const ALIASES = { width: 'w', height: 'h', quality: 'q', format: 'f', gravity: 'g' };

// A variant from the URL -> [{ options, canonical }, problem]. `canonical` is the one spelling that is
// cached; any other spelling of the same options is redirected to it.
export function parseVariant(text) {
  if (typeof text !== 'string' || !text || text.length > 200) return [null, 'Unknown variant.'];
  if (NAMED_VARIANTS[text]) return [{ options: { ...NAMED_VARIANTS[text] }, canonical: text, named: true }, null];
  if (!text.includes('=')) return [null, `Unknown variant ${text}. Use public, thumbnail, avatar, small, medium, large, or options like w=400,h=300.`];
  const options = {};
  for (const part of text.split(',')) {
    const [rawKey, value] = part.split('=');
    const key = ALIASES[rawKey] || rawKey;
    if (!ORDER.includes(key) || value === undefined || value === '') return [null, `Unknown option ${rawKey}.`];
    if (key in options) return [null, `${key} is given twice.`];
    const int = (min, max) => {
      const n = Number(value);
      return Number.isInteger(n) && n >= min && n <= max ? n : null;
    };
    let v;
    if (key === 'w' || key === 'h') v = int(1, MAX_SIDE);
    else if (key === 'q') v = int(1, 100);
    else if (key === 'dpr') v = int(1, 3);
    else if (key === 'blur') v = int(1, 100);
    else if (key === 'sharpen') v = int(1, 10);
    else if (key === 'rotate') v = [90, 180, 270].includes(Number(value)) ? Number(value) : null;
    else if (key === 'fit') v = FIT_ALIASES[value] || (FITS.has(value) ? value : null);
    else if (key === 'g') v = GRAVITY.has(value) ? value : null;
    else if (key === 'f') v = value === 'auto' || OUTPUT_FORMATS.has(value) ? value : value === 'jpg' ? 'jpeg' : null;
    if (v === null || v === undefined) return [null, `${rawKey}=${value} isn’t allowed.`];
    options[key] = v;
  }
  if (options.f === 'auto') delete options.f;
  if (!Object.keys(options).length) return [null, 'Give at least one option, such as w=400.'];
  const canonical = ORDER.filter((k) => k in options).map((k) => `${k}=${options[k]}`).join(',');
  return [{ options, canonical, named: false }, null];
}

// The format segment the CloudFront Function adds: a concrete format chosen from Accept, or x when the
// variant names its own.
export function formatFor(options, segment, hasAlpha) {
  if (options.f) return options.f;
  if (segment === 'avif' || segment === 'webp') return segment;
  return hasAlpha ? 'png' : 'jpeg'; // "jpeg" means "the browser takes neither AVIF nor WebP"
}

// Signed URLs for private images: ?exp=<unix seconds>&sig=<hmac>.
const signKey = (secret) => createHmac('sha256', secret).update('lyrcloud-images-v1').digest();
export const signPath = (secret, path, exp) => createHmac('sha256', signKey(secret)).update(`${path}\n${exp}`).digest('base64url');
export function signatureOk(secret, path, exp, sig, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!/^\d+$/.test(String(exp || '')) || Number(exp) < nowSeconds) return false;
  const expected = Buffer.from(signPath(secret, path, Number(exp)));
  const given = Buffer.from(String(sig || ''));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function metadataError(metadata) {
  if (metadata === undefined || metadata === null) return null;
  if (typeof metadata !== 'object' || Array.isArray(metadata)) return 'metadata must be an object, such as { "alt": "A red bike" }.';
  if (Buffer.byteLength(JSON.stringify(metadata)) > MAX_METADATA_BYTES) return 'metadata must be under 1 KB.';
  return null;
}

// Fetching an image from a URL: https only, and never an address inside a network.
export function privateAddress(ip) {
  if (/^(10\.|127\.|0\.|169\.254\.|192\.168\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  const v6 = ip.toLowerCase();
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80') || v6.startsWith('::ffff:') && privateAddress(v6.slice(7));
}

// Data table keys.
export const imageKey = (owner, id) => ({ pk: `img#${owner}`, sk: id });
export const imagesPk = (owner) => `img#${owner}`;
export const accountKey = (hash) => ({ pk: `imgacct#${hash}`, sk: 'a' });
export const variantsPk = (owner, id) => `imgvar#${owner}#${id}`;
export const usageKey = (owner, month) => ({ pk: `imgusage#${owner}`, sk: month });
export const countKey = (owner) => ({ pk: `imgusage#${owner}`, sk: 'count' });
export const originalKey = (owner, id) => `o/${owner}/${id}`;
