// Which engine a round was run on, and whether the binary may be used at all.
//
// A result is tied to an engine by three things, all recorded: the last commit under `crates/`
// of the checkout the rig runs from, the sha256 of the binary, and what `parity --version`
// prints. The decision is a pure function (`checkBinary`) so that it can be tested without a
// binary; `describeEngine` gathers its inputs. A result is tied to the rig that measured it
// by the revision of the checkout, and `rigDiffers` says what of the rig changed between two.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

/** Runs of 7 to 40 hexadecimal digits in a version text: what a commit would look like. */
export const commitCandidates = (version) => String(version).match(/\b[0-9a-f]{7,40}\b/g) ?? [];

/**
 * Decides whether a binary may be used for a round. Throws, with the reason, when it may not.
 *
 * - If the version text names a commit of this checkout, the binary is accepted only when that
 *   commit's engine sources are the checkout's: `sameSources(commit)` says whether `crates/`,
 *   `Cargo.toml` and `Cargo.lock` at that commit are what they are at HEAD. The last engine
 *   commit itself always qualifies; so does a later commit that changed nothing in the engine
 *   (the commit a freeze tag points to, say). Dates are not consulted in this case.
 * - If it names something that looks like a commit and is not one of this checkout, refused.
 * - If it says the sources were modified when it was built, refused.
 * - If it names no commit (as `parity 0.1.0` did in round 1), the check of round 1 stays: the
 *   binary must not be older than the last engine commit.
 *
 * `resolve(text)` gives the full hash of a commit of this checkout, or null.
 */
export function checkBinary({ version, builtMs, engineCommit, engineCommitDate, resolve, sameSources }) {
  if (/\b(dirty|modified|uncommitted)\b/i.test(version)) throw new Error(`the binary says it was built from modified sources (${version}): build it from a committed revision`);
  const candidates = commitCandidates(version);
  for (const candidate of candidates) {
    const commit = resolve(candidate);
    if (!commit) continue;
    if (commit !== engineCommit && !sameSources(commit)) throw new Error(`the binary says it was built from ${candidate}, whose engine sources are not this checkout's (last engine commit ${engineCommit.slice(0, 12)}): build it from this checkout`);
    return { verified_by: 'commit', binary_commit: commit };
  }
  // Digits alone are a date or a build number; with a letter in it, it was meant as a commit.
  const unknown = candidates.find((candidate) => /[a-f]/.test(candidate));
  if (unknown) throw new Error(`the binary says it was built from ${unknown}, which is not a commit of this checkout: build it from this checkout`);
  if (Date.parse(engineCommitDate) > builtMs + 1000) throw new Error('the binary was built before the last engine commit: rebuild it');
  return { verified_by: 'date', binary_commit: null };
}

/**
 * Reads the checkout and the binary, refuses what `checkBinary` refuses, and returns the
 * record that goes into the results. The first four members are round 1's, unchanged.
 */
export function describeEngine(binary, root) {
  const git = (...argv) => { try { return execFileSync('git', argv, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
  const revision = git('rev-parse', 'HEAD');
  const [engineCommit, engineCommitDate] = git('log', '-1', '--format=%H %cI', '--', 'crates').split(' ');
  // The lock file and the workspace manifest decide what is compiled as much as `crates/` does.
  if (git('status', '--porcelain', '--', 'crates', 'Cargo.toml', 'Cargo.lock').length > 0) throw new Error('the engine has uncommitted changes: an acceptance round runs on a committed revision');
  const built = statSync(binary).mtimeMs;
  const version = execFileSync(binary, ['--version'], { encoding: 'utf8' }).trim();
  const sources = (commit) => ['crates', 'Cargo.toml', 'Cargo.lock'].map((part) => git('rev-parse', '--verify', '--quiet', `${commit}:${part}`)).join(' ');
  const checked = checkBinary({
    version,
    builtMs: built,
    engineCommit,
    engineCommitDate,
    resolve: (text) => git('rev-parse', '--verify', '--quiet', `${text}^{commit}`) || null,
    sameSources: (commit) => sources(commit) === sources('HEAD'),
  });
  return {
    revision,
    last_engine_commit: engineCommit,
    binary_built: new Date(built).toISOString(),
    version,
    binary: binary,
    binary_sha256: createHash('sha256').update(readFileSync(binary)).digest('hex'),
    binary_commit: checked.binary_commit,
    binary_checked_by: checked.verified_by,
    // Files of the rig that differ from the revision named above.
    rig_uncommitted: uncommitted(root, 'scripts'),
  };
}

/**
 * The files under `paths` that differ from the checked-out revision, by name. Each line of
 * `git status --porcelain` is two letters of state, a space and the name, and the first letter
 * is often a space: the output is taken as it is, never trimmed, or the first name loses its
 * first letter.
 */
export function uncommitted(root, ...paths) {
  let out = '';
  try { out = execFileSync('git', ['status', '--porcelain', '--', ...paths], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch {}
  return out.split('\n').filter((line) => line.length > 3).map((line) => line.slice(3));
}

/** What the rig is: the programs that conduct a round, read the reports and score them. */
export const RIG_PATHS = ['scripts/eval', 'scripts/eval-acceptance.mjs', 'scripts/eval-acceptance-2.mjs', 'scripts/eval-acceptance-rehearsal.mjs', 'scripts/eval-acceptance-1-regression.mjs'];
/**
 * What of the rig differs between two revisions of the checkout: the names of the files, an
 * empty list when it is the same rig (a commit that only added results changes nothing here),
 * or null when it cannot be told (a revision this checkout does not have, or none recorded).
 */
export function rigDiffers(root, earlier, now) {
  if (!earlier || !now) return null;
  if (earlier === now) return [];
  try {
    for (const revision of [earlier, now]) execFileSync('git', ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`], { cwd: root, stdio: 'ignore' });
    return execFileSync('git', ['diff', '--name-only', earlier, now, '--', ...RIG_PATHS], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean);
  } catch {
    return null;
  }
}

/** What must be the same when a replacement is run after the round: the engine, to the byte. */
export function sameEngine(earlier, now) {
  const differing = ['last_engine_commit', 'version', 'binary_sha256'].filter((member) => earlier?.[member] !== undefined && earlier[member] !== now[member]);
  return differing;
}
