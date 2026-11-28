#!/usr/bin/env node
// Writes THIRD-PARTY-NOTICES.txt: every crate linked into the `parity` binary, with its
// licence expression and the licence and notice files its authors ship.
//
//   node scripts/release/third-party-notices.mjs [--target <triple>] [--out <file>]
//
// The binary statically links these crates, and their licences (MIT, Apache-2.0, BSD, ISC and
// others) require that the notices travel with it. The file goes into every release archive.
// The script fails if a linked crate declares no licence or ships no licence text, rather
// than producing a file that looks complete and is not.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const target = option('--target');
const out = path.resolve(option('--out') ?? path.join(ROOT, 'THIRD-PARTY-NOTICES.txt'));

const metadataArgs = ['metadata', '--format-version', '1', '--locked'];
if (target) metadataArgs.push('--filter-platform', target);
const metadata = JSON.parse(execFileSync('cargo', metadataArgs, { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 }).toString());
const packages = new Map(metadata.packages.map((p) => [p.id, p]));
const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
const root = metadata.packages.find((p) => p.name === 'parity-cli');
if (!root) throw new Error('parity-cli is not in the workspace');

// Follow normal dependencies only: build scripts and test helpers are not in the binary.
const linked = new Set();
const queue = [root.id];
while (queue.length > 0) {
  const id = queue.pop();
  if (linked.has(id)) continue;
  linked.add(id);
  for (const dep of nodes.get(id)?.deps ?? []) {
    if (dep.dep_kinds.some((kind) => kind.kind === null)) queue.push(dep.pkg);
  }
}

const own = new Set(metadata.workspace_members);
const third = [...linked].filter((id) => !own.has(id)).map((id) => packages.get(id));
third.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

const LICENCE_FILE = /^(licen[sc]e|copying|notice|unlicense|copyright)/i;
const problems = [];
const sections = [];
const texts = new Map(); // identical licence texts are printed once
for (const pkg of third) {
  const dir = path.dirname(pkg.manifest_path);
  if (!pkg.license && !pkg.license_file) problems.push(`${pkg.name} ${pkg.version}: no licence declared`);
  const files = existsSync(dir) ? readdirSync(dir).filter((name) => LICENCE_FILE.test(name)).sort() : [];
  if (pkg.license_file && !files.includes(path.basename(pkg.license_file))) files.push(pkg.license_file);
  if (files.length === 0) problems.push(`${pkg.name} ${pkg.version}: no licence text in the package`);
  const refs = [];
  for (const name of files) {
    const file = path.join(dir, name);
    if (!existsSync(file)) continue;
    const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n').trim();
    if (!texts.has(text)) texts.set(text, { number: texts.size + 1, first: `${pkg.name} ${pkg.version} (${path.basename(name)})` });
    refs.push(`${path.basename(name)}: text ${texts.get(text).number}`);
  }
  sections.push(
    [`${pkg.name} ${pkg.version}`, `  licence: ${pkg.license ?? `see ${pkg.license_file}`}`, pkg.repository ? `  source:  ${pkg.repository}` : null, `  texts:   ${refs.join('; ')}`]
      .filter(Boolean)
      .join('\n'),
  );
}
if (problems.length > 0) {
  console.error(`third-party notices are incomplete:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  process.exit(1);
}

const rule = '='.repeat(78);
const body = [
  'Third-party notices for the Parity command-line program',
  '',
  'Parity is proprietary software of x1991 Labs. The compiled program includes the',
  'open-source components listed below. Each is used under the licence its authors',
  'chose; the full texts follow the list, each printed once and referred to by number.',
  target ? `\nBuilt for ${target}.` : '',
  '',
  rule,
  `Components (${third.length})`,
  rule,
  '',
  sections.join('\n\n'),
  '',
  rule,
  `Licence and notice texts (${texts.size})`,
  rule,
  ...[...texts.entries()].map(([text, meta]) => `\n--- text ${meta.number} (first seen in ${meta.first}) ---\n\n${text}`),
  '',
].join('\n');
writeFileSync(out, body);
const kinds = new Map();
for (const pkg of third) kinds.set(pkg.license, (kinds.get(pkg.license) ?? 0) + 1);
console.log(`${third.length} components, ${texts.size} distinct texts -> ${path.relative(ROOT, out)}`);
if (args.includes('--summary')) for (const [licence, count] of [...kinds].sort((a, b) => b[1] - a[1])) console.log(`  ${String(count).padStart(3)}  ${licence}`);
