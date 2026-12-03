import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './git-env-guard.ts';
import { describeCheck, testOnlyHint } from '../src/check-rerun.ts';
import type { CommandResult } from '../src/exec.ts';

const run = (exitCode: number, stdout = '', durationMs = 1, timedOut = false): CommandResult => ({
  clockJumpMs: 0, cpuBusyPercent: 0, cpus: 1, durationMs, exitCode, lastStream: undefined, loadEnd: 0, loadStart: 0, stderr: '', stdout, timedOut,
});

describe('describeCheck', () => {
  it('parses a whitespace-heavy test at line in linear time and still names the other entries', () => {
    const spaces = ' '.repeat(500_000);
    const first = run(1, `✖ failing tests:\n\ntest at ${spaces}x\n✖ huge (1ms)\n\ntest at test/a.test.ts:1:1\n✖ alpha works (2ms)\n`);
    const check = { command: 'pnpm test', first, result: run(0) };
    const started = performance.now();
    const line = describeCheck(check);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, 'a quadratic parse takes minutes');
    assert.match(line, /test\/a\.test\.ts:1:1 alpha works/);
  });
});

describe('testOnlyHint', () => {
  const line = (entries: string) => `Test-only slice: these checks ran as whole commands with no testOnlyFiles template: ${entries}. A testOnlyFiles template for a check command in .omp/factory.json runs only the changed test files of a test-only slice (README Configure section).`;

  it('binds each command to the duration of its first run: first for a rerun check, result otherwise, also for a timed-out run', () => {
    const results = [
      { command: 'a', first: run(1, '', 4100), result: run(0, '', 9) },
      { command: 'b', result: run(0, '', 133000) },
      { command: 'c', result: run(1, '', 600000, true) },
    ];
    assert.equal(testOnlyHint(results, ['test/a.test.ts'], {}), line('a in 4100ms; b in 133000ms; c in 600000ms'));
  });

  it('skips a check whose template key equals its command after trimming, and returns an empty line when every check has one', () => {
    const results = [{ command: 'a', result: run(0, '', 5) }, { command: 'b', result: run(0, '', 6) }];
    assert.equal(testOnlyHint(results, ['test/a.test.ts'], { ' a ': 'x {files}' }), line('b in 6ms'));
    assert.equal(testOnlyHint(results, ['test/a.test.ts'], { a: 'x {files}', b: 'y {files}' }), '');
  });

  const pathLine = (entries: string) => `Test-only slice: these checks ran as whole commands: ${entries}. The slice does not meet the testOnlyFiles rule (every changed path has a test file name, none is deleted, none starts with -), so testOnlyFiles templates do not run on it (README Configure section).`;

  it('lists every check, template or not, with the path wording when only the test paths rule holds, with each first-run duration', () => {
    const results = [
      { command: 'a', first: run(1, '', 4100), result: run(0, '', 9) },
      { command: 'b', result: run(0, '', 133000) },
      { command: 'c', result: run(1, '', 600000, true) },
    ];
    assert.equal(testOnlyHint(results, undefined, { a: 'x {files}', b: 'y {files}' }, true), pathLine('a in 4100ms; b in 133000ms; c in 600000ms'));
    assert.equal(testOnlyHint([{ command: 'a', result: run(0, '', 5) }], undefined, { a: 'x {files}' }, true), pathLine('a in 5ms'));
  });

  it('keeps the template wording for a slice that holds the test file name rule, also when the test paths rule holds', () => {
    const results = [{ command: 'a', result: run(0, '', 5) }, { command: 'b', result: run(0, '', 6) }];
    assert.equal(testOnlyHint(results, ['test/a.test.ts'], { a: 'x {files}' }, true), line('b in 6ms'));
    assert.equal(testOnlyHint(results, ['test/a.test.ts'], { a: 'x {files}', b: 'y {files}' }, true), '');
  });

  it('returns an empty line when neither rule holds', () => {
    assert.equal(testOnlyHint([{ command: 'a', result: run(0, '', 5) }], undefined, {}, false), '');
  });

  it('returns an empty line when the changed test files are undefined', () => {
    assert.equal(testOnlyHint([{ command: 'a', result: run(0, '', 5) }], undefined, {}), '');
  });
});
