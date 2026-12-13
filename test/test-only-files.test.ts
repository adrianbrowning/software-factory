import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, mock } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { runFirstCheck } from '../src/check-rerun.ts';
import type { CommandResult } from '../src/exec.ts';
import { runChecks } from '../src/review.ts';
import { readRun, type Workspace } from '../src/run.ts';
import { nextSlice } from '../src/workflow.ts';
import { commit, newRun, quietHost, sh, slice, step, tempDir, workspace } from './helpers.ts';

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
  /** A line the whole check command prints to stderr before it exits. */
  checkStderr?: string;
  /** Exit code of the test-only command. */
  targetedExit?: number;
  /** Seconds the test-only command sleeps before it exits. */
  targetedSleep?: number;
  /** A line the test-only command prints to stderr before it exits. */
  targetedStderr?: string;
  /** Replaces the whole body of the test-only script after its two recording lines. */
  targetedScript?: string;
  timeoutMs?: number;
};

/** A workspace whose check scripts record every run, with a started slice that has no commit yet. */
async function setup(options: Setup = {}) {
  const { checks = [CHECK], testOnly = { [CHECK]: TEMPLATE }, base = [], checkExit = 0, checkStderr, targetedExit = 0, targetedSleep = 0, targetedStderr, targetedScript, timeoutMs } = options;
  const ws = workspace({ checks, testOnlyFiles: testOnly, ...(timeoutMs === undefined ? {} : { checkTimeoutMs: timeoutMs }) });
  const gitFile = (name: string) => join(ws.root, '.git', name);
  writeFileSync(gitFile('check.sh'), `echo "$*" >> .git/check-runs\n${checkStderr === undefined ? '' : `echo '${checkStderr}' >&2\n`}if [ ${checkExit} -ne 0 ]; then echo boom; fi\nexit ${checkExit}\n`);
  writeFileSync(gitFile('targeted.sh'), `printf '%s\\n' "$@" > .git/targeted-args\necho T >> .git/targeted-runs\n${targetedStderr === undefined ? '' : `echo '${targetedStderr}' >&2\n`}${targetedScript ?? `sleep ${targetedSleep}\nexit ${targetedExit}`}\n`);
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
  return result;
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
    const event = readRun(ws, 'demo').events.find(e => e.kind === 'checks-pass');
    assert.match(event?.detail ?? '', /^sh \.git\/check\.sh one: passed in \d+ms on the changed test files only \(test-only slice\): test\/a\.test\.ts, test\/b\.test\.ts$/);
  });

  it('does not refuse a passing template run whose stderr holds a command-not-found line', async () => {
    const t = await setup({ targetedStderr: 'sh: 1: x: command not found' });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.targetedRuns(), 1);
    assert.deepEqual(t.checkRuns(), []);
    assert.match(result.summary.join('\n'), /^sh \.git\/check\.sh one: passed in \d+ms on the changed test files only \(test-only slice\): test\/a\.test\.ts$/);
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

  it('redacts credential shapes and collapses whitespace runs in the changed file names of the summary line', async () => {
    const t = await setup();
    using ws = t.ws;
    const secret = `ghp_${'a'.repeat(30)}`;
    commitFile(ws, `test/${secret}.test.ts`);
    commitFile(ws, 'test/x\ny.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.targetedRuns(), 1);
    assert.deepEqual(t.checkRuns(), []);
    const pinned = /^sh \.git\/check\.sh one: passed in \d+ms on the changed test files only \(test-only slice\): test\/<REDACTED>\.test\.ts, test\/x y\.test\.ts$/;
    assert.equal(result.summary.length, 1);
    assert.match(result.summary[0] ?? '', pinned);
    const detail = readRun(ws, 'demo').events.find(e => e.kind === 'checks-pass')?.detail ?? '';
    assert.match(detail, pinned);
    assert.ok(!result.summary.join('\n').includes(secret));
    assert.ok(!detail.includes(secret));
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

describe('factory_checks test-only mode: accepted test file names', () => {
  for (const file of ['test/index.test.ts', 'src/a_test.go', 'src/a-spec.ts', 'pkg/test_x.py', 'x.spec.js']) {
    it(`runs the template for a slice that changes only ${file}`, async () => {
      const t = await setup();
      using ws = t.ws;
      commitFile(ws, file);
      const result = await step(ws, run => runChecks(ws, run));
      assert.ok(result.passed);
      assert.deepEqual(t.targetedArgs(), [file]);
      assert.deepEqual(t.checkRuns(), []);
    });
  }
});

describe('factory_checks test-only mode: the whole command runs and never the template', () => {
  for (const file of ['test/fixtures/a.json', '__tests__/setup.js', 'src/index.ts', 'README.md']) {
    it(`when the slice also changes ${file}`, async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
      const t = await setup();
      commitFile(t.ws, 'test/a.test.ts');
      commitFile(t.ws, file);
      using _ws = t.ws;
      await assertWholeCommandOnly(t);
    });

    it(`when the slice changes only ${file}`, async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
      const t = await setup();
      commitFile(t.ws, file);
      using _ws = t.ws;
      assert.equal((await assertWholeCommandOnly(t)).hint, '');
    });
  }

  it('when the slice also changes a non-test path', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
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
    assert.equal((await assertWholeCommandOnly(t)).hint, '');
  });

  it('when the slice deletes a test file', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup({ base: ['test/a.test.ts'] });
    sh(t.ws.root, 'rm', '-q', 'test/a.test.ts');
    sh(t.ws.root, 'commit', '-qm', 'remove test');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice renames a test file', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup({ base: ['test/a.test.ts'] });
    sh(t.ws.root, 'mv', 'test/a.test.ts', 'test/c.test.ts');
    sh(t.ws.root, 'commit', '-qm', 'rename test');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice changes a test file whose name starts with a dash', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup();
    writeFileSync(join(t.ws.root, '-a.test.ts'), 'x\n');
    sh(t.ws.root, 'add', '--', '-a.test.ts');
    sh(t.ws.root, 'commit', '-qm', 'dash test');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when testOnlyFiles is unset', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup({ testOnly: {} });
    commitFile(t.ws, 'test/a.test.ts');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when testOnlyFiles is unset, with the hint that lists the check on its first run', async () => {
    const t = await setup({ testOnly: {} });
    commitFile(t.ws, 'test/a.test.ts');
    using _ws = t.ws;
    const result = await step(t.ws, run => runChecks(t.ws, run));
    const duration = /^sh \.git\/check\.sh one: passed in (\d+)ms$/.exec(result.summary[0] ?? '')?.[1];
    assert.notEqual(duration, undefined);
    assert.equal(result.hint, `Test-only slice: these checks ran as whole commands with no testOnlyFiles template: ${CHECK} in ${duration}ms. A testOnlyFiles template for a check command in .omp/factory.json runs only the changed test files of a test-only slice (README Configure section).`);
  });

  it('when the slice has a commit that changes no path', async () => {
    const t = await setup();
    using _ws = t.ws;
    sh(t.ws.root, 'commit', '--allow-empty', '-qm', 'empty');
    assert.equal((await assertWholeCommandOnly(t)).hint, '');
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
    const heading = readFileSync(result.fixPath, 'utf8').split('\n').find(line => line.startsWith('## sh .git/check.sh one'));
    assert.match(heading ?? '', new RegExp(`^## sh \\.git/check\\.sh one: failed \\(exit 1\\) in \\d+ms on rerun \\(first failed \\(exit 1\\) in \\d+ms\\)${FALLBACK_SUFFIX}$`));
  });

  it('runs the whole command when the template cannot start (its command exceeds the OS argument limit)', async () => {
    const t = await setup({ testOnly: { [CHECK]: `true # ${'x'.repeat(4_000_000)} {files}` } });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.targetedRuns(), 0);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.match(result.summary.join('\n'), new RegExp(`^sh \\.git/check\\.sh one: passed in \\d+ms${FALLBACK_SUFFIX}$`));
  });

  it('runs the whole command when the template start throws (its command holds a NUL byte)', async () => {
    const t = await setup({ testOnly: { [CHECK]: 'true \u0000 {files}' } });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.targetedRuns(), 0);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.match(result.summary.join('\n'), new RegExp(`^sh \\.git/check\\.sh one: passed in \\d+ms${FALLBACK_SUFFIX}$`));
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

  it('runs the whole command after a template run that exits 0 but timed out', async () => {
    using _quiet = quietHost();
    const t = await setup({ targetedScript: "trap 'exit 0' TERM\nsleep 5 &\nwait", timeoutMs: 1_000 });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.targetedRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.match(result.summary.join('\n'), new RegExp(`^sh \\.git/check\\.sh one: passed in \\d+ms${FALLBACK_SUFFIX}$`));
  });

  it('still refuses a missing command on the whole command after a failed template run, with no fix round', async () => {
    const t = await setup({ targetedExit: 1, checkExit: 127, checkStderr: 'sh: pnpm: command not found' });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    await assert.rejects(step(ws, run => runChecks(ws, run)), /Checks could not find a command/);
    assert.equal(t.targetedRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.equal(readRun(ws, 'demo').slices[0]?.fixRounds, 0);
  });

  it('still refuses an overloaded host on a whole command that times out after a failed template run, with no fix round', async () => {
    let calls = 0;
    const load = mock.method(os, 'loadavg', () => [calls++ < 2 ? 0 : 16, 0, 0]);
    const parallel = mock.method(os, 'availableParallelism', () => 8);
    try {
      const t = await setup({ checks: ['sleep 5'], testOnly: { 'sleep 5': TEMPLATE }, targetedExit: 1, timeoutMs: 1_000 });
      using ws = t.ws;
      commitFile(ws, 'test/a.test.ts');
      await assert.rejects(step(ws, run => runChecks(ws, run)), /^Error: Checks timed out while the host was overloaded:\n- sleep 5: 1-minute load average 16\.00 on 8 CPUs\n/);
      assert.equal(t.targetedRuns(), 1);
      const slice0 = readRun(ws, 'demo').slices[0];
      assert.equal(slice0?.fixRounds, 0);
      assert.equal(slice0?.fixPath, undefined);
    } finally {
      load.mock.restore();
      parallel.mock.restore();
    }
  });

  it('still refuses a whole command that fails while the host clock jumped after a failed template run, with no fix round', async () => {
    using jumps = tempDir('factory-jumps-');
    const check = `if [ "$(ls '${jumps.root}' | wc -l)" -ge 2 ]; then exit 0; fi; touch '${jumps.root}'/$$; exit 1`;
    const realNow = Date.now.bind(Date);
    const now = mock.method(Date, 'now', () => realNow() + readdirSync(jumps.root).length * 60_000);
    try {
      using _quiet = quietHost();
      const t = await setup({ checks: [check], testOnly: { [check]: TEMPLATE }, targetedExit: 1 });
      using ws = t.ws;
      commitFile(ws, 'test/a.test.ts');
      await assert.rejects(step(ws, run => runChecks(ws, run)), /Checks ended failed while the host clock jumped:\n- [^\n]*: clockJumpMs \d+\n/);
      assert.equal(t.targetedRuns(), 1);
      assert.equal(readdirSync(jumps.root).length, 2);
      const slice0 = readRun(ws, 'demo').slices[0];
      assert.equal(slice0?.fixRounds, 0);
      assert.equal(slice0?.fixPath, undefined);
    } finally {
      now.mock.restore();
    }
  });
});

describe('factory_checks test-only mode: a refusal on a test-only slice gives no hint for a check without a template', () => {
  const refusedWithoutHint = (pattern: RegExp) => (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, pattern);
    assert.doesNotMatch(error.message, /Test-only slice:/);
    return true;
  };

  it('for a missing command', async () => {
    const t = await setup({ testOnly: {}, checkExit: 127, checkStderr: 'sh: pnpm: command not found' });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    await assert.rejects(step(ws, run => runChecks(ws, run)), refusedWithoutHint(/^Checks could not find a command/));
  });

  it('for an overloaded host', async () => {
    const load = mock.method(os, 'loadavg', () => [16, 0, 0]);
    const parallel = mock.method(os, 'availableParallelism', () => 8);
    try {
      const t = await setup({ checks: ['sleep 5'], testOnly: {}, timeoutMs: 1_000 });
      using ws = t.ws;
      commitFile(ws, 'test/a.test.ts');
      await assert.rejects(step(ws, run => runChecks(ws, run)), refusedWithoutHint(/^Checks timed out while the host was overloaded:/));
    } finally {
      load.mock.restore();
      parallel.mock.restore();
    }
  });

  it('for a clock jump', async () => {
    using jumps = tempDir('factory-jumps-');
    const check = `if [ "$(ls '${jumps.root}' | wc -l)" -ge 2 ]; then exit 0; fi; touch '${jumps.root}'/$$; exit 1`;
    const realNow = Date.now.bind(Date);
    const now = mock.method(Date, 'now', () => realNow() + readdirSync(jumps.root).length * 60_000);
    try {
      using _quiet = quietHost();
      const t = await setup({ checks: [check], testOnly: {} });
      using ws = t.ws;
      commitFile(ws, 'test/a.test.ts');
      await assert.rejects(step(ws, run => runChecks(ws, run)), refusedWithoutHint(/^Checks ended failed while the host clock jumped:/));
    } finally {
      now.mock.restore();
    }
  });
});

describe('factory_checks test-only mode: a start that throws and an aborted signal', () => {
  const passed = { clockJumpMs: 0, cpuBusyPercent: 0, cpus: 1, durationMs: 1, exitCode: 0, loadEnd: 0, lastStream: undefined, loadStart: 0, stderr: '', stdout: '', timedOut: false } satisfies CommandResult;

  it('discards a template start that throws, and the whole command decides', async () => {
    using ws = workspace({ testOnlyFiles: { [CHECK]: TEMPLATE } });
    const commands: string[] = [];
    const shell = async (command: string) => {
      commands.push(command);
      if (commands.length === 1) throw new Error('E2BIG');
      return passed;
    };
    const entry = await runFirstCheck(ws, CHECK, ['test/a.test.ts'], {}, undefined, shell);
    assert.equal(commands.length, 2);
    assert.match(commands[0] ?? '', /^set -- 'test\/a\.test\.ts'; sh \.git\/targeted\.sh "\$@"$/);
    assert.equal(commands[1], CHECK);
    assert.deepEqual(entry, { command: CHECK, result: passed, testOnly: { files: ['test/a.test.ts'], passed: false } });
  });

  it('rejects with the error of a template start that throws while the signal is aborted, and runs no whole command', async () => {
    using ws = workspace({ testOnlyFiles: { [CHECK]: TEMPLATE } });
    const controller = new AbortController();
    const commands: string[] = [];
    const shell = async (command: string) => {
      commands.push(command);
      controller.abort();
      throw new Error('boom');
    };
    await assert.rejects(runFirstCheck(ws, CHECK, ['test/a.test.ts'], {}, controller.signal, shell), /boom/);
    assert.equal(commands.length, 1);
  });

  it('rejects when the signal aborts during the template run, and the whole command never runs', async () => {
    const t = await setup({ targetedSleep: 30 });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts');
    const controller = new AbortController();
    const running = step(ws, run => runChecks(ws, run, controller.signal));
    // Handshake: the template script has started once it recorded its run.
    while (t.targetedRuns() === 0) await sleep(20);
    controller.abort();
    await assert.rejects(running, { name: 'AbortError' });
    assert.deepEqual(t.checkRuns(), []);
  });
});
