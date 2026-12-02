import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { diffRule } from '../src/domain-skips.ts';
import { loadConfig } from '../src/config.ts';
import { activeSlice, readRun, REVIEW_DOMAINS, withRun, type Slice, type Workspace } from '../src/run.ts';
import { runChecks, startReview } from '../src/review.ts';
import { approvePlan, nextSlice, planSlices } from '../src/workflow.ts';
import { ctx, load } from './extension.ts';
import { commit, newRun, sh, slice, step, tempRepo, workspace } from './helpers.ts';

const REASON = /^comment-only diff.* \(factory diff rule\)$/;
const COMMENTS_SCOPE = ['comments', 'scope'];
const write = (root: string, file: string, content: string) => writeFileSync(join(root, file), content);

/** Opens `input` on a branch whose base holds `base`, then commits what `change` writes on the slice branch. */
async function open(base: Record<string, string>, change: (root: string) => void, input: ReturnType<typeof slice> = slice('Feature')): Promise<Workspace & Disposable> {
  const ws = workspace({ checks: ['true'] });
  for (const [file, content] of Object.entries(base)) {
    mkdirSync(dirname(join(ws.root, file)), { recursive: true });
    commit(ws, file, content);
  }
  await newRun(ws, [input]);
  await step(ws, run => nextSlice(ws, run));
  change(ws.root);
  sh(ws.root, 'add', '-A');
  sh(ws.root, 'commit', '-qm', 'slice work');
  return ws;
}

async function review(ws: Workspace, skip: unknown = [], keep: unknown = []) {
  await step(ws, run => runChecks(ws, run));
  return step(ws, run => startReview(ws, run, skip, keep));
}

const FIRES: Record<string, [Record<string, string>, (root: string) => void]> = {
  'a deleted comment line in a test file (the #913 case)': [{ 'a.test.ts': 'const a = 1;\n// old note\nconst b = 2;\n' }, root => write(root, 'a.test.ts', 'const a = 1;\nconst b = 2;\n')],
  'changed JSDoc text in a src file': [{ 'src/a.ts': '/** Returns one. */\nexport const one = () => 1;\n' }, root => write(root, 'src/a.ts', '/** Returns the number one. */\nexport const one = () => 1;\n')],
  'a re-indented code line in a .mts file': [{ 'a.mts': 'export const a = [\n  1,\n];\n' }, root => write(root, 'a.mts', 'export const a = [\n      1,\n];\n')],
  'a changed comment in a .d.ts declaration file': [{ 'a.d.ts': '// old\nexport declare const a: number;\n' }, root => write(root, 'a.d.ts', '// new\nexport declare const a: number;\n')],
  'a changed explanation line in a .cts file': [{ 'a.cts': 'let n = 0;\n// explains the retry\nn++;\n' }, root => write(root, 'a.cts', 'let n = 0;\n// explains the backoff\nn++;\n')],
};

const HOLDS: Record<string, [Record<string, string>, (root: string) => void]> = {
  'a changed string literal': [{ 'a.ts': "export const a = 'a';\n" }, root => write(root, 'a.ts', "export const a = 'b';\n")],
  'a change in template text after a substitution': [{ 'a.ts': 'const x = 1;\nexport const a = `${x} // c`;\n' }, root => write(root, 'a.ts', 'const x = 1;\nexport const a = `${x} // d`;\n')],
  'a code line turned into a comment': [{ 'a.ts': 'foo();\nbar();\n' }, root => write(root, 'a.ts', '// foo();\nbar();\n')],
  'an added @ts-expect-error line': [{ 'a.ts': 'const a = 1;\n' }, root => write(root, 'a.ts', '  // @ts-expect-error wrong type\nconst a = 1;\n')],
  'a removed @ts-expect-error line': [{ 'a.ts': '  // @ts-expect-error wrong type\nconst a = 1;\n' }, root => write(root, 'a.ts', 'const a = 1;\n')],
  'an added eslint-disable comment': [{ 'a.ts': 'const a = 1;\n' }, root => write(root, 'a.ts', '/* eslint-disable no-console */\nconst a = 1;\n')],
  'a changed triple-slash reference': [{ 'a.ts': '/// <reference types="node" />\nconst a = 1;\n' }, root => write(root, 'a.ts', '/// <reference types="vite" />\nconst a = 1;\n')],
  'a shebang line': [{ 'a.ts': 'const a = 1;\n' }, root => write(root, 'a.ts', '#!/usr/bin/env node\nconst a = 1;\n')],
  'an added c8 ignore comment': [{ 'a.ts': 'const a = 1;\n' }, root => write(root, 'a.ts', '/* c8 ignore next */\nconst a = 1;\n')],
  'an added @ts-expect-error line in a file marked -diff by .gitattributes': [{ '.gitattributes': '*.ts -diff\n', 'a.ts': 'const a = 1;\n' }, root => write(root, 'a.ts', '  // @ts-expect-error wrong type\nconst a = 1;\n')],
  'a .tsx file': [{ 'a.tsx': 'const a = 1; // x\n' }, root => write(root, 'a.tsx', 'const a = 1; // y\n')],
  'a .js file': [{ 'a.js': 'const a = 1; // x\n' }, root => write(root, 'a.js', 'const a = 1; // y\n')],
  'a README next to a comment-only .ts change': [
    { 'README.md': 'one\n', 'a.ts': '// x\nconst a = 1;\n' },
    root => {
      write(root, 'README.md', 'two\n');
      write(root, 'a.ts', '// y\nconst a = 1;\n');
    },
  ],
  'an added .ts file holding only a comment': [{ 'b.ts': 'const b = 1;\n' }, root => write(root, 'new.ts', '// only a comment\n')],
  'a syntax error on the old side': [{ 'a.ts': 'const a = ;\n// x\n' }, root => write(root, 'a.ts', 'const a = ;\n// y\n')],
  'a syntax error on the new side': [{ 'a.ts': 'const a = 1;\n// x\n' }, root => write(root, 'a.ts', 'const a = 1 1;\n// y\n')],
};

describe('comment-only diff rule', { concurrency: 4 }, () => {
  it('reviews exactly comments and scope on a slice with seams and stores the rule reasons', async () => {
    const [base, change] = FIRES['a deleted comment line in a test file (the #913 case)'] as (typeof FIRES)[string];
    using ws = await open(base, change);
    const opened = await review(ws);
    assert.deepEqual([...opened.domains].sort(), COMMENTS_SCOPE);
    const stored = activeSlice(readRun(ws, 'demo'))?.review?.skipped ?? [];
    assert.deepEqual(stored.map(entry => entry.domain).sort(), REVIEW_DOMAINS.filter(domain => !COMMENTS_SCOPE.includes(domain)).sort());
    for (const entry of stored) assert.match(entry.reason, REASON);
    assert.deepEqual(opened.diffSkipped.map(entry => entry.domain).sort(), stored.map(entry => entry.domain).sort());
  });

  for (const [name, [base, change]] of Object.entries(FIRES)) {
    it(`fires for ${name}`, async () => {
      using ws = await open(base, change);
      assert.deepEqual([...(await review(ws)).domains].sort(), COMMENTS_SCOPE);
    });
  }

  for (const [name, [base, change]] of Object.entries(HOLDS)) {
    it(`does not fire for ${name}`, async () => {
      using ws = await open(base, change);
      const opened = await review(ws);
      assert.deepEqual(opened.diffSkipped.filter(entry => REASON.test(entry.reason)), []);
      assert.ok(opened.domains.includes('bug'), name);
    });
  }

  it('refuses an orchestrator skip of comments or scope', async () => {
    const [base, change] = FIRES['changed JSDoc text in a src file'] as (typeof FIRES)[string];
    using ws = await open(base, change);
    await step(ws, run => runChecks(ws, run));
    await assert.rejects(step(ws, run => startReview(ws, run, [{ domain: 'comments', reason: 'r' }], [])), /^Error: These domains always review this slice: comments\.$/);
    await assert.rejects(step(ws, run => startReview(ws, run, [{ domain: 'scope', reason: 'r' }], [])), /^Error: These domains always review this slice: scope\.$/);
  });

  it('lets keep bring bug back and records no diff-rule entry for it', async () => {
    const [base, change] = FIRES['changed JSDoc text in a src file'] as (typeof FIRES)[string];
    using ws = await open(base, change);
    const opened = await review(ws, [], ['bug']);
    assert.ok(opened.domains.includes('bug'));
    assert.deepEqual(activeSlice(readRun(ws, 'demo'))?.review?.skipped.filter(entry => entry.domain === 'bug'), []);
  });

  it('goes before the tiny test-only and whitespace-only rules', async () => {
    const [base, change] = FIRES['a deleted comment line in a test file (the #913 case)'] as (typeof FIRES)[string];
    using tiny = await open(base, change);
    assert.deepEqual([...(await review(tiny)).domains].sort(), COMMENTS_SCOPE);
    using blank = await open({ 'a.ts': 'const a = 1;\n// note\n' }, root => write(root, 'a.ts', 'const  a = 1;\n// note\n'), slice('Docs', [], { noTestReason: 'docs only', seams: [] }));
    assert.deepEqual([...(await review(blank)).domains].sort(), COMMENTS_SCOPE);
  });

  describe('applies only to a full review of a plain slice', () => {
    const [base, change] = FIRES['changed JSDoc text in a src file'] as (typeof FIRES)[string];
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
          arrange(activeSlice(run) as Slice, ws);
          return startReview(ws, run);
        });
        assert.ok(opened.domains.includes('bug'));
        assert.deepEqual(activeSlice(readRun(ws, 'demo'))?.review?.skipped.filter(entry => REASON.test(entry.reason)), []);
      });
    }
  });

  it('diffRule judges the whole slice diff, not the last commit', async () => {
    using ws = await open({ 'a.ts': '// x\nconst a = 1;\n' }, root => write(root, 'a.ts', '// x\nconst a = 2;\n'));
    write(ws.root, 'a.ts', '// y\nconst a = 2;\n');
    sh(ws.root, 'commit', '-qam', 'comment');
    const target = activeSlice(readRun(ws, 'demo')) as Slice;
    assert.deepEqual((await diffRule(ws.root, `${target.parentBranch}...HEAD`, target, false)).reviewed, []);
  });

  it('names the rule in the factory_checks and factory_review_start replies', async () => {
    const repo = tempRepo('factory-comment-', { 'a.ts': '// x\nconst a = 1;\n', '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: ['true'] }) });
    using _repo = repo;
    const tools = load();
    const call = async (name: string, params: unknown) => {
      const caller = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { notify() {} } };
      return ((await tools.get(name)?.execute('id', params, undefined, undefined, caller)) as { content: { text: string }[] }).content[0]?.text ?? '';
    };
    await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
    const ws: Workspace = { config: loadConfig(repo.root), root: repo.root };
    await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, [slice('Feature')])));
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    write(repo.root, 'a.ts', '// y\nconst a = 1;\n');
    sh(repo.root, 'commit', '-qam', 'change');
    assert.match(await call('factory_checks', {}), /\nDiff rules skip: .*bug \(comment-only diff.* \(factory diff rule\)\).*\. Pass a domain in factory_review_start keep/);
    assert.match(await call('factory_review_start', { skip: [] }), /\nSkipped by diff rule: .*bug \(comment-only diff.* \(factory diff rule\)\)/);
  });
});
