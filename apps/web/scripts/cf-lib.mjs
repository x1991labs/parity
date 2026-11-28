/**
 * Shared by the cf-* scripts (plain Node, no dependencies).
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export const APP_DIR = path.resolve(import.meta.dirname, '..');
export const REPO_DIR = path.resolve(APP_DIR, '..', '..');
export const OUTPUT_DIR = path.join(APP_DIR, '.open-next');

/** The disposable local database of the Workers preview. */
export const DB = {
  container: 'parity-cf-pg',
  image: 'postgres:17-alpine',
  host: '127.0.0.1',
  port: 54329,
  user: 'parity',
  password: 'parity', // local container only; not a secret
  database: 'parity',
};
export const DB_URL = `postgresql://${DB.user}:${DB.password}@${DB.host}:${DB.port}/${DB.database}`;

export const PREVIEW_PORT = Number(process.env.PARITY_CF_PORT || 8799);
export const WRANGLER_ENV = 'development';

/** A binary from the workspace's node_modules (hoisted to the repo root, or local). */
export function bin(name) {
  for (const dir of [path.join(APP_DIR, 'node_modules', '.bin'), path.join(REPO_DIR, 'node_modules', '.bin')]) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`Cannot find ${name} in node_modules/.bin — run npm install at the repository root`);
}

/** Runs a command to completion with inherited output. Throws on a non-zero exit. */
export function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: APP_DIR, stdio: 'inherit', ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} ${args[0] ?? ''} exited with ${result.status}`);
}

/** Runs a command and returns its stdout (trimmed), or null when it fails. */
export function capture(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: APP_DIR, encoding: 'utf8', ...options });
  return result.status === 0 ? result.stdout.trim() : null;
}

export { spawn };

export function portOpen(port, host = '127.0.0.1', timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.connect({ port, host });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Every file under `dir`, depth first. */
export function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

export const fileSize = (file) => statSync(file).size;
export const readText = (file) => readFileSync(file, 'utf8');
