import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { diffSkips } from '../src/domain-skips.ts';
import { activeSlice, readRun, type Slice, type Workspace } from '../src/run.ts';
import { runChecks, startReview, submitDomain } from '../src/review.ts';
import { nextSlice } from '../src/workflow.ts';
import { loadConfig } from '../src/config.ts';
import { withRun } from '../src/run.ts';
import { approvePlan, planSlices } from '../src/workflow.ts';
import { ctx, load } from './extension.ts';
import { commit, newRun, sh, slice, step, tempRepo, workspace } from './helpers.ts';

const REASON = /^whitespace-only diff.* \(factory diff rule\)$/;
const noSeams = () => slice('Docs', [], { noTestReason: 'docs only', seams: [] });

/** Opens `input` (a no-seams slice by default) on a branch whose base holds `base`, then runs `change` and commits its result on the slice branch. */
async function open(base: Record<string, string | Buffer>, change: (root: string) => void, input = noSeams()): Promise<Workspace & Disposable> {
  const ws = workspace({ checks: ['true'] });
  for (const [file, content] of Object.entries(base)) commit(ws, file, content as string);
  await newRun(ws, [input]);
  await step(ws, run => nextSlice(ws, run));
  change(ws.root);
  sh(ws.root, 'add', '-A');
  sh(ws.root, 'commit', '-qm', 'slice work');
  return ws;
}

const write = (root: string, file: string, content: string | Buffer) => writeFileSync(join(root, file), content);

async function review(ws: Workspace, skip: unknown = [], keep: unknown = []) {
  await step(ws, run => runChecks(ws, run));
  return step(ws, run => startReview(ws, run, skip, keep));
}

const FIRES: Record<string, [Record<string, string>, (root: string) => void]> = {
  'trailing spaces removed from two lines': [{ 'a.txt': 'one  \ntwo \nthree\n' }, root => write(root, 'a.txt', 'one\ntwo\nthree\n')],
  'indentation only': [{ 'a.txt': '  x\n    y\n' }, root => write(root, 'a.txt', '\tx\n\t\ty\n')],
  'CRLF to LF': [{ 'a.txt': 'x\r\ny\r\n' }, root => write(root, 'a.txt', 'x\ny\n')],
  'whitespace between two tokens': [{ 'a.txt': 'const a = 1;\n' }, root => write(root, 'a.txt', 'const   a =\t1;\n')],
};

const HOLDS: Record<string, [Record<string, string | Buffer>, (root: string) => void]> = {
  'a changed letter': [{ 'a.txt': 'one  \n' }, root => write(root, 'a.txt', 'ona\n')],
  'an added file of only blank lines': [{}, root => write(root, 'blank.txt', '\n\n  \n')],
  'a deleted file': [{ 'a.txt': 'x \n' }, root => rmSync(join(root, 'a.txt'))],
  'a renamed file': [{ 'a.txt': 'some text\nmore\n' }, root => sh(root, 'mv', 'a.txt', 'b.txt')],
  'U+00A0 replaced by a space': [{ 'a.txt': 'a\u00a0b\n' }, root => write(root, 'a.txt', 'a b\n')],
  'a file with a NUL byte': [{ 'a.bin': Buffer.from('a\0b\n') }, root => write(root, 'a.bin', Buffer.from('a\0 b\n'))],
  'a UTF-8 BOM added': [{ 'a.txt': 'x\n' }, root => write(root, 'a.txt', '\ufeffx\n')],
  'invalid UTF-8': [{ 'a.bin': Buffer.from([0x61, 0xff, 0x0a]) }, root => write(root, 'a.bin', Buffer.from([0x61, 0xff, 0x20, 0x0a]))],
};

describe('whitespace-only diff rule', { concurrency: 4 }, () => {
  it('skips testing and stores the diff-rule reason for a whitespace-only diff', async () => {
    const [base, change] = FIRES['trailing spaces removed from two lines'] as (typeof FIRES)[string];
    using ws = await open(base, change);
    const checks = await step(ws, run => runChecks(ws, run));
    assert.ok(checks.passed);
    assert.deepEqual(checks.diffSkipped.map(entry => entry.domain), ['testing']);
    const opened = await step(ws, run => startReview(ws, run));
    assert.ok(!('standing' in opened));
    assert.ok(!opened.domains.includes('testing'));
    assert.deepEqual(opened.diffSkipped.map(entry => entry.domain), ['testing']);
    const stored = activeSlice(readRun(ws, 'demo'))?.review?.skipped.filter(entry => entry.domain === 'testing') ?? [];
    assert.equal(stored.length, 1);
    assert.match(stored[0]?.reason ?? '', REASON);
    assert.match(readRun(ws, 'demo').events.at(-1)?.detail ?? '', /testing \(whitespace-only diff/);
    await assert.rejects(step(ws, run => submitDomain(ws, run, { agentId: 'r-testing', domain: 'testing', findings: [], reviewId: opened.reviewId })), /skipped/);
  });

  for (const [name, [base, change]] of Object.entries(FIRES)) {
    it(`fires for ${name}`, async () => {
      using ws = await open(base, change);
      const opened = await review(ws);
      assert.ok(!opened.domains.includes('testing'), name);
    });
  }

  for (const [name, [base, change]] of Object.entries(HOLDS)) {
    it(`does not fire for ${name}`, async () => {
      using ws = await open(base, change);
      const opened = await review(ws);
      assert.ok(opened.domains.includes('testing'), name);
      assert.deepEqual(opened.diffSkipped, []);
    });
  }

  it('does not fire for a slice with seams', async () => {
    const [base, change] = FIRES['CRLF to LF'] as (typeof FIRES)[string];
    using ws = await open(base, change, slice('Feature'));
    const opened = await review(ws);
    assert.ok(opened.domains.includes('testing'));
  });

  it('is judged on the whole slice diff, not on its last commit', async () => {
    using ws = await open({ 'a.txt': 'one\n' }, root => write(root, 'a.txt', 'two\n'));
    write(ws.root, 'a.txt', 'two  \n');
    sh(ws.root, 'commit', '-qam', 'spaces');
    const opened = await review(ws);
    assert.ok(opened.domains.includes('testing'));
  });

  describe('applies only to a full review of a plain slice', () => {
    const [base, change] = FIRES['trailing spaces removed from two lines'] as (typeof FIRES)[string];
    const lightened = ['a targeted review', 'a Record deferred items slice'];
    const cases: Record<string, (target: Slice, ws: Workspace) => void> = {
      'a targeted review': (target, ws) => {
        target.targeting = { base: sh(ws.root, 'rev-parse', 'main'), domains: ['bug'], from: '01-r1' };
      },
      'a Record deferred items slice': target => {
        target.record = true;
      },
      'a pending fix item': target => {
        target.fixItems.push({ id: 'bug-f1', path: 'fixes/01-f1.md', round: 1, summary: 'a bug' });
      },
      'an unresolved item': target => {
        target.unresolved = ['an accepted finding'];
      },
    };
    for (const [name, arrange] of Object.entries(cases)) {
      it(`does not fire in ${name}`, async () => {
        using ws = await open(base, change);
        await step(ws, run => runChecks(ws, run));
        const opened = await step(ws, run => {
          const target = activeSlice(run) as Slice;
          arrange(target, ws);
          return startReview(ws, run);
        });
        assert.ok(!('standing' in opened));
        assert.deepEqual(opened.diffSkipped, []);
        assert.deepEqual(activeSlice(readRun(ws, 'demo'))?.review?.skipped.filter(entry => /factory diff rule/.test(entry.reason)), []);
        // A targeted review and a Record slice's light review leave testing out on their own; the others run it.
        assert.equal(opened.domains.includes('testing'), !lightened.includes(name), name);
      });
    }

    it('diffSkips returns nothing for a Record slice or a targeted review', async () => {
      using ws = await open(base, change);
      const target = activeSlice(readRun(ws, 'demo')) as Slice;
      const range = `${target.parentBranch}...HEAD`;
      assert.equal((await diffSkips(ws.root, range, target, false)).length, 1);
      assert.deepEqual(await diffSkips(ws.root, range, target, true), []);
      assert.deepEqual(await diffSkips(ws.root, range, { ...target, record: true }, false), []);
    });
  });

  it('keep brings testing back and records no diff-rule entry', async () => {
    const [base, change] = FIRES['trailing spaces removed from two lines'] as (typeof FIRES)[string];
    using ws = await open(base, change);
    const opened = await review(ws, [], ['testing']);
    assert.ok(opened.domains.includes('testing'));
    assert.deepEqual(opened.diffSkipped, []);
    assert.deepEqual(activeSlice(readRun(ws, 'demo'))?.review?.skipped.filter(entry => entry.domain === 'testing'), []);
  });

  it('stores the orchestrator reason when it skips testing too', async () => {
    const [base, change] = FIRES['trailing spaces removed from two lines'] as (typeof FIRES)[string];
    using ws = await open(base, change);
    await review(ws, [{ domain: 'testing', reason: 'my reason' }]);
    assert.deepEqual(activeSlice(readRun(ws, 'demo'))?.review?.skipped.filter(entry => entry.domain === 'testing'), [{ domain: 'testing', reason: 'my reason' }]);
  });

  /** Starts a no-seams slice in a temp repo, commits `content` over a.txt, and returns a caller for the factory tools. */
  async function toolRun(content: string) {
    const repo = tempRepo('factory-diff-', { 'a.txt': 'one  \n', '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: ['true'] }) });
    const tools = load();
    const call = async (name: string, params: unknown) => {
      const caller = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { notify() {} } };
      const result = (await tools.get(name)?.execute('id', params, undefined, undefined, caller)) as { content: { text: string }[] };
      return result.content[0]?.text ?? '';
    };
    await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
    const ws: Workspace = { config: loadConfig(repo.root), root: repo.root };
    await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, [noSeams()])));
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    write(repo.root, 'a.txt', content);
    sh(repo.root, 'commit', '-qam', 'change');
    return { call, repo };
  }

  it('names the skip in the factory_checks and factory_review_start replies', async () => {
    const { call, repo } = await toolRun('one\n');
    using _repo = repo;
    const checks = await call('factory_checks', {});
    assert.match(checks, /\nDiff rules skip: testing \(whitespace-only diff.* \(factory diff rule\)\)\. Pass a domain in factory_review_start keep to review it after all\./);
    assert.match(await call('factory_review_start', { skip: [] }), /\nSkipped by diff rule: testing \(whitespace-only diff.* \(factory diff rule\)\)\./);
  });

  it('shows no diff-rule line in the tool replies when no diff rule applies', async () => {
    const { call, repo } = await toolRun('ona\n');
    using _repo = repo;
    const checks = await call('factory_checks', {});
    assert.match(checks, /All checks passed\./);
    assert.doesNotMatch(checks, /Diff rules skip:/);
    const opened = await call('factory_review_start', { skip: [] });
    assert.match(opened, /Review .* is open\./);
    assert.doesNotMatch(opened, /Skipped by diff rule:/);
  });

  it('reports no diffSkipped when no diff rule applies', async () => {
    using ws = await open({ 'a.txt': 'one\n' }, root => write(root, 'a.txt', 'two\n'));
    const checks = await step(ws, run => runChecks(ws, run));
    assert.ok(checks.passed);
    assert.deepEqual(checks.diffSkipped, []);
  });
});
