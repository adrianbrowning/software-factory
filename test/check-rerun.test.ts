import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import './git-env-guard.ts';
import { describeCheck } from '../src/check-rerun.ts';
import type { CommandResult } from '../src/exec.ts';

const run = (exitCode: number, stdout = ''): CommandResult => ({
  clockJumpMs: 0, cpuBusyPercent: 0, cpus: 1, durationMs: 1, exitCode, lastStream: undefined, loadEnd: 0, loadStart: 0, stderr: '', stdout, timedOut: false,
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
