// Builds the standalone, publicly distributable Shop API example:
//
//     node scripts/package-shop-api-example.mjs
//
// Output: apps/web/public/downloads/parity-shop-api-example-<version>.tar.gz and its
// .sha256, which the website serves at /downloads/. Both files are committed; run this
// again whenever the example changes.
//
// The archive contains the example service, its OpenAPI document, its Parity
// configuration and scenarios, and nothing else. Parity itself is proprietary:
// this script copies an explicit allowlist and then refuses to finish if any
// packaged file points into the product's source tree. Only the example is MIT-licensed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'examples/shop-api');
const version = JSON.parse(readFileSync(join(root, 'apps/web/package.json'), 'utf8')).version;
const name = `parity-shop-api-example-${version}`;

/** Everything that ships. Anything not listed here stays out. */
const ALLOW = ['README.md', 'LICENSE', 'server.mjs', 'openapi.yaml', 'parity.yaml', 'tests', '.github/workflows/parity.yml'];

/** A packaged file must not lead back into the proprietary tree. */
const FORBIDDEN = [/crates\//, /apps\/web/, /packages\/(ui|email|parity-report)/, /cargo (install|build)/, /github\.com\/x1991labs\/parity(?!-action)/, /\.\.\//];

const stage = mkdtempSync(join(tmpdir(), 'parity-example-'));
const out = join(stage, name);
for (const entry of ALLOW) {
  const to = join(out, entry);
  mkdirSync(dirname(to), { recursive: true });
  cpSync(join(source, entry), to, { recursive: true });
}

function files(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? files(full) : [full];
  });
}

const problems = [];
for (const file of files(out)) {
  const text = readFileSync(file, 'utf8');
  for (const pattern of FORBIDDEN) {
    const match = pattern.exec(text);
    if (match) problems.push(`${relative(out, file)}: contains "${match[0]}"`);
  }
}
if (problems.length > 0) {
  rmSync(stage, { recursive: true, force: true });
  console.error('Refusing to package: the example refers to the product source tree.\n  ' + problems.join('\n  '));
  process.exit(1);
}

const dist = join(root, 'apps/web/public/downloads');
mkdirSync(dist, { recursive: true });
const archive = join(dist, `${name}.tar.gz`);
execFileSync('tar', ['-czf', archive, '-C', stage, name], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
writeFileSync(`${archive}.sha256`, `${digest}  ${name}.tar.gz\n`);
rmSync(stage, { recursive: true, force: true });

console.log(`${relative(root, archive)}  sha256 ${digest}`);
