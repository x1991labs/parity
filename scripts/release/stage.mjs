#!/usr/bin/env node
// Assembles everything a release publishes, without publishing anything.
//
//   node scripts/release/stage.mjs --version 0.1.0 --assets <dir> [--out dist/release] [--test-key public.pem]
//
// <dir> holds the archives, SHA256SUMS, SHA256SUMS.sig and manifest.json of the release.
// Output, under <out>/v<version>/:
//
//   public-repo/   the tree of the public repository (action, install scripts, README, key)
//   assets/        what is attached to the public repository's release
//   downloads/     what is served at parity.x1991labs.com/downloads/
//   homebrew/      the formula for the tap
//   PUBLISHABLE or NOT-PUBLISHABLE.txt, saying which and why
//
// It refuses to continue if the signature does not verify against the release key, and it
// marks the result as not publishable when the key is a test key or the licence is a draft.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const die = (message) => {
  console.error(`stage: ${message}`);
  process.exit(1);
};

const version = option('--version');
const assetsDir = option('--assets') && path.resolve(option('--assets'));
if (!version || !/^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(version) || !assetsDir) {
  die('usage: stage.mjs --version 1.2.3 --assets <dir> [--out dist/release] [--test-key public.pem]');
}
const out = path.resolve(option('--out') ?? path.join(ROOT, 'dist/release'), `v${version}`);
const PUBLIC_REPO = 'x1991labs/parity-action';
const releaseBase = `https://github.com/${PUBLIC_REPO}/releases/download/v${version}`;

// ---- the key ----
const reasons = [];
const realKey = path.join(ROOT, 'distribution/release.pub.pem');
let keyFile = realKey;
if (option('--test-key')) {
  keyFile = path.resolve(option('--test-key'));
  reasons.push('signed with a test key, not the release key');
} else if (!existsSync(realKey)) {
  die('distribution/release.pub.pem does not exist. Create the release key (distribution/README.md) or pass --test-key.');
}
const keysPem = readFileSync(keyFile, 'utf8').trim();
const keys = [...keysPem.matchAll(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g)].map((m) => createPublicKey(m[0]));
if (keys.length === 0) die(`${keyFile} holds no public key`);
const keyId = (key) => createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');

// ---- the assets: signed, and matching ----
for (const name of ['SHA256SUMS', 'SHA256SUMS.sig', 'manifest.json']) {
  if (!existsSync(path.join(assetsDir, name))) die(`${name} is missing from ${assetsDir}`);
}
const sums = readFileSync(path.join(assetsDir, 'SHA256SUMS'));
const signature = readFileSync(path.join(assetsDir, 'SHA256SUMS.sig'));
const signer = keys.find((key) => verify('sha256', sums, key, signature));
if (!signer) die('SHA256SUMS is not signed by the release key');
const listed = new Map(sums.toString('utf8').trim().split('\n').map((line) => line.split(/\s+/).reverse()));
for (const [name, expected] of listed) {
  const file = path.join(assetsDir, name);
  if (!existsSync(file)) die(`${name} is listed in SHA256SUMS and missing`);
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== expected) die(`${name} does not match SHA256SUMS`);
}
const manifest = JSON.parse(readFileSync(path.join(assetsDir, 'manifest.json'), 'utf8'));
if (manifest.version !== version) die(`manifest.json is for version ${manifest.version}`);
const WANTED = ['x86_64-unknown-linux-musl', 'aarch64-unknown-linux-musl', 'aarch64-apple-darwin', 'x86_64-apple-darwin', 'x86_64-pc-windows-msvc'];
const present = new Map(manifest.assets.map((asset) => [asset.target, asset]));
const missing = WANTED.filter((target) => !present.has(target));
if (missing.length > 0) reasons.push(`no build for: ${missing.join(', ')}`);

// ---- fill in the templates ----
const licence = readFileSync(path.join(ROOT, 'distribution/public/BINARY-LICENSE.md'), 'utf8');
if (/DRAFT/.test(licence)) reasons.push('distribution/public/BINARY-LICENSE.md is still a draft');

const fill = (text) =>
  text
    .replaceAll('__PARITY_VERSION__', version)
    .replaceAll('__PARITY_RELEASE_KEYS__', keysPem)
    .replaceAll('__PARITY_KEY_ID__', keyId(signer))
    .replaceAll('__PARITY_BASE__', releaseBase);
const write = (file, text, mode) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
  if (mode) chmodSync(file, mode);
};
const template = (relative) => fill(readFileSync(path.join(ROOT, relative), 'utf8'));

rmSync(out, { recursive: true, force: true });
const repo = path.join(out, 'public-repo');
write(path.join(repo, 'action.yml'), readFileSync(path.join(ROOT, 'action/action.yml'), 'utf8'));
write(path.join(repo, 'install.sh'), readFileSync(path.join(ROOT, 'action/install.sh'), 'utf8'), 0o755);
write(path.join(repo, 'run.sh'), readFileSync(path.join(ROOT, 'action/run.sh'), 'utf8'), 0o755);
write(path.join(repo, 'VERSION'), `${version}\n`);
write(path.join(repo, 'scripts/install.sh'), template('distribution/install.sh'), 0o755);
write(path.join(repo, 'scripts/install.ps1'), template('distribution/install.ps1'));
write(path.join(repo, 'release.pub.pem'), `${keysPem}\n`);
write(path.join(repo, 'README.md'), template('distribution/public/README.md'));
write(path.join(repo, 'SECURITY.md'), template('distribution/public/SECURITY.md'));
write(path.join(repo, 'BINARY-LICENSE.md'), licence);
write(path.join(repo, 'LICENSE'), readFileSync(path.join(ROOT, 'distribution/public/LICENSE'), 'utf8'));

const downloads = path.join(out, 'downloads');
write(path.join(downloads, 'install.sh'), template('distribution/install.sh'), 0o755);
write(path.join(downloads, 'install.ps1'), template('distribution/install.ps1'));
write(path.join(downloads, 'release.pub.pem'), `${keysPem}\n`);
write(path.join(downloads, 'VERSION'), `${version}\n`);
// Stable addresses for the archives themselves; the files stay on the public repository's release.
write(
  path.join(downloads, '_redirects.fragment'),
  [...listed.keys()].map((name) => `/downloads/v${version}/${name} ${releaseBase}/${name} 302`).join('\n') + '\n',
);

cpSync(assetsDir, path.join(out, 'assets'), { recursive: true, filter: (source) => source === assetsDir || listed.has(path.basename(source)) || /^SHA256SUMS(\.sig)?$/.test(path.basename(source)) });

let formula = template('distribution/homebrew/parity.rb.tmpl');
for (const target of WANTED) formula = formula.replaceAll(`__SHA_${target}__`, present.get(target)?.sha256 ?? 'MISSING');
write(path.join(out, 'homebrew/parity.rb'), formula);

// ---- nothing private leaves ----
const FORBIDDEN = [
  [/__PARITY_[A-Z_]+__/, 'an unfilled placeholder'],
  [/github\.com\/x1991labs\/parity(?!-action)/, 'a link to the private repository'],
  [/-----BEGIN (EC |)PRIVATE KEY-----/, 'a private key'],
  [/crates\/parity-|apps\/web|supabase\//, 'a path inside the private repository'],
];
const walk = (dir) => readdirSync(dir).flatMap((name) => (statSync(path.join(dir, name)).isDirectory() ? walk(path.join(dir, name)) : [path.join(dir, name)]));
for (const file of [...walk(repo), ...walk(downloads), ...walk(path.join(out, 'homebrew'))]) {
  const text = readFileSync(file, 'utf8');
  for (const [pattern, what] of FORBIDDEN) {
    if (pattern.test(text)) die(`${path.relative(out, file)} contains ${what}`);
  }
}

if (reasons.length > 0) {
  write(path.join(out, 'NOT-PUBLISHABLE.txt'), `This tree must not be published:\n${reasons.map((r) => `- ${r}`).join('\n')}\n`);
  console.log(`staged ${path.relative(ROOT, out)} — NOT PUBLISHABLE:\n${reasons.map((r) => `  - ${r}`).join('\n')}`);
} else {
  write(path.join(out, 'PUBLISHABLE'), `v${version}, key ${keyId(signer)}\n`);
  console.log(`staged ${path.relative(ROOT, out)} — ready for the owner's review. Nothing has been published.`);
}
