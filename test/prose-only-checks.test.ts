import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { runFirstCheck } from '../src/check-rerun.ts';
import type { CommandResult } from '../src/exec.ts';
import { runChecks } from '../src/review.ts';
import { readRun } from '../src/run.ts';
import { nextSlice } from '../src/workflow.ts';
import { commit, newRun, quietHost, sh, slice, step, workspace } from './helpers.ts';

const CHECK = 'sh .git/check.sh one';
const SECOND = 'sh .git/check.sh two';
const ENTRY = 'sh .git/prose.sh';
const FALLBACK_SUFFIX = ' \\(after a failed prose-only run\\)';
const PASSED = (command: string, suffix: string) => new RegExp(`^${command.replaceAll('.', '\\.')}: passed in \\d+ms${suffix}$`);
const BY_ENTRY = ` on a prose-only slice by its proseOnlyChecks command: ${ENTRY.replaceAll('.', '\\.')}`;

type Setup = {
  checks?: string[];
  proseOnly?: Record<string, string>;
  dirs?: string[];
  base?: string[];
  checkExit?: number;
  proseExit?: number;
  proseSleep?: number;
  proseStderr?: string;
  timeoutMs?: number;
};

/** A workspace whose check scripts record every run, with a started slice that has no commit yet. */
async function setup(options: Setup = {}) {
  const { checks = [CHECK], proseOnly = { [CHECK]: ENTRY }, dirs, base = [], checkExit = 0, proseExit = 0, proseSleep = 0, proseStderr, timeoutMs } = options;
  const ws = workspace({ checks, proseOnlyChecks: proseOnly, ...(dirs === undefined ? {} : { proseOnlyDirs: dirs }), ...(timeoutMs === undefined ? {} : { checkTimeoutMs: timeoutMs }) });
  const gitFile = (name: string) => join(ws.root, '.git', name);
  writeFileSync(gitFile('check.sh'), `echo "$*" >> .git/check-runs\nif [ ${checkExit} -ne 0 ]; then echo boom; fi\nexit ${checkExit}\n`);
  const sleep = proseSleep > 0 ? `trap 'exit 0' TERM\nsleep ${proseSleep} &\nwait\n` : '';
  writeFileSync(gitFile('prose.sh'), `echo P >> .git/prose-runs\necho "$*" >> .git/prose-args\n${proseStderr === undefined ? '' : `echo '${proseStderr}' >&2\n`}${sleep}exit ${proseExit}\n`);
  for (const file of base) commitFile(ws, file);
  await newRun(ws, [slice('Feature')]);
  await step(ws, run => nextSlice(ws, run));
  const lines = (name: string) => (existsSync(gitFile(name)) ? readFileSync(gitFile(name), 'utf8').split('\n').filter(Boolean) : []);
  return { ws, checkRuns: () => lines('check-runs'), proseRuns: () => lines('prose-runs').length, proseArgs: () => lines('prose-args') };
}

function commitFile(ws: { root: string }, file: string) {
  mkdirSync(dirname(join(ws.root, file)), { recursive: true });
  commit(ws as Parameters<typeof commit>[0], file);
}

/** Asserts that the run used the whole command only: the entry never ran, and today's single-run summary line. */
async function assertWholeCommandOnly(t: Awaited<ReturnType<typeof setup>>) {
  const result = await step(t.ws, run => runChecks(t.ws, run));
  assert.ok(result.passed);
  assert.equal(t.proseRuns(), 0);
  assert.deepEqual(t.checkRuns(), ['one']);
  assert.match(result.summary.join('\n'), PASSED(CHECK, ''));
  return result;
}

describe('factory_checks prose-only mode: the proseOnlyChecks command decides', () => {
  it('runs the entry once, never the whole command, matches the key after trimming, and reports the pinned summary', async () => {
    const t = await setup({ proseOnly: { [`  ${CHECK}  `]: ENTRY } });
    using ws = t.ws;
    commitFile(ws, 'CODING_STANDARDS.md');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.proseRuns(), 1);
    assert.deepEqual(t.checkRuns(), []);
    assert.equal(result.hint, '');
    assert.equal(result.summary.length, 1);
    assert.match(result.summary[0] ?? '', PASSED(CHECK, BY_ENTRY));
    const event = readRun(ws, 'demo').events.find(e => e.kind === 'checks-pass');
    assert.match(event?.detail ?? '', PASSED(CHECK, BY_ENTRY));
  });

  it('runs an entry that holds a literal {files} unchanged, with no substitution', async () => {
    const t = await setup({ proseOnly: { [CHECK]: `${ENTRY} {files}` } });
    using ws = t.ws;
    commitFile(ws, 'CODING_STANDARDS.md');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.proseRuns(), 1);
    assert.deepEqual(t.proseArgs(), ['{files}']);
    assert.deepEqual(t.checkRuns(), []);
    assert.match(result.summary.join('\n'), PASSED(CHECK, `${BY_ENTRY} \\{files\\}`));
  });

  it('accepts README.md together with AGENTS.md, and a second check without an entry runs its whole command', async () => {
    const t = await setup({ checks: [CHECK, SECOND] });
    using ws = t.ws;
    commitFile(ws, 'README.md');
    commitFile(ws, 'AGENTS.md');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.proseRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['two']);
    assert.match(result.summary[0] ?? '', PASSED(CHECK, BY_ENTRY));
    assert.match(result.summary[1] ?? '', PASSED(SECOND, ''));
    assert.equal(result.hint, '');
  });

  it('does not refuse a passing entry run whose stderr holds a command-not-found line', async () => {
    const t = await setup({ proseStderr: 'sh: foo: command not found' });
    using ws = t.ws;
    commitFile(ws, 'CODING_STANDARDS.md');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.proseRuns(), 1);
    assert.deepEqual(t.checkRuns(), []);
    assert.match(result.summary.join('\n'), PASSED(CHECK, BY_ENTRY));
  });

  it('prints an entry command with consecutive spaces and over 300 characters exactly as configured', async () => {
    const entry = `${ENTRY} 'a  b ${'x'.repeat(320)}'`;
    assert.ok(entry.length > 300);
    const t = await setup({ proseOnly: { [CHECK]: entry } });
    using ws = t.ws;
    commitFile(ws, 'CODING_STANDARDS.md');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.proseRuns(), 1);
    assert.deepEqual(t.checkRuns(), []);
    assert.equal(result.summary.length, 1);
    const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(result.summary[0] ?? '', new RegExp(`^${literal(CHECK)}: passed in \\d+ms on a prose-only slice by its proseOnlyChecks command: ${literal(entry)}$`));
  });

  it('redacts a credential in the printed entry command', async () => {
    const t = await setup({ proseOnly: { [CHECK]: `${ENTRY} 'API_TOKEN=abcdef123456'` } });
    using ws = t.ws;
    commitFile(ws, 'CODING_STANDARDS.md');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.proseRuns(), 1);
    assert.equal(result.summary.length, 1);
    // redact's assignment pattern consumes the closing quote along with the secret.
    assert.match(result.summary[0] ?? '', new RegExp(`^${CHECK.replaceAll('.', '\\.')}: passed in \\d+ms on a prose-only slice by its proseOnlyChecks command: ${ENTRY.replaceAll('.', '\\.')} 'API_TOKEN=<REDACTED>$`));
    assert.ok(!(result.summary[0] ?? '').includes('abcdef123456'));
    const event = readRun(ws, 'demo').events.find(e => e.kind === 'checks-pass');
    assert.ok(!(event?.detail ?? '').includes('abcdef123456'));
  });
});

describe('factory_checks prose-only mode: an entry run that does not pass falls back to the whole command', () => {
  it('runs the whole command after a failed entry run, which decides the check', async () => {
    const t = await setup({ proseExit: 1 });
    using ws = t.ws;
    commitFile(ws, 'CODING_STANDARDS.md');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.proseRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.ok(!('fixPath' in result) || result.fixPath === undefined);
    assert.match(result.summary.join('\n'), PASSED(CHECK, FALLBACK_SUFFIX));
  });

  it('fails the check through today\'s flow when the whole command also fails', async () => {
    const t = await setup({ proseExit: 1, checkExit: 1 });
    using ws = t.ws;
    commitFile(ws, 'CODING_STANDARDS.md');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(!result.passed);
    assert.equal(t.proseRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one', 'one']);
    assert.ok(result.fixPath);
    assert.equal(readRun(ws, 'demo').slices[0]?.fixRounds, 1);
    assert.match(result.summary.join('\n'), new RegExp(`^sh \\.git/check\\.sh one: failed \\(exit 1\\) in \\d+ms on rerun \\(first failed \\(exit 1\\) in \\d+ms\\)${FALLBACK_SUFFIX}$`));
  });

  it('runs the whole command after an entry run that times out', async () => {
    using _quiet = quietHost();
    const t = await setup({ proseSleep: 5, timeoutMs: 1_000 });
    using ws = t.ws;
    commitFile(ws, 'CODING_STANDARDS.md');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.proseRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.match(result.summary.join('\n'), PASSED(CHECK, FALLBACK_SUFFIX));
  });
});

describe('factory_checks prose-only mode: a slice that is not prose-only runs the whole command and never the entry', () => {
  it('when the slice changes only docs/guide.md', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup();
    commitFile(t.ws, 'docs/guide.md');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice changes README.md together with src/a.ts', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup();
    commitFile(t.ws, 'README.md');
    commitFile(t.ws, 'src/a.ts');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice changes only README.MD', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup();
    // Through the index, not the working tree: on a case-insensitive file system README.MD would overwrite the committed README.md.
    const blob = sh(t.ws.root, 'hash-object', '-w', '--', 'README.md').trim();
    sh(t.ws.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},README.MD`);
    sh(t.ws.root, 'commit', '-qm', 'add README.MD');
    // A case-sensitive file system (Linux CI) also needs README.MD in the working tree, or the checkout is not clean.
    sh(t.ws.root, 'checkout', '--', 'README.MD');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice changes only skills/software-factory/SKILL.md', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup();
    commitFile(t.ws, 'skills/software-factory/SKILL.md');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice changes only notes.markdown', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup();
    commitFile(t.ws, 'notes.markdown');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice changes only test_notes.md', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup();
    commitFile(t.ws, 'test_notes.md');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice changes only a.test.md', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup();
    commitFile(t.ws, 'a.test.md');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  for (const name of ['test_notes.md', 'a.test.md']) {
    it(`when the slice changes README.md together with ${name}`, async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
      const t = await setup();
      commitFile(t.ws, 'README.md');
      commitFile(t.ws, name);
      using _ws = t.ws;
      await assertWholeCommandOnly(t);
    });
  }

  it('when the slice changes a root .md file whose name starts with a dash', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup();
    writeFileSync(join(t.ws.root, '-x.md'), 'x\n');
    sh(t.ws.root, 'add', '--', '-x.md');
    sh(t.ws.root, 'commit', '-qm', 'dash md');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice deletes a committed root OLD.md', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup({ base: ['OLD.md'] });
    sh(t.ws.root, 'rm', '-q', 'OLD.md');
    sh(t.ws.root, 'commit', '-qm', 'remove OLD.md');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice renames a root .md file, which lists its deleted old path', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup({ base: ['OLD.md'] });
    sh(t.ws.root, 'mv', 'OLD.md', 'NEW.md');
    sh(t.ws.root, 'commit', '-qm', 'rename OLD.md');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when the slice has an empty diff (an empty commit)', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup();
    sh(t.ws.root, 'commit', '--allow-empty', '-qm', 'empty');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('when proseOnlyChecks is unset', async () => {
    const t = await setup({ proseOnly: {} });
    commitFile(t.ws, 'CODING_STANDARDS.md');
    using _ws = t.ws;
    assert.equal((await assertWholeCommandOnly(t)).hint, '');
  });
});

describe('factory_checks prose-only mode: proseOnlyDirs counts Markdown under a listed directory as prose', () => {
  const DOCS = ['docs'];

  for (const files of [['docs/guide.md'], ['docs/a/b/deep.md'], ['docs/guide.md', 'CODING_STANDARDS.md']]) {
    it(`runs the entry only when the slice changes ${files.join(' with ')}`, async () => {
      const t = await setup({ dirs: DOCS });
      using ws = t.ws;
      for (const file of files) commitFile(ws, file);
      const result = await step(ws, run => runChecks(ws, run));
      assert.ok(result.passed);
      assert.equal(t.proseRuns(), 1);
      assert.deepEqual(t.checkRuns(), []);
      assert.equal(result.summary.length, 1);
      assert.match(result.summary[0] ?? '', PASSED(CHECK, BY_ENTRY));
    });
  }

  for (const file of ['docs/guide.txt', 'docsx/guide.md', 'skills/software-factory/SKILL.md', 'docs/test_notes.md', 'docs/a.test.md']) {
    it(`runs the whole command only when the slice changes only ${file}`, async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
      const t = await setup({ dirs: DOCS });
      commitFile(t.ws, file);
      using _ws = t.ws;
      await assertWholeCommandOnly(t);
    });
  }

  for (const path of ['docs/guide.MD', 'Docs/guide.md']) {
    it(`runs the whole command only when the slice changes only ${path}`, async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
      const t = await setup({ dirs: DOCS });
      // Through the index, not the working tree: on a case-insensitive file system the path would collide with a committed one.
      const blob = sh(t.ws.root, 'hash-object', '-w', '--', 'README.md').trim();
      sh(t.ws.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},${path}`);
      sh(t.ws.root, 'commit', '-qm', `add ${path}`);
      sh(t.ws.root, 'checkout', '--', path);
      using _ws = t.ws;
      await assertWholeCommandOnly(t);
    });
  }

  it('runs the whole command only when the slice changes a directory that differs from the listed one only by Unicode normalization', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup({ dirs: ['caf\u00e9'] });
    const path = 'cafe\u0301/guide.md';
    // Through the index, with git's macOS precomposition off: otherwise git itself would rewrite the NFD spelling to NFC.
    sh(t.ws.root, 'config', 'core.precomposeunicode', 'false');
    const blob = sh(t.ws.root, 'hash-object', '-w', '--', 'README.md').trim();
    sh(t.ws.root, 'update-index', '--add', '--cacheinfo', `100644,${blob},${path}`);
    sh(t.ws.root, 'commit', '-qm', `add ${path}`);
    sh(t.ws.root, 'checkout', '--', path);
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('runs the whole command only when the slice deletes a committed docs/old.md', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup({ dirs: DOCS, base: ['docs/old.md'] });
    sh(t.ws.root, 'rm', '-q', 'docs/old.md');
    sh(t.ws.root, 'commit', '-qm', 'remove docs/old.md');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('runs the whole command only when docs/guide.md changes together with src/a.ts', async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
    const t = await setup({ dirs: DOCS });
    commitFile(t.ws, 'docs/guide.md');
    commitFile(t.ws, 'src/a.ts');
    using _ws = t.ws;
    await assertWholeCommandOnly(t);
  });

  it('runs the entry for a file under a nested listed directory and the whole command for a sibling outside it', async () => {
    const inside = await setup({ dirs: ['docs/guides'] });
    commitFile(inside.ws, 'docs/guides/a.md');
    using _inside = inside.ws;
    const result = await step(inside.ws, run => runChecks(inside.ws, run));
    assert.ok(result.passed);
    assert.equal(inside.proseRuns(), 1);
    assert.deepEqual(inside.checkRuns(), []);
    const outside = await setup({ dirs: ['docs/guides'] });
    commitFile(outside.ws, 'docs/other.md');
    using _outside = outside.ws;
    await assertWholeCommandOnly(outside);
  });

  it('runs the whole command after a failed entry run, which decides the check, and marks the summary line', async () => {
    const t = await setup({ dirs: DOCS, proseExit: 1 });
    using ws = t.ws;
    commitFile(ws, 'docs/guide.md');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.proseRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.match(result.summary.join('\n'), PASSED(CHECK, FALLBACK_SUFFIX));
  });
});

describe('runFirstCheck prose-only mode: a start that throws', () => {
  const passed = { clockJumpMs: 0, cpuBusyPercent: 0, cpus: 1, durationMs: 1, exitCode: 0, loadEnd: 0, lastStream: undefined, loadStart: 0, stderr: '', stdout: '', timedOut: false } satisfies CommandResult;

  it('discards an entry start that throws, and the whole command decides', async () => {
    using ws = workspace({ proseOnlyChecks: { [CHECK]: ENTRY } });
    const commands: string[] = [];
    const shell = async (command: string) => {
      commands.push(command);
      if (commands.length === 1) throw new Error('E2BIG');
      return passed;
    };
    const entry = await runFirstCheck(ws, CHECK, undefined, {}, undefined, shell, true);
    assert.deepEqual(commands, [ENTRY, CHECK]);
    assert.deepEqual(entry, { command: CHECK, result: passed, proseOnly: { command: ENTRY, passed: false } });
  });
});
