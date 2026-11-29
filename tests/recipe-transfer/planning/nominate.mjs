import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const work = mkdtempSync(path.join(tmpdir(), 'synthetic-nomination-'));
const out = process.argv[2];
if (!out) throw new Error('usage: node nominate.mjs OUTPUT.json');
const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const features = [
  'shell_tool',
  'unified_exec',
  'apps',
  'plugins',
  'hooks',
  'memories',
  'browser_use',
  'browser_use_external',
  'in_app_browser',
  'computer_use',
  'image_generation',
  'multi_agent',
  'goals',
  'sleep_tool',
  'tool_suggest',
  'skill_search',
  'skill_mcp_dependency_install',
];
const model = 'gpt-6.2-sol';
const args = [
  '--no-daemon',
  '-a',
  'never',
  'exec',
  '--ephemeral',
  '--ignore-user-config',
  '--ignore-rules',
  '--skip-git-repo-check',
  '--sandbox',
  'read-only',
  '--json',
  '-m',
  model,
  '-c',
  'web_search="disabled"',
  '-c',
  'project_doc_max_bytes=0',
  '-c',
  'model_reasoning_effort="low"',
  '-c',
  'tools.update_plan.enabled=false',
  '--enable',
  'skip_host_skill_discovery',
  ...features.flatMap((f) => ['--disable', f]),
  '--output-schema',
  path.join(work, 'response-schema.json'),
  '-',
];
const schema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { case: { type: 'string' }, pointers: { type: 'array', items: { type: 'string' } } },
        required: ['case', 'pointers'],
      },
    },
  },
  required: ['results'],
};
try {
  writeFileSync(path.join(work, 'response-schema.json'), JSON.stringify(schema));
  const prompt = read('prompt.txt') + '\n' + read('cases.json');
  const started = performance.now();
  // Keep only the executable path and locale in the inherited environment. Auth
  // uses the installed ChatGPT login. No fixture paths enter this process.
  const env = { PATH: process.env.PATH, LANG: 'en_US.UTF-8', NO_COLOR: '1' };
  const child = spawnSync('codex', args, {
    cwd: work,
    env,
    input: prompt,
    encoding: 'utf8',
    timeout: 180000,
    maxBuffer: 1024 * 1024 * 4,
  });
  const events = (child.stdout || '')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((s) => {
      try {
        return JSON.parse(s);
      } catch {
        return { type: 'unparsed' };
      }
    });
  const calls = events.flatMap((e) =>
    e.item && !['agent_message', 'reasoning', 'plan', 'error'].includes(e.item.type) ? [e.item.type] : [],
  );
  const messages = events.filter((e) => e.type === 'item.completed' && e.item?.type === 'agent_message');
  let parsed;
  try {
    parsed = JSON.parse(messages.at(-1)?.item.text);
  } catch {}
  const summary = {
    model,
    reasoning: 'low',
    cli: spawnSync('codex', ['--version'], { encoding: 'utf8' }).stdout.trim(),
    elapsedMs: Math.round(performance.now() - started),
    status: child.status,
    events: events.map((e) => e.type),
    itemTypes: events.flatMap((e) => (e.item ? [e.item.type] : [])),
    toolEvents: calls,
    usage: events.find((e) => e.type === 'turn.completed')?.usage ?? null,
    answer: parsed ?? null,
  };
  if (child.status !== 0) {
    summary.error = (child.stderr || child.error?.message || '')
      .split('\n')
      .filter((s) => /error|invalid|unknown|failed|timeout|denied/i.test(s))
      .slice(-3)
      .map((s) => s.slice(0, 280));
  }
  writeFileSync(out, JSON.stringify(summary, null, 2) + '\n');
  console.log(
    JSON.stringify({
      status: summary.status,
      elapsedMs: summary.elapsedMs,
      usage: summary.usage,
      itemTypes: events.flatMap((e) => (e.item ? [e.item.type] : [])),
      toolEvents: calls,
      error: summary.error,
    }),
  );
  if (child.status !== 0 || calls.length || !parsed) process.exitCode = 1;
} finally {
  rmSync(work, { recursive: true, force: true });
}
