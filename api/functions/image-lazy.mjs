// Loads the bundled presigned-upload helper (image-uploads.mjs) on first use.
let mod;
export const presign = async (options) => (await (mod ??= import('./image-uploads.mjs'))).presign(options);
