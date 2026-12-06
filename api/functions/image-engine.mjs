// The image work for Lyrcloud Images, with sharp (libvips). Only the images Lambda loads this; its zip
// carries sharp built for Linux arm64 (scripts/deploy-functions.sh).
import sharp from 'sharp';
import { formatFor, INPUT_FORMATS, MAX_PIXELS, MAX_SIDE } from './images.mjs';

sharp.cache(false);
sharp.concurrency(2);

const MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif', gif: 'image/gif', heif: 'image/heif', tiff: 'image/tiff', svg: 'image/svg+xml' };

// What an upload is, or why it can't be used.
export async function inspect(buffer) {
  let meta;
  try {
    meta = await sharp(buffer, { limitInputPixels: MAX_PIXELS }).metadata();
  } catch {
    throw new Error('That file isn’t an image Lyrcloud can read (JPEG, PNG, WebP, GIF, AVIF, HEIC, TIFF or SVG).');
  }
  if (!INPUT_FORMATS.has(meta.format)) throw new Error(`${meta.format || 'That'} images aren’t supported. Use JPEG, PNG, WebP, GIF, AVIF, HEIC, TIFF or SVG.`);
  if (!meta.width || !meta.height) throw new Error('That image has no size.');
  if (meta.width * meta.height > MAX_PIXELS) throw new Error('Images can be at most 100 megapixels.');
  const rotated = (meta.orientation || 1) >= 5;
  return {
    format: meta.format, contentType: MIME[meta.format] || 'application/octet-stream',
    width: rotated ? meta.height : meta.width, height: rotated ? meta.width : meta.height,
    hasAlpha: meta.hasAlpha === true, animated: (meta.pages || 1) > 1,
  };
}

// One variant: resize, crop, effects and encode. `segment` is the format part of the URL.
export async function transform(buffer, options, segment) {
  const meta = await sharp(buffer, { limitInputPixels: MAX_PIXELS }).metadata();
  const animated = (meta.pages || 1) > 1;
  const format = formatFor(options, segment, meta.hasAlpha === true);
  let img = sharp(buffer, { limitInputPixels: MAX_PIXELS, animated: animated && format !== 'jpeg' && format !== 'png' }).rotate(); // EXIF orientation
  const dpr = options.dpr || 1;
  const w = options.w ? Math.min(MAX_SIDE, options.w * dpr) : null;
  const h = options.h ? Math.min(MAX_SIDE, options.h * dpr) : null;
  const fit = options.fit || (w && h ? 'cover' : 'inside');
  if (w || h) {
    const position = options.g === 'auto' ? sharp.strategy.attention : options.g || 'center';
    img = img.resize({ width: w || undefined, height: h || undefined, fit, position, withoutEnlargement: fit === 'inside', background: { r: 0, g: 0, b: 0, alpha: 0 } });
  } else if (Math.max(meta.width || 0, meta.height || 0) > MAX_SIDE) {
    img = img.resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true });
  }
  if (options.rotate) img = img.rotate(options.rotate);
  if (options.blur) img = img.blur(Math.max(0.3, options.blur / 4));
  if (options.sharpen) img = img.sharpen({ sigma: options.sharpen / 2 });
  const q = options.q || (format === 'avif' ? 55 : 80);
  if (format === 'avif') img = img.avif({ quality: q, effort: 2 });
  else if (format === 'webp') img = img.webp({ quality: q, effort: 3 });
  else if (format === 'png') img = img.png({ compressionLevel: 8, palette: q < 100 });
  else img = img.flatten({ background: '#ffffff' }).jpeg({ quality: q, mozjpeg: true });
  const body = await img.toBuffer();
  return { body, format, contentType: MIME[format] };
}
