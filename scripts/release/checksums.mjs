#!/usr/bin/env node
// Writes the signed checksum list for a release.
//
//   node scripts/release/checksums.mjs <directory> --version 0.1.0 [--key private.pem]
//   node scripts/release/checksums.mjs verify <directory> --key public.pem
//
// In <directory>, for every `parity-<version>-*` archive:
//
//   SHA256SUMS       `<sha256>  <file>` lines, sorted; what installers trust
//   SHA256SUMS.sig   ECDSA P-256 / SHA-256 signature of SHA256SUMS, DER
//   manifest.json    the same facts for programs; listed in SHA256SUMS, so covered by the signature
//
// With --key (a throwaway key, in tests and rehearsals) the list is also signed. Without one
// it is written unsigned: the production key is held offline by the founder and is applied
// afterwards with scripts/release/sign-release.sh. An unsigned release cannot be installed.
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

/** The fingerprint people compare: SHA-256 of the key's DER encoding. */
export function keyId(publicKey) {
  return createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex');
}

if (args[0] === 'verify') {
  const dir = path.resolve(args[1]);
  const publicKey = createPublicKey(readFileSync(option('--key'), 'utf8'));
  const sums = readFileSync(path.join(dir, 'SHA256SUMS'));
  if (!verify('sha256', sums, publicKey, readFileSync(path.join(dir, 'SHA256SUMS.sig')))) {
    console.error('SHA256SUMS: signature does not verify');
    process.exit(1);
  }
  let bad = 0;
  for (const line of sums.toString('utf8').trim().split('\n')) {
    const [expected, name] = line.split(/\s+/);
    const actual = existsSync(path.join(dir, name)) ? sha256(path.join(dir, name)) : 'missing';
    if (actual !== expected) {
      console.error(`${name}: ${actual === 'missing' ? 'missing' : 'checksum mismatch'}`);
      bad += 1;
    }
  }
  if (bad) process.exit(1);
  console.log(`verified ${sums.toString('utf8').trim().split('\n').length} files; key ${keyId(publicKey)}`);
  process.exit(0);
}

const dir = path.resolve(args[0] ?? '');
const version = option('--version');
if (!args[0] || !version || !/^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(version)) {
  console.error('usage: checksums.mjs <directory> --version 1.2.3 [--key private.pem]');
  process.exit(3);
}
const prefix = `parity-${version}-`;
const archives = readdirSync(dir)
  .filter((name) => name.startsWith(prefix) && /\.(tar\.gz|zip)$/.test(name))
  .sort();
if (archives.length === 0) {
  console.error(`no ${prefix}* archives in ${dir}`);
  process.exit(3);
}

const keyText = option('--key') ? readFileSync(option('--key'), 'utf8') : null;
const privateKey = keyText ? createPrivateKey(keyText) : null;
if (privateKey && (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1')) {
  console.error('the release key must be an ECDSA P-256 key');
  process.exit(3);
}

const manifest = {
  schema: 'parity.release/v1',
  version,
  // Nothing about the key: the list must be byte-identical whoever signs it, so that the
  // checksums CI computed are exactly what is signed later, offline.
  signing: { algorithm: 'ecdsa-p256-sha256', file: 'SHA256SUMS.sig' },
  assets: archives.map((name) => ({
    name,
    target: name.slice(prefix.length).replace(/\.(tar\.gz|zip)$/, ''),
    sha256: sha256(path.join(dir, name)),
    bytes: statSync(path.join(dir, name)).size,
  })),
};
writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

const listed = [...archives, 'manifest.json'].sort();
const sums = listed.map((name) => `${sha256(path.join(dir, name))}  ${name}\n`).join('');
writeFileSync(path.join(dir, 'SHA256SUMS'), sums);

if (!privateKey) {
  console.log(`${listed.length} files listed, UNSIGNED. Installers refuse this release until SHA256SUMS.sig is added (scripts/release/sign-release.sh).`);
  process.exit(0);
}
writeFileSync(path.join(dir, 'SHA256SUMS.sig'), sign('sha256', Buffer.from(sums), privateKey));
console.log(`${listed.length} files listed and signed; key ${keyId(createPublicKey(privateKey))}`);
