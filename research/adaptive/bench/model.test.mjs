import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { propose } from './model.mjs';

const catalog = [
  { id: 'list', title: 'List local offices', method: 'GET', path: '/fixture-private-path',
    inputs: {}, outputs: { id: { title: 'Office reference', path: '$.hidden_pointer' } } },
  { id: 'hours', title: 'Read office hours', method: 'GET', path: '/fixture-hours/{office}',
    inputs: { office: { title: 'Office reference', location: 'path' } }, outputs: {} },
];

async function withStub(source, run) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'parity-inference-test-'));
  const bin = path.join(scratch, 'bin');
  const saved = process.env.PATH;
  try {
    await mkdir(bin);
    await writeFile(path.join(bin, 'codex'), `#!${process.execPath}\n${source}\n`, { mode: 0o700 });
    process.env.PATH = `${bin}:${saved}`;
    return await run(scratch);
  } finally {
    process.env.PATH = saved;
    await rm(scratch, { recursive: true, force: true });
  }
}

test('the adapter projects catalog fields and accepts only the structured proposal', async () => {
  const stub = `
    const fs = require('node:fs');
    const assert = require('node:assert/strict');
    const prompt = fs.readFileSync(0, 'utf8');
    assert(prompt.includes('Office reference'));
    assert(!prompt.includes('fixture-private-path'));
    assert(!prompt.includes('hidden_pointer'));
    assert(process.argv.includes('--ignore-user-config'));
    assert(process.argv.includes('shell_tool'));
    assert.equal(fs.readdirSync(process.cwd()).length, 0);
    const plan = { steps: [{operation:'list',bindings:[]},{operation:'hours',bindings:[{input:'office',step:0,output:'id'}]}] };
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(plan)}}));
    console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:19,cached_input_tokens:5,output_tokens:11}}));
  `;
  const result = await withStub(stub, (cwd) => propose({ catalog, cwd }));
  assert.deepEqual(result.proposal.steps[1].bindings, { office: { step: 0, output: 'id' } });
  assert.deepEqual(result.usage, { input_tokens: 19, cached_input_tokens: 5, output_tokens: 11 });
});

test('tool activity and provider details do not become planning evidence', async () => {
  const stub = `
    require('node:fs').readFileSync(0);
    console.error('private provider marker');
    console.log(JSON.stringify({type:'item.started',item:{type:'command_execution',command:'private provider marker'}}));
  `;
  await assert.rejects(withStub(stub, (cwd) => propose({ catalog, cwd })), {
    message: 'Codex attempted a tool call during synthetic inference.',
  });
});

test('the previous proposal cannot smuggle a raw value back into a prompt', async () => {
  await assert.rejects(propose({
    catalog, previous: { steps: [{ operation: 'list', bindings: {}, raw: 'fixture-private-value' }] },
  }), { message: 'A proposal step has an invalid shape.' });
});
