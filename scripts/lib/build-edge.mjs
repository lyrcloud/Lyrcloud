// Prints a CloudFront Function's code with Lyr Shield (infra/cloudfront/shield.js) put in at /*__SHIELD__*/, and
// shield-guard.js at /*__SHIELD_GUARD__*/.
//   node scripts/lib/build-edge.mjs infra/cloudfront/url-rewrite.js [--router true|false]
// Comments and indentation are dropped. Stops if the result is over CloudFront Functions' 10 KB limit.
import { readFileSync } from 'node:fs';

export function buildEdge(file, { router } = {}) {
  let code = readFileSync(file, 'utf8');
  if (code.includes('/*__SHIELD__*/')) code = code.replace('/*__SHIELD__*/', readFileSync(new URL('../../infra/cloudfront/shield.js', import.meta.url), 'utf8').trim());
  if (code.includes('/*__SHIELD_GUARD__*/')) code = code.replace('/*__SHIELD_GUARD__*/', readFileSync(new URL('../../infra/cloudfront/shield-guard.js', import.meta.url), 'utf8').trim());
  if (router !== undefined) code = code.replace('__ROUTER__', router ? 'true' : 'false');
  // Drop whole-line comments and indentation: CloudFront Functions are capped at 10 KB.
  code = code.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('//')).join('\n') + '\n';
  const size = Buffer.byteLength(code);
  if (size > 10240) throw new Error(`${file} with Lyr Shield is ${size} bytes, over CloudFront Functions' 10 KB limit`);
  return code;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file, flag, value] = process.argv.slice(2);
  try {
    process.stdout.write(buildEdge(file, flag === '--router' ? { router: value === 'true' } : {}));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
