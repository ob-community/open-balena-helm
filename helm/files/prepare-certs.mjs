// Populates the /certs layout expected by open-balena-base's configure-balena.sh
// BEFORE the main container starts (runs as an initContainer).
//
// Replaces the old postStart symlinks, which ran concurrently with the container
// entrypoint and could lose the race against configure-balena/confd.
//
// Inputs (mounted Secrets, any subset may be present):
//   $SECRETS_DIR/vpn/{issuing_ca,certificate,private_key}   (openbalena-pki-vpn)
//   $SECRETS_DIR/vpn-dhparams/dhparams                      (openbalena-vpn-dhparams)
//   $SECRETS_DIR/api/{certificate,private_key}              (openbalena-pki-api)
// Outputs (in $CERTS_DIR, an emptyDir shared with the main container):
//   ca-bundle.pem
//   private/vpn.<tld>.pem, private/vpn.<tld>.key
//   private/dhparam.<tld>.pem
//   private/api.<tld>.pem, private/api.<tld>.key, private/api.<tld>.kid
//   private/api.<tld>.jwks.json   (public key only; needed by open-balena-registry >= 3)
//
// Uses only Node.js built-ins, so it runs in any image that has `node`.
import { createHash, createPublicKey, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const tld = process.env.TLD;
if (!tld) {
	console.error('prepare-certs: TLD is required');
	process.exit(1);
}
const secretsDir = process.env.SECRETS_DIR ?? '/secrets';
const certsDir = process.env.CERTS_DIR ?? '/certs';
const privateDir = join(certsDir, 'private');
mkdirSync(privateDir, { recursive: true });

const copy = (src, dest, mode) => {
	const from = join(secretsDir, src);
	if (!existsSync(from)) {
		return false;
	}
	writeFileSync(join(certsDir, dest), readFileSync(from), { mode });
	console.log(`prepare-certs: wrote ${dest}`);
	return true;
};

// RFC 4648 base32 (uppercase, no padding needed for 30 input bytes)
const base32 = (buf) => {
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
	let bits = 0;
	let value = 0;
	let out = '';
	for (const byte of buf) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += alphabet[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) {
		out += alphabet[(value << (5 - bits)) & 31];
	}
	while (out.length % 8 !== 0) {
		out += '=';
	}
	return out;
};

// libtrust-style key ID, identical to:
//   openssl ec -pubout -outform der -in key | sha256sum | head -c 60 | xxd -r -p | base32 | fold -w4 | paste -sd :
export const keyId = (privateKeyPem) => {
	const spkiDer = createPublicKey(privateKeyPem).export({ type: 'spki', format: 'der' });
	const digest = createHash('sha256').update(spkiDer).digest().subarray(0, 30);
	return base32(digest).match(/.{1,4}/g).join(':');
};

// JWKS containing only the public half of an EC P-256 key, plus the certificate's SHA-1
// thumbprint (x5t), matching balena-io/cert-manager's _jwks.sh.
export const apiJwks = (privateKeyPem, certificatePem, kid) => {
	const { kty, crv, x, y } = createPublicKey(privateKeyPem).export({ format: 'jwk' });
	if (kty !== 'EC' || crv !== 'P-256') {
		throw new Error(`api key must be EC P-256 for ES256 token auth (got ${kty} ${crv})`);
	}
	const x5t = createHash('sha1').update(new X509Certificate(certificatePem).raw).digest('base64url');
	return { keys: [{ kty, crv, x, y, use: 'sig', alg: 'ES256', kid, x5t }] };
};

copy('vpn/issuing_ca', 'ca-bundle.pem', 0o644);
copy('vpn/certificate', `private/vpn.${tld}.pem`, 0o644);
copy('vpn/private_key', `private/vpn.${tld}.key`, 0o600);
copy('vpn-dhparams/dhparams', `private/dhparam.${tld}.pem`, 0o644);
copy('api/certificate', `private/api.${tld}.pem`, 0o644);
if (copy('api/private_key', `private/api.${tld}.key`, 0o600)) {
	const privateKeyPem = readFileSync(join(secretsDir, 'api/private_key'));
	const kid = keyId(privateKeyPem);
	writeFileSync(join(privateDir, `api.${tld}.kid`), kid, { mode: 0o644 });
	console.log(`prepare-certs: wrote private/api.${tld}.kid (${kid})`);

	// JWKS with the api token-signing public key, required by open-balena-registry >= 3
	// (distribution v3 looks up the token's `kid` here). Same output as balena-io/cert-manager _jwks.sh.
	const certPath = join(secretsDir, 'api/certificate');
	if (existsSync(certPath)) {
		const jwks = apiJwks(privateKeyPem, readFileSync(certPath), kid);
		writeFileSync(join(privateDir, `api.${tld}.jwks.json`), JSON.stringify(jwks, null, 2), {
			mode: 0o644,
		});
		console.log(`prepare-certs: wrote private/api.${tld}.jwks.json`);
	}
}
