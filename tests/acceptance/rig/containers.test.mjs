// The rig removes the containers it creates together with their anonymous volumes.
//
//   node --test tests/acceptance/rig/
//
// `docker rm -f` leaves the anonymous volumes of a container behind, and every evaluation
// starts and removes a dozen containers: 93 such volumes were found on the evaluation machine.
// The second test needs Docker and the `alpine` image and is skipped without them. It creates
// one container under a name of its own and touches no other container, image or volume.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { removeContainers } from '../../../scripts/eval/harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const docker = (...argv) => execFileSync('docker', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

test('no file of the rig removes a container without its volumes', () => {
  const files = [...readdirSync(path.join(ROOT, 'scripts/eval')).map((name) => `scripts/eval/${name}`), ...readdirSync(path.join(ROOT, 'scripts')).filter((name) => name.startsWith('eval-')).map((name) => `scripts/${name}`)].filter((name) => name.endsWith('.mjs'));
  assert.ok(files.length >= 10);
  const bare = [];
  for (const file of files) {
    for (const [i, line] of readFileSync(path.join(ROOT, file), 'utf8').split('\n').entries()) {
      // `docker('rm', …)` anywhere but in the one function that adds `-v`.
      if (/docker\(\s*'rm'/.test(line) && !/'-v'/.test(line)) bare.push(`${file}:${i + 1}`);
    }
  }
  assert.deepEqual(bare, []);
});

test('a removed container leaves no volume behind', (t) => {
  try {
    docker('image', 'inspect', 'alpine');
  } catch {
    return t.skip('Docker or the alpine image is not available');
  }
  const name = `parity-rig-volume-check-${process.pid}`;
  docker('run', '-d', '--name', name, '-v', '/data', 'alpine', 'sleep', '120');
  let volume;
  try {
    volume = docker('inspect', '--format', '{{range .Mounts}}{{.Name}}{{end}}', name);
    assert.match(volume, /^[0-9a-f]{64}$/, 'the container has an anonymous volume');
  } finally {
    removeContainers([name]);
  }
  assert.throws(() => docker('container', 'inspect', name), 'the container is gone');
  assert.throws(() => docker('volume', 'inspect', volume), 'and so is its volume');
  // Removing nothing, or something that is not there, is not an error for the caller.
  removeContainers([]);
  removeContainers([name]);
});
