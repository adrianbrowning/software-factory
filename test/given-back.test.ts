import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { readRun, withRun, type Workspace } from '../src/run.ts';
import { recordReview, runChecks, startReview } from '../src/review.ts';
import { approvePlan, nextSlice, planSlices, resolveStall } from '../src/workflow.ts';
import { commit, finding, fixItems, newRun, review, sh, slice, step, tempRepo, workspace } from './helpers.ts';
import { ctx, load } from './extension.ts';

/** A check that passes while `.git/env-ok` exists: the environment, not a commit, decides it. */
const ENV_CHECK = 'test -f .git/env-ok';

const envOk = (ws: Workspace, ok: boolean) => {
  const file = join(ws.root, '.git', 'env-ok');
  if (ok) writeFileSync(file, '');
  else rmSync(file, { force: true });
};

const checks = (ws: Workspace) => step(ws, run => runChecks(ws, run));
const first = (ws: Workspace) => readRun(ws, 'demo').slices[0];

async function started(overrides: Parameters<typeof workspace>[0] = {}) {
  const ws = workspace({ checks: [ENV_CHECK], maxRounds: 5, ...overrides });
  await newRun(ws, [slice('Feature')]);
  await step(ws, run => nextSlice(ws, run));
  commit(ws, 'work.txt');
  return ws;
}

describe('factory_checks gives back fix rounds that a pass on the same commit shows were not code defects', () => {
  it('gives back one red round, records the count, and keeps the fix file number', async () => {
    using ws = await started();
    const red = await checks(ws);
    assert.ok(!red.passed);
    assert.equal(first(ws)?.fixRounds, 1);

    envOk(ws, true);
    const pass = await checks(ws);
    assert.ok(pass.passed);
    assert.equal(first(ws)?.fixRounds, 0);
    assert.equal(first(ws)?.fixFiles, 1);
    assert.deepEqual(pass.unaccounted, []);
    assert.deepEqual(first(ws)?.fixItems, []);
    const events = readRun(ws, 'demo').events.filter(event => event.kind === 'fix-rounds-given-back');
    assert.deepEqual(events.map(event => event.detail), [`1 on ${pass.sha.slice(0, 12)}`]);

    envOk(ws, false);
    sh(ws.root, 'commit', '--allow-empty', '-qm', 'next');
    const next = await checks(ws);
    assert.ok(!next.passed);
    assert.match(next.fixPath, /fixes\/01-f2\.md$/);
  });

  it('an interactive red checks run at fixRounds roundLimit - 1 counts the round and does not stall', async () => {
    using ws = await started({ maxRounds: 2 });
    await checks(ws);
    assert.equal(first(ws)?.fixRounds, 1);
    await checks(ws);
    assert.equal(first(ws)?.fixRounds, 2);
    assert.equal(first(ws)?.stalled, false);
  });

  it('gives back two rounds of two red runs in a row', async () => {
    using ws = await started();
    await checks(ws);
    await checks(ws);
    assert.equal(first(ws)?.fixRounds, 2);
    envOk(ws, true);
    assert.ok((await checks(ws)).passed);
    assert.equal(first(ws)?.fixRounds, 0);
    assert.equal(readRun(ws, 'demo').events.find(event => event.kind === 'fix-rounds-given-back')?.detail.startsWith('2 on '), true);
  });

  it('gives back only the rounds counted on the commit that passes', async () => {
    using ws = await started();
    await checks(ws);
    commit(ws, 'more.txt');
    await checks(ws);
    assert.equal(first(ws)?.fixRounds, 2);
    envOk(ws, true);
    assert.ok((await checks(ws)).passed);
    assert.equal(first(ws)?.fixRounds, 1);
  });

  it('gives back a round that an interactive stall continue counted', async () => {
    using ws = await started({ maxRounds: 1 });
    await checks(ws);
    const stalled = await checks(ws);
    assert.ok(!stalled.passed && stalled.stalled);
    await step(ws, run => resolveStall(ws, run, 'continue'));
    assert.equal(first(ws)?.fixRounds, 2);
    envOk(ws, true);
    assert.ok((await checks(ws)).passed);
    assert.equal(first(ws)?.fixRounds, 0);
  });

  it('removes the check items of a stalled red run that counted no round, and keeps the rounds of earlier commits', async () => {
    using ws = await started({ maxRounds: 1 });
    await checks(ws);
    commit(ws, 'more.txt');
    const stalled = await checks(ws);
    assert.ok(!stalled.passed && stalled.stalled);
    assert.deepEqual(first(ws)?.redChecks?.rounds, 0);
    assert.deepEqual(first(ws)?.fixItems.map(item => item.id).filter(id => id.startsWith('check-f2')), ['check-f2-1']);
    await step(ws, run => {
      const [current] = run.slices;
      if (current !== undefined) {
        current.stalled = false;
        current.phase = 'checks';
      }
    });
    envOk(ws, true);
    const pass = await checks(ws);
    assert.ok(pass.passed);
    assert.equal(first(ws)?.fixRounds, 1);
    assert.deepEqual(first(ws)?.fixItems.map(item => item.id), ['check-f1-1']);
    assert.deepEqual(pass.unaccounted, []);
  });

  it('gives nothing back for a slice saved without the field', async () => {
    using ws = await started();
    await checks(ws);
    await step(ws, run => {
      const [current] = run.slices;
      if (current !== undefined) current.redChecks = undefined;
    });
    envOk(ws, true);
    const pass = await checks(ws);
    assert.ok(pass.passed);
    assert.equal(first(ws)?.fixRounds, 1);
    assert.equal(pass.unchanged, true);
  });

  it('gives back only the checks round, and keeps the items of an earlier review round pending', async () => {
    using ws = await started();
    commit(ws, 'ok');
    envOk(ws, true);
    await checks(ws);
    const { reviewId } = await step(ws, run => startReview(ws, run));
    await review(ws, reviewId, [finding('bug', 'high', 'null-crash')]);
    assert.equal((await step(ws, run => recordReview(ws, run))).kind, 'fix');
    assert.equal(first(ws)?.fixRounds, 1);

    envOk(ws, false);
    await checks(ws);
    assert.equal(first(ws)?.fixRounds, 2);
    envOk(ws, true);
    assert.ok((await checks(ws)).passed);
    assert.equal(first(ws)?.fixRounds, 1);
    const data = (await step(ws, run => startReview(ws, run))).dataFile;
    const listed = fixItems(data);
    assert.match(listed, /null-crash/);
    assert.doesNotMatch(listed, /check-f2-1/);
  });
});

describe('tree fix items', () => {
  it('leave the pending fix items with the check items when the pass gives their round back', async () => {
    using ws = await started({ checks: ['if test -f .git/env-ok; then exit 0; else touch dirty.txt; exit 1; fi'] });
    await checks(ws);
    assert.deepEqual(first(ws)?.fixItems.map(item => item.id), ['check-f1-1', 'tree-f1']);
    rmSync(join(ws.root, 'dirty.txt'));
    envOk(ws, true);
    assert.ok((await checks(ws)).passed);
    assert.deepEqual(first(ws)?.fixItems, []);
    assert.equal(first(ws)?.fixRounds, 0);
    const listed = fixItems((await step(ws, run => startReview(ws, run))).dataFile);
    assert.doesNotMatch(listed, /check-f1-1|tree-f1/);
  });
});

describe('a review round', () => {
  it('is not given back by a passing checks run on the same commit', async () => {
    using ws = await started();
    commit(ws, 'ok');
    envOk(ws, true);
    await checks(ws);
    const { reviewId } = await step(ws, run => startReview(ws, run));
    await review(ws, reviewId, [finding('bug', 'high', 'null-crash')]);
    await step(ws, run => recordReview(ws, run));
    const same = await checks(ws);
    assert.ok(same.passed);
    assert.equal(first(ws)?.fixRounds, 1);
    assert.equal(same.unchanged, true);
  });
});

/** Runs red checks `reds` times through the factory_checks tool, then a pass on the same commit; returns the passed reply and the commit. */
async function replyAfter(reds: number, redReview = false) {
  using repo = tempRepo('factory-given-back-', { '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: [ENV_CHECK], maxRounds: 3 }) });
  const tools = load();
  const call = async (name: string, params: unknown) => {
    const caller = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { notify() {} } };
    const result = (await tools.get(name)?.execute('id', params, undefined, undefined, caller)) as { content: { text: string }[] };
    return result.content[0]?.text ?? '';
  };
  await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
  const ws: Workspace = { config: loadConfig(repo.root), root: repo.root };
  await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, [slice('Feature')])));
  await withRun(ws, 'demo', run => nextSlice(ws, run));
  commit(ws, 'work.txt');
  const sha = sh(repo.root, 'rev-parse', 'HEAD');
  for (let i = 0; i < reds; i += 1) assert.match(await call('factory_checks', {}), /^Checks failed\./);
  envOk(ws, true);
  const passed = await call('factory_checks', {});
  if (redReview) {
    const { reviewId } = await step(ws, run => startReview(ws, run));
    await review(ws, reviewId, [{ ...finding('bug', 'high', 'null-crash'), path: 'work.txt' }]);
    await step(ws, run => recordReview(ws, run));
  }
  return { again: await call('factory_checks', {}), passed, sha };
}

describe('factory_checks reply for given-back fix rounds', () => {
  for (const rounds of [1, 2]) {
    it(`says ${rounds} round${rounds === 1 ? ' was' : 's were'} given back, and leaves out the unchanged and unaccounted notes`, async () => {
      const { passed, sha } = await replyAfter(rounds);
      assert.match(passed, /^All checks passed\./);
      assert.ok(passed.includes(`\nFix rounds given back: ${rounds} (the checks passed on ${sha.slice(0, 12)}, the commit the red checks of those rounds ran on, so those failures were not code defects).`));
      assert.doesNotMatch(passed, /No new commits since the fix file\./);
      assert.doesNotMatch(passed, /Fix file items the implementer report does not account for/);
    });
  }
});

describe('factory_checks reply when nothing is given back', () => {
  it('keeps the unchanged note and leaves out the given-back line', async () => {
    const { again, passed } = await replyAfter(0, true);
    assert.doesNotMatch(passed, /Fix rounds given back/);
    assert.match(again, /^All checks (already )?passed/);
    assert.doesNotMatch(again, /Fix rounds given back/);
    assert.match(again, /No new commits since the fix file\./);
  });
});
