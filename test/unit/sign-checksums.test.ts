import assert from 'node:assert/strict';
import { it } from 'node:test';
// @ts-expect-error The standalone release script has no TypeScript declarations.
import { extractEmbeddedPublicKey, generateUpdateKeypair, normalizePem, signBytes, verifyBytes, verifyPrivateKeyMatchesPublicKey } from '../../scripts/sign-checksums.mjs';

it('signs the original bytes with an Ed25519 keypair', () => {
  const { privateKeyPem, publicKeyPem } = generateUpdateKeypair();
  const wrongKey = generateUpdateKeypair().publicKeyPem;
  assert.match(privateKeyPem, /^-----BEGIN PRIVATE KEY-----\n/);
  assert.match(publicKeyPem, /^-----BEGIN PUBLIC KEY-----\n/);

  const data = Buffer.from('checksum  Anyu.zip\n');
  const signature = signBytes(data, privateKeyPem);
  assert.equal(verifyBytes(data, `${signature}\n`, publicKeyPem), true);
  assert.equal(verifyBytes(Buffer.from('checksum  Anyu.zip\r\n'), signature, publicKeyPem), false);
  assert.equal(verifyBytes(data, signature, wrongKey), false);
});

it('normalizes multiline and escaped single-line PEMs', () => {
  const { privateKeyPem, publicKeyPem } = generateUpdateKeypair();
  const escaped = `  ${privateKeyPem.replaceAll('\n', '\\n')}  `;
  assert.equal(normalizePem(`\n  ${privateKeyPem}\n`), privateKeyPem.trim());
  assert.equal(normalizePem(escaped), privateKeyPem.trim());

  const data = Buffer.from([0x00, 0x80, 0xff]);
  assert.equal(verifyBytes(data, signBytes(data, escaped), publicKeyPem), true);
});

it('extracts embedded public key and verifies private-key parity', () => {
  const { privateKeyPem, publicKeyPem } = generateUpdateKeypair();
  const other = generateUpdateKeypair();
  assert.equal(extractEmbeddedPublicKey('export const UPDATE_SIGNING_PUBLIC_KEY_PEM: string | null = null;\n'), null);
  const embedded = extractEmbeddedPublicKey(`export const UPDATE_SIGNING_PUBLIC_KEY_PEM: string | null = \`${publicKeyPem}\`;\n`);
  assert.equal(embedded, publicKeyPem.trim());
  assert.equal(verifyPrivateKeyMatchesPublicKey(privateKeyPem, embedded!), true);
  assert.equal(verifyPrivateKeyMatchesPublicKey(other.privateKeyPem, embedded!), false);
});
