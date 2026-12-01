// Setup helper for scripts/smoke-stop-gate.sh (not part of `pnpm run test`).
// Builds a throwaway headless run named `demo` with an approved plan, so its status is `running`: the session_stop gate
// lets a stop through unless the run is running and owned by the stopping session. No review is open, no slice work done.
// Usage: node scripts/smoke-stop-gate-setup.ts <empty repo dir> <model>
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadConfig } from '../src/config.ts';
import { withRun, type Run } from '../src/run.ts';
import { approvePlan, planSlices } from '../src/workflow.ts';
import { ctx, load } from '../test/extension.ts';

const [root, model] = process.argv.slice(2);
if (root === undefined || model === undefined) throw new Error('Usage: smoke-stop-gate-setup.ts <repo dir> <model>');

const git = (...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=s@s', '-c', 'user.name=s', '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
git('init', '-q', '-b', 'main');
mkdirSync(join(root, '.omp'));
writeFileSync(join(root, '.omp/factory.json'), JSON.stringify({ baseRef: 'main', checks: ['true'], models: { implementer: { model } } }));
writeFileSync(join(root, 'demo.md'), '# Demo\n\nAdd a greeting function.\n');
git('add', '.');
git('commit', '-qm', 'base');

const commands = new Map<string, { handler: (args: string, caller: unknown) => Promise<void> }>();
load({ commands, sent: [] });
const noDialog = async (title: string) => { throw new Error(`dialog: ${title}`); };
const caller = { ...ctx('main', 'main'), cwd: root, hasUI: true, models: { resolve: () => ({}) }, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: noDialog, notify() {}, select: noDialog } };
await commands.get('factory')?.handler('headless demo.md', caller);
const ws = { config: loadConfig(root), root };
const slice = { acceptance: ['Greeting works'], blockedBy: [], estimateTokens: 500, noTestReason: 'smoke: nothing to test', seams: [], title: 'Greeting', whatToBuild: 'Greeting' };
await withRun(ws, 'demo', (run: Run) => approvePlan(ws, run, planSlices(ws, run, [slice])));
console.log(JSON.stringify({ root }));
