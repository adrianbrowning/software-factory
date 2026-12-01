import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { beforeEach, describe, it } from 'node:test';
import { ctx, load } from './extension.ts';
import { resetModuleState } from '../src/index.ts';
import { loadConfig } from '../src/config.ts';
import { readRun, statePath, withRun } from '../src/run.ts';
import { startReview, runChecks } from '../src/review.ts';
import { approvePlan, nextSlice, planSlices } from '../src/workflow.ts';
import { tempDir, tempRepo } from './helpers.ts';

beforeEach(() => resetModuleState());

const SOURCE = { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' };

const PLAIN = { 'README.md': 'base\n', '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: ['test -f ok'] }) };

/** A repository whose one check blocks until `<gate>/release` exists, after touching `<gate>/started`. */
const blockingRepo = (gate: string) =>
  tempRepo('factory-gate-', { 'README.md': 'base\n', '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: [`touch '${gate}/started'; while [ ! -f '${gate}/release' ]; do sleep 0.02; done; test -f ok`] }) }); // allow-sub-second-sleep: polls for the release file, a duration bound

const mainIn = (cwd: string) => ({ ...ctx('main', 'main'), cwd, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } });

/** Starts run `demo` on one slice with committed work `ok` in `root`, and returns a `call` that runs a tool as the main agent or as `caller`. */
async function started(root: string) {
  const tools = load();
  const main = mainIn(root);
  const call = (name: string, params: unknown = {}, caller: unknown = main) => tools.get(name)?.execute('id', params, undefined, undefined, caller) ?? Promise.reject(new Error('no tool'));
  await call('factory_start', { feature: 'demo', source: SOURCE });
  const ws = { config: loadConfig(root), root };
  const inputs = [{ acceptance: ['works'], blockedBy: [], estimateTokens: 500, noTestReason: 'nothing to test', seams: [], title: 'Feature', whatToBuild: 'Feature' }];
  await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, inputs)));
  await withRun(ws, 'demo', run => nextSlice(ws, run));
  writeFileSync(join(root, 'ok'), 'x\n');
  execFileSync('git', ['add', 'ok'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'add ok'], { cwd: root });
  return { call, tools, ws };
}

const implementer = (root: string) => ({ ...ctx('sub', 'factory-implementer'), cwd: root });
const report = { behaviors: [], checks: [], commits: [], open: [] };

const waitFor = async (file: string) => {
  for (let i = 0; i < 500 && !existsSync(file); i++) await sleep(20); // allow-sub-second-sleep: polls for the started file, a duration bound
  assert.ok(existsSync(file), `${file} never appeared`);
};

describe('one orchestrator factory tool call at a time per checkout', () => {
  it('refuses a second main call while one runs, changes nothing, and accepts the call again after the reply', async () => {
    using gate = tempDir('factory-gate-dir-');
    using repo = blockingRepo(gate.root);
    const { call, ws } = await started(repo.root);
    await call('factory_implementer_report', report, implementer(repo.root));

    const checks = call('factory_checks');
    await waitFor(join(gate.root, 'started'));
    const before = readFileSync(statePath(ws, 'demo'), 'utf8');
    const decide = { decisions: [{ text: 'Accept the tradeoff' }] };
    await assert.rejects(call('factory_decide', decide), (error: Error) => {
      assert.match(error.message, /^factory_decide was refused: factory_checks is in progress for this checkout\. Wait for the factory_checks reply, then call factory_decide again\.$/);
      return true;
    });
    assert.equal(readFileSync(statePath(ws, 'demo'), 'utf8'), before);

    writeFileSync(join(gate.root, 'release'), '');
    assert.match(JSON.stringify(await checks), /All checks passed/);
    const afterChecks = readFileSync(statePath(ws, 'demo'), 'utf8');
    assert.match(JSON.stringify(await call('factory_decide', decide)), /Decisions recorded \(1 in total\)/);
    assert.notEqual(readFileSync(statePath(ws, 'demo'), 'utf8'), afterChecks);
  });

  it('releases the gate when the in-progress call throws', async () => {
    using repo = tempRepo('factory-gate-throw-', PLAIN);
    const { call } = await started(repo.root);
    await assert.rejects(call('factory_review_start', { skip: [] }), (error: Error) => !/was refused/.test(error.message));
    assert.match(JSON.stringify(await call('factory_status')), /"nextAction"/);
  });

  it('does not refuse a main call in another checkout', async () => {
    using gate = tempDir('factory-gate-dir-');
    using repo = blockingRepo(gate.root);
    using other = tempRepo('factory-gate-other-', PLAIN);
    const { call } = await started(repo.root);
    await call('factory_implementer_report', report, implementer(repo.root));
    await call('factory_start', { feature: 'other', source: SOURCE }, mainIn(other.root));

    const checks = call('factory_checks');
    await waitFor(join(gate.root, 'started'));
    assert.match(JSON.stringify(await call('factory_status', {}, mainIn(other.root))), /"nextAction"/);
    writeFileSync(join(gate.root, 'release'), '');
    await checks;
  });

  it('lets reviewers of two domains submit together', async () => {
    using repo = tempRepo('factory-gate-review-', PLAIN);
    const { call, ws } = await started(repo.root);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    const reviewer = { ...ctx('sub', 'factory-reviewer'), cwd: repo.root };
    await Promise.all(['bug', 'thermo'].map(domain => call('factory_review_submit', { domain, findings: [], reviewId }, reviewer)));
    const submissions = readRun(ws, 'demo').slices[0]?.review?.submissions;
    assert.deepEqual(Object.keys(submissions ?? {}).toSorted(), ['bug', 'thermo']);
  });
});
