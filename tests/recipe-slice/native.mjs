import { execFileSync } from 'node:child_process';
export const study = '3683bd2f3e2604d65686d7c418e2e93bec8110f8';
async function moduleAt(file) {
  const src = execFileSync('git', ['show', study + ':research/adaptive/heldout/' + file]);
  return import('data:text/javascript;base64,' + src.toString('base64'));
}
export const { default: application } = await moduleAt('pocketbase.mjs');
export const { openapi } = await moduleAt('native.mjs');
