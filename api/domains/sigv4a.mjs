// CloudFront KeyValueStore requests must be signed with SigV4A (see api/projects/sigv4a.mjs, which this
// copies). The domains Lambda ships @smithy/signature-v4a with its code (scripts/deploy-domains.sh), and
// it's registered in the copy of @smithy/signature-v4 that the KeyValueStore client's signer uses.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fromClient = createRequire(require.resolve('@aws-sdk/client-cloudfront-keyvaluestore'));
const fromSigner = createRequire(fromClient.resolve('@aws-sdk/signature-v4-multi-region'));
fromSigner('@smithy/signature-v4').signatureV4aContainer.SignatureV4a = require('@smithy/signature-v4a').SignatureV4a;
