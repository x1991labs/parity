// What every reproduction needs from the place it runs in: the binary under test, the
// repository, and a scratch directory of its own.
//
// Exit convention of a reproduction: 0 the defect reproduces, 1 it does not. Anything else is an
// error. A script that crashes says nothing about the defect, so an uncaught error ends the
// process with 70 here instead of Node's own 1, which would read as "does not reproduce".
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The root of the checkout this suite lives in. */
export const repositoryRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)));

/** The binary under test: PARITY_BIN, or the debug build of this checkout. */
export const parityBinary = process.env.PARITY_BIN ? resolve(process.env.PARITY_BIN) : join(repositoryRoot, 'target', 'debug', 'parity');

/**
 * A directory made for this process alone, under the system's temporary directory, removed when
 * the process ends. The path is as the system gives it, not resolved: where the temporary
 * directory is reached through a symbolic link (macOS), a reproduction that is about such a path
 * needs it that way, and one that needs the real path resolves it itself.
 */
export const scratchRoot = mkdtempSync(join(tmpdir(), 'parity-adversarial-'));

process.on('exit', () => {
  try { rmSync(scratchRoot, { recursive: true, force: true }); } catch { /* nothing more can be done at exit */ }
});
for (const [signal, number] of [['SIGHUP', 1], ['SIGINT', 2], ['SIGTERM', 15]]) process.on(signal, () => process.exit(128 + number));

const crashed = (error) => {
  console.error(error instanceof Error ? error.stack : error);
  console.error('The reproduction crashed: this is an error, not a verdict on the defect.');
  process.exit(70);
};
process.on('uncaughtException', crashed);
process.on('unhandledRejection', crashed);
