import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { runChecks } from '../src/review.ts';
import { readRun, type Workspace } from '../src/run.ts';
import { nextSlice } from '../src/workflow.ts';
import { commit, newRun, quietHost, sh, slice, step, workspace } from './helpers.ts';

/** Commits `file`, creating its directory first. */
function commitFile(ws: Workspace, file: string) {
  mkdirSync(dirname(join(ws.root, file)), { recursive: true });
  commit(ws, file);
}

const CHECK = 'sh .git/check.sh one';
const SECOND = 'sh .git/check.sh two';
const TEMPLATE = 'sh .git/targeted.sh {files}';
const FALLBACK_SUFFIX = ' \\(after a failed test-only run of the changed test files\\)';

type Setup = {
  checks?: string[];
  /** The testOnlyFiles config. */
  testOnly?: Record<string, string>;
  /** Files committed on main before the slice starts. */
  base?: string[];
  /** Exit code of the whole check command. */
  checkExit?: number;
  /** Exit code of the test-only command. */
  targetedExit?: number;
  /** Seconds the test-only command sleeps before it exits. */
  targetedSleep?: number;
  timeoutMs?: number;
};

/** A workspace whose check scripts record every run, with a started slice that has no commit yet. */
async function setup(options: Setup = {}) {
  const { checks = [CHECK], testOnly = { [CHECK]: TEMPLATE }, base = [], checkExit = 0, targetedExit = 0, targetedSleep = 0, timeoutMs } = options;
  const ws = workspace({ checks, testOnlyFiles: testOnly, ...(timeoutMs === undefined ? {} : { checkTimeoutMs: timeoutMs }) });
  const gitFile = (name: string) => join(ws.root, '.git', name);
  writeFileSync(gitFile('check.sh'), `echo "$*" >> .git/check-runs\nif [ ${checkExit} -ne 0 ]; then echo boom; fi\nexit ${checkExit}\n`);
  writeFileSync(gitFile('targeted.sh'), `printf '%s\\n' "$@" > .git/targeted-args\necho T >> .git/targeted-runs\nsleep ${targetedSleep}\nexit ${targetedExit}\n`);
  for (const file of base) commitFile(ws, file);
  await newRun(ws, [slice('Feature')]);
  await step(ws, run => nextSlice(ws, run));
  const lines = (name: string) => (existsSync(gitFile(name)) ? readFileSync(gitFile(name), 'utf8').split('\n').filter(Boolean) : []);
  return { ws, checkRuns: () => lines('check-runs'), targetedRuns: () => lines('targeted-runs').length, targetedArgs: () => lines('targeted-args') };
}

/** Asserts that the run used the whole command only: no test-only run, and today's single-run summary line. */
async function assertWholeCommandOnly(t: Awaited<ReturnType<typeof setup>>) {
  const result = await step(t.ws, run => runChecks(t.ws, run));
  assert.ok(result.passed);
  assert.equal(t.targetedRuns(), 0);
  assert.deepEqual(t.checkRuns(), ['one']);
  assert.match(result.summary.join('\n'), new RegExp(`^${CHECK}: passed in \\d+ms$`));
}

describe('factory_checks test-only mode: the test-only run decides', () => {
  it('runs the template once with the changed test files in git order, skips the whole command, and reports the pinned summary', async () => {
    const t = await setup();
    using ws = t.ws;
    commitFile(ws, 'test/b.test.ts');
    commitFile(ws, 'test/a.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.targetedRuns(), 1);
    assert.deepEqual(t.targetedArgs(), ['test/a.test.ts', 'test/b.test.ts']);
    assert.deepEqual(t.checkRuns(), []);
    assert.equal(readRun(ws, 'demo').slices[0]?.fixRounds, 0);
    assert.match(result.summary.join('\n'), /^sh \.git\/check\.sh one: passed in \d+ms on the changed test files only \(test-only slice\): test\/a\.test\.ts, test\/b\.test\.ts$/);
  });

  it('lists at most 10 changed test files in the summary, then " and <M> more"', async () => {
    const t = await setup();
    using ws = t.ws;
    const files = Array.from({ length: 12 }, (_, i) => `test/f${String(i).padStart(2, '0')}.test.ts`);
    for (const file of files) commitFile(ws, file);
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.deepEqual(t.targetedArgs(), files);
    assert.match(result.summary.join('\n'), new RegExp(`^sh \\.git/check\\.sh one: passed in \\d+ms on the changed test files only \\(test-only slice\\): ${files.slice(0, 10).join(', ').replaceAll('.', '\\.')} and 2 more$`));
  });

  it('applies the template per check: a check with no template runs its whole command', async () => {
    const t = await setup({ checks: [CHECK, SECOND], testOnly: { [SECOND]: TEMPLATE } });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.equal(t.targetedRuns(), 1);
    assert.match(result.summary[0] ?? '', /^sh \.git\/check\.sh one: passed in \d+ms$/);
    assert.match(result.summary[1] ?? '', /^sh \.git\/check\.sh two: passed in \d+ms on the changed test files only \(test-only slice\): test\/a\.test\.ts$/);
  });

  it('matches the template key to the check command after trimming both', async () => {
    const t = await setup({ checks: [CHECK], testOnly: { [`  ${CHECK}  `]: TEMPLATE } });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.targetedRuns(), 1);
    assert.deepEqual(t.checkRuns(), []);
  });
});

describe('factory_checks test-only mode: the whole command runs and never the template', () => {
  it('when the slice also changes a non-test path', async () => {
    const t = await setup();
    commitFile(t.ws, 'test/a.test.ts');
    commitFile(t.ws, 'work.txt');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice changes only a helper under a test directory', async () => {
    const t = await setup();
    commitFile(t.ws, 'test/helpers.ts');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice deletes a test file', async () => {
    const t = await setup({ base: ['test/a.test.ts'] });
    sh(t.ws.root, 'rm', '-q', 'test/a.test.ts');
    sh(t.ws.root, 'commit', '-qm', 'remove test');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice renames a test file', async () => {
    const t = await setup({ base: ['test/a.test.ts'] });
    sh(t.ws.root, 'mv', 'test/a.test.ts', 'test/c.test.ts');
    sh(t.ws.root, 'commit', '-qm', 'rename test');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice changes a test file whose name starts with a dash', async () => {
    const t = await setup();
    writeFileSync(join(t.ws.root, '-a.test.ts'), 'x\n');
    sh(t.ws.root, 'add', '--', '-a.test.ts');
    sh(t.ws.root, 'commit', '-qm', 'dash test');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when testOnlyFiles is unset', async () => {
    const t = await setup({ testOnly: {} });
    commitFile(t.ws, 'test/a.test.ts');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });
});

describe('factory_checks test-only mode: a test-only run that does not pass falls back to the whole command', () => {
  it('runs the whole command after a failed template run, which decides the check', async () => {
    const t = await setup({ targetedExit: 1 });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.targetedRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.ok(!('fixPath' in result) || result.fixPath === undefined);
    assert.match(result.summary.join('\n'), new RegExp(`^sh \\.git/check\\.sh one: passed in \\d+ms${FALLBACK_SUFFIX}$`));
  });

  it('fails the check through today\'s flow when the whole command also fails', async () => {
    const t = await setup({ targetedExit: 1, checkExit: 1 });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(!result.passed);
    assert.equal(t.targetedRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one', 'one']);
    assert.ok(result.fixPath);
    assert.equal(readRun(ws, 'demo').slices[0]?.fixRounds, 1);
    assert.match(result.summary.join('\n'), new RegExp(`^sh \\.git/check\\.sh one: failed \\(exit 1\\) in \\d+ms on rerun \\(first failed \\(exit 1\\) in \\d+ms\\)${FALLBACK_SUFFIX}$`));
  });

  it('runs the whole command after a template run that times out', async () => {
    using _quiet = quietHost();
    const t = await setup({ targetedSleep: 5, timeoutMs: 1_000 });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.targetedRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.match(result.summary.join('\n'), new RegExp(`^sh \\.git/check\\.sh one: passed in \\d+ms${FALLBACK_SUFFIX}$`));
  });
});
