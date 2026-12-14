import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { runFirstCheck } from '../src/check-rerun.ts';
import type { CommandResult } from '../src/exec.ts';
import { runChecks } from '../src/review.ts';
import { activeSlice, readRun, type Slice, type Workspace } from '../src/run.ts';
import { nextSlice } from '../src/workflow.ts';
import { newRun, quietHost, sh, slice, step, workspace } from './helpers.ts';

const CHECK = 'sh .git/check.sh one';
const SECOND = 'sh .git/check.sh two';
const ENTRY = 'sh .git/comment.sh';
const TEMPLATE = 'sh .git/targeted.sh {files}';
const FALLBACK_SUFFIX = ' \\(after a failed comment-only run\\)';
const PASSED = (command: string, suffix: string) => new RegExp(`^${command.replaceAll('.', '\\.')}: passed in \\d+ms${suffix}$`);
const BY_ENTRY = ` on a comment-only slice by its commentOnlyChecks command: ${ENTRY.replaceAll('.', '\\.')}`;

const A_OLD = '/**\n * Returns one.\n */\nexport const one = () => 1;\n';
const A_NEW = '/**\n * Returns the number one.\n */\nexport const one = () => 1;\n';

type Setup = {
  checks?: string[];
  comment?: Record<string, string>;
  testOnly?: Record<string, string>;
  base?: Record<string, string | Buffer>;
  checkExit?: number;
  commentExit?: number;
  commentSleep?: number;
  commentStderr?: string;
  timeoutMs?: number;
};

type Fixture = {
  ws: Workspace & Disposable;
  /** Rewrites the check and entry scripts to exit with the given codes. */
  scripts: (check: number, entry: number) => void;
  checkRuns: () => string[];
  commentRuns: () => number;
  commentArgs: () => string[];
  targetedRuns: () => string[];
};

/** A workspace whose check scripts record every run, with a started slice that has no commit yet. */
async function setup(options: Setup = {}): Promise<Fixture> {
  const { checks = [CHECK], comment = { [CHECK]: ENTRY }, testOnly, base = {}, checkExit = 0, commentExit = 0, commentSleep = 0, commentStderr, timeoutMs } = options;
  const ws = workspace({ checks, commentOnlyChecks: comment, ...(testOnly === undefined ? {} : { testOnlyFiles: testOnly }), ...(timeoutMs === undefined ? {} : { checkTimeoutMs: timeoutMs }) });
  const gitFile = (name: string) => join(ws.root, '.git', name);
  const scripts = (check: number, entry: number) => {
    writeFileSync(gitFile('check.sh'), `echo "$*" >> .git/check-runs\nif [ ${check} -ne 0 ]; then echo boom; fi\nexit ${check}\n`);
    const sleep = commentSleep > 0 ? `trap 'exit 0' TERM\nsleep ${commentSleep} &\nwait\n` : '';
    writeFileSync(gitFile('comment.sh'), `echo C >> .git/comment-runs\necho "$*" >> .git/comment-args\n${commentStderr === undefined ? '' : `echo '${commentStderr}' >&2\n`}${sleep}exit ${entry}\n`);
  };
  scripts(checkExit, commentExit);
  writeFileSync(gitFile('targeted.sh'), 'echo "$*" >> .git/targeted-runs\n');
  for (const [file, content] of Object.entries(base)) commitFile(ws, file, content);
  await newRun(ws, [slice('Feature')]);
  await step(ws, run => nextSlice(ws, run));
  const lines = (name: string) => (existsSync(gitFile(name)) ? readFileSync(gitFile(name), 'utf8').split('\n').filter(Boolean) : []);
  return { ws, scripts, checkRuns: () => lines('check-runs'), commentRuns: () => lines('comment-runs').length, commentArgs: () => lines('comment-args'), targetedRuns: () => lines('targeted-runs') };
}

function commitFile(ws: { root: string }, file: string, content: string | Buffer = 'x\n') {
  mkdirSync(dirname(join(ws.root, file)), { recursive: true });
  writeFileSync(join(ws.root, file), content);
  sh(ws.root, 'add', '--', file);
  sh(ws.root, 'commit', '-qm', `change ${file}`);
}

/** Asserts that the run used the whole command only: the entry never ran, and today's single-run summary line. */
async function assertWholeCommandOnly(t: Fixture) {
  const result = await step(t.ws, run => runChecks(t.ws, run));
  assert.ok(result.passed);
  assert.equal(t.commentRuns(), 0);
  assert.deepEqual(t.checkRuns(), ['one']);
  assert.match(result.summary.join('\n'), PASSED(CHECK, ''));
  return result;
}

describe('factory_checks comment-only mode: the commentOnlyChecks command decides', () => {
  it('runs the entry once, never the whole command, matches the key after trimming, and reports the pinned summary', async () => {
    const t = await setup({ base: { 'src/a.ts': A_OLD }, comment: { [`  ${CHECK}  `]: ENTRY } });
    using ws = t.ws;
    commitFile(ws, 'src/a.ts', A_NEW);
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.commentRuns(), 1);
    assert.deepEqual(t.checkRuns(), []);
    assert.equal(result.hint, '');
    assert.equal(result.summary.length, 1);
    assert.match(result.summary[0] ?? '', PASSED(CHECK, BY_ENTRY));
    const event = readRun(ws, 'demo').events.find(e => e.kind === 'checks-pass');
    assert.match(event?.detail ?? '', PASSED(CHECK, BY_ENTRY));
  });

  for (const file of ['a.mts', 'a.cts']) {
    it(`runs the entry and not the whole command for a comment-only change in a committed ${file} file`, async () => {
      const t = await setup({ base: { [file]: '// old\nexport const a = 1;\n' } });
      using ws = t.ws;
      commitFile(ws, file, '// new\nexport const a = 1;\n');
      const result = await step(ws, run => runChecks(ws, run));
      assert.ok(result.passed);
      assert.equal(t.commentRuns(), 1);
      assert.deepEqual(t.checkRuns(), []);
      assert.match(result.summary.join('\n'), PASSED(CHECK, BY_ENTRY));
    });
  }

  it('runs an entry that holds a literal {files} unchanged, with no substitution', async () => {
    const t = await setup({ base: { 'src/a.ts': A_OLD }, comment: { [CHECK]: `${ENTRY} {files}` } });
    using ws = t.ws;
    commitFile(ws, 'src/a.ts', A_NEW);
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.commentRuns(), 1);
    assert.deepEqual(t.commentArgs(), ['{files}']);
    assert.deepEqual(t.checkRuns(), []);
    assert.match(result.summary.join('\n'), PASSED(CHECK, `${BY_ENTRY} \\{files\\}`));
  });

  it('runs the whole command of a second check without an entry on the same comment-only slice', async () => {
    const t = await setup({ base: { 'src/a.ts': A_OLD }, checks: [CHECK, SECOND] });
    using ws = t.ws;
    commitFile(ws, 'src/a.ts', A_NEW);
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.commentRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['two']);
    assert.match(result.summary[0] ?? '', PASSED(CHECK, BY_ENTRY));
    assert.match(result.summary[1] ?? '', PASSED(SECOND, ''));
    assert.equal(result.hint, '');
  });

  it('does not refuse a passing entry run whose stderr holds a command-not-found line', async () => {
    const t = await setup({ base: { 'src/a.ts': A_OLD }, commentStderr: 'sh: foo: command not found' });
    using ws = t.ws;
    commitFile(ws, 'src/a.ts', A_NEW);
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.commentRuns(), 1);
    assert.deepEqual(t.checkRuns(), []);
    assert.match(result.summary.join('\n'), PASSED(CHECK, BY_ENTRY));
  });

  it('redacts a credential in the printed entry command', async () => {
    const t = await setup({ base: { 'src/a.ts': A_OLD }, comment: { [CHECK]: `${ENTRY} 'API_TOKEN=abcdef123456'` } });
    using ws = t.ws;
    commitFile(ws, 'src/a.ts', A_NEW);
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.commentRuns(), 1);
    assert.equal(result.summary.length, 1);
    // redact's assignment pattern consumes the closing quote along with the secret.
    assert.match(result.summary[0] ?? '', new RegExp(`^${CHECK.replaceAll('.', '\\.')}: passed in \\d+ms on a comment-only slice by its commentOnlyChecks command: ${ENTRY.replaceAll('.', '\\.')} 'API_TOKEN=<REDACTED>$`));
    assert.ok(!(result.summary[0] ?? '').includes('abcdef123456'));
    const event = readRun(ws, 'demo').events.find(e => e.kind === 'checks-pass');
    assert.ok(!(event?.detail ?? '').includes('abcdef123456'));
  });
});

describe('factory_checks comment-only mode: an entry run that does not pass falls back to the whole command', () => {
  it('runs the whole command after a failed entry run, which decides the check', async () => {
    const t = await setup({ base: { 'src/a.ts': A_OLD }, commentExit: 1 });
    using ws = t.ws;
    commitFile(ws, 'src/a.ts', A_NEW);
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.commentRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.ok(!('fixPath' in result) || result.fixPath === undefined);
    assert.match(result.summary.join('\n'), PASSED(CHECK, FALLBACK_SUFFIX));
  });

  it("fails the check through today's flow when the whole command also fails", async () => {
    const t = await setup({ base: { 'src/a.ts': A_OLD }, commentExit: 1, checkExit: 1 });
    using ws = t.ws;
    commitFile(ws, 'src/a.ts', A_NEW);
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(!result.passed);
    assert.equal(t.commentRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one', 'one']);
    assert.ok(result.fixPath);
    assert.equal(readRun(ws, 'demo').slices[0]?.fixRounds, 1);
    assert.match(result.summary.join('\n'), new RegExp(`^sh \\.git/check\\.sh one: failed \\(exit 1\\) in \\d+ms on rerun \\(first failed \\(exit 1\\) in \\d+ms\\)${FALLBACK_SUFFIX}$`));
  });

  it('runs the whole command after an entry run that times out', async () => {
    using _quiet = quietHost();
    const t = await setup({ base: { 'src/a.ts': A_OLD }, commentSleep: 5, timeoutMs: 1_000 });
    using ws = t.ws;
    commitFile(ws, 'src/a.ts', A_NEW);
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.commentRuns(), 1);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.match(result.summary.join('\n'), PASSED(CHECK, FALLBACK_SUFFIX));
  });

  it('runs the entry again on a slice with pending fix items, so the slice-state conditions of the diff rule do not gate it', async () => {
    const t = await setup({ base: { 'src/a.ts': A_OLD }, commentExit: 1, checkExit: 1 });
    using ws = t.ws;
    commitFile(ws, 'src/a.ts', A_NEW);
    const red = await step(ws, run => runChecks(ws, run));
    assert.ok(!red.passed);
    assert.ok(readRun(ws, 'demo').slices[0]?.fixItems.length);
    assert.equal(t.commentRuns(), 1);
    t.scripts(0, 0);
    const green = await step(ws, run => runChecks(ws, run));
    assert.ok(green.passed);
    assert.equal(t.commentRuns(), 2);
    assert.deepEqual(t.checkRuns(), ['one', 'one']);
    assert.match(green.summary.join('\n'), PASSED(CHECK, BY_ENTRY));
  });
});

describe('factory_checks comment-only mode: the slice-state conditions of the diff rule do not gate the entry', () => {
  const arranged: Record<string, (target: Slice, ws: Workspace) => void> = {
    'a targeted review': (target, ws) => {
      target.targeting = { base: sh(ws.root, 'rev-parse', 'main'), domains: ['bug'], from: '01-r1' };
    },
    'a Record deferred items slice': target => {
      target.record = true;
    },
    'an unresolved item': target => {
      target.unresolved = ['an accepted finding'];
    },
  };
  for (const [name, arrange] of Object.entries(arranged)) {
    it(`runs the entry on a slice with ${name}`, async () => {
      const t = await setup({ base: { 'src/a.ts': A_OLD } });
      using ws = t.ws;
      commitFile(ws, 'src/a.ts', A_NEW);
      const result = await step(ws, run => {
        arrange(activeSlice(run) as Slice, ws);
        return runChecks(ws, run);
      });
      assert.ok(result.passed);
      assert.equal(t.commentRuns(), 1);
      assert.deepEqual(t.checkRuns(), []);
      assert.match(result.summary.join('\n'), PASSED(CHECK, BY_ENTRY));
    });
  }
});

describe('runFirstCheck comment-only mode: a start that throws', () => {
  const passed = { clockJumpMs: 0, cpuBusyPercent: 0, cpus: 1, durationMs: 1, exitCode: 0, loadEnd: 0, lastStream: undefined, loadStart: 0, stderr: '', stdout: '', timedOut: false } satisfies CommandResult;

  it('discards an entry start that throws, and the whole command decides', async () => {
    using ws = workspace({ commentOnlyChecks: { [CHECK]: ENTRY } });
    const commands: string[] = [];
    const shell = async (command: string) => {
      commands.push(command);
      if (commands.length === 1) throw new Error('E2BIG');
      return passed;
    };
    const entry = await runFirstCheck(ws, CHECK, undefined, {}, undefined, shell, false, true);
    assert.deepEqual(commands, [ENTRY, CHECK]);
    assert.deepEqual(entry, { command: CHECK, result: passed, commentOnly: { command: ENTRY, passed: false } });
  });
});

describe('factory_checks comment-only mode: a slice that is not comment-only runs the whole command and never the entry', () => {
  const A = 'export const a = 1;\n';
  const cases: Record<string, [Record<string, string | Buffer>, (t: Fixture) => void]> = {
    'a .ts change that alters code': [{ 'src/a.ts': "export const a = 'a';\n" }, t => commitFile(t.ws, 'src/a.ts', "export const a = 'b';\n")],
    'an added .ts file': [{}, t => commitFile(t.ws, 'src/b.ts', '// note\nexport const b = 1;\n')],
    'a deleted .ts file': [
      { 'src/a.ts': A },
      t => {
        sh(t.ws.root, 'rm', '-q', 'src/a.ts');
        sh(t.ws.root, 'commit', '-qm', 'remove src/a.ts');
      },
    ],
    'a renamed .ts file': [
      { 'src/a.ts': A },
      t => {
        sh(t.ws.root, 'mv', 'src/a.ts', 'src/b.ts');
        sh(t.ws.root, 'commit', '-qm', 'rename src/a.ts');
      },
    ],
    'a comment change in a .js file': [{ 'src/a.js': '// old\nexport const a = 1;\n' }, t => commitFile(t.ws, 'src/a.js', '// new\nexport const a = 1;\n')],
    'a .ts comment change together with a README.md change': [
      { 'src/a.ts': `// old\n${A}` },
      t => {
        writeFileSync(join(t.ws.root, 'src/a.ts'), `// new\n${A}`);
        writeFileSync(join(t.ws.root, 'README.md'), 'changed\n');
        sh(t.ws.root, 'commit', '-qam', 'comment and readme');
      },
    ],
    'an added eslint-disable-next-line comment line in a .ts file': [{ 'src/a.ts': A }, t => commitFile(t.ws, 'src/a.ts', `// eslint-disable-next-line no-console\n${A}`)],
    'a .ts file whose new side has a syntax error': [{ 'src/a.ts': `// old\n${A}` }, t => commitFile(t.ws, 'src/a.ts', `${A}/* new\n`)],
    'a copied .ts file (an added file next to a comment change)': [
      { 'src/a.ts': `// old\n${A}` },
      t => {
        writeFileSync(join(t.ws.root, 'src/a.ts'), `// new\n${A}`);
        writeFileSync(join(t.ws.root, 'src/b.ts'), `// old\n${A}`);
        sh(t.ws.root, 'add', '-A');
        sh(t.ws.root, 'commit', '-qm', 'copy and comment');
      },
    ],
    'a .ts file whose mode changes next to a comment change': [
      { 'src/a.ts': `// old\n${A}` },
      t => {
        writeFileSync(join(t.ws.root, 'src/a.ts'), `// new\n${A}`);
        chmodSync(join(t.ws.root, 'src/a.ts'), 0o755);
        sh(t.ws.root, 'add', 'src/a.ts');
        sh(t.ws.root, 'update-index', '--chmod=+x', 'src/a.ts');
        sh(t.ws.root, 'commit', '-qm', 'comment and mode');
      },
    ],
    'a .ts file that becomes a symbolic link': [
      { 'src/a.ts': `// old\n${A}` },
      t => {
        rmSync(join(t.ws.root, 'src/a.ts'));
        symlinkSync('b.ts', join(t.ws.root, 'src/a.ts'));
        sh(t.ws.root, 'add', 'src/a.ts');
        sh(t.ws.root, 'commit', '-qm', 'symlink');
      },
    ],
    'a .ts file with invalid UTF-8 on the new side': [{ 'src/a.ts': `// old\n${A}` }, t => commitFile(t.ws, 'src/a.ts', Buffer.concat([Buffer.from('// new '), Buffer.from([0xff, 0xfe]), Buffer.from(`\n${A}`)]))],
    'a .ts file with invalid UTF-8 on the old side': [
      { 'src/a.ts': Buffer.concat([Buffer.from('// old '), Buffer.from([0xff, 0xfe]), Buffer.from(`\n${A}`)]) },
      t => commitFile(t.ws, 'src/a.ts', `// new\n${A}`),
    ],
    'a .ts file with a NUL byte on the old side': [{ 'src/a.ts': `// old\0\n${A}` }, t => commitFile(t.ws, 'src/a.ts', `// new\n${A}`)],
    'a .ts file with a syntax error on the old side': [{ 'src/a.ts': `${A}/* old\n` }, t => commitFile(t.ws, 'src/a.ts', `${A}/* new */\n`)],
    'a .ts file with a NUL byte on one side': [{ 'src/a.ts': `// old\n${A}` }, t => commitFile(t.ws, 'src/a.ts', `// new\0\n${A}`)],
    'an empty diff (an empty commit)': [{}, t => sh(t.ws.root, 'commit', '--allow-empty', '-qm', 'empty')],
  };
  for (const [name, [base, change]] of Object.entries(cases)) {
    it(`when the slice has ${name}`, async () => { // allow-no-assertion: assertWholeCommandOnly asserts the reply
      const t = await setup({ base });
      using _ws = t.ws;
      change(t);
      await assertWholeCommandOnly(t);
    });
  }

  it('when commentOnlyChecks is unset', async () => {
    const t = await setup({ base: { 'src/a.ts': A_OLD }, comment: {} });
    using ws = t.ws;
    commitFile(ws, 'src/a.ts', A_NEW);
    assert.equal((await assertWholeCommandOnly(t)).hint, '');
  });
});

describe('factory_checks comment-only mode: the test-only rules take precedence', () => {
  it('runs the testOnlyFiles template, never the entry, on a comment-only change of only a test file', async () => {
    const t = await setup({ base: { 'test/a.test.ts': '// old\nexport const a = 1;\n' }, testOnly: { [CHECK]: TEMPLATE } });
    using ws = t.ws;
    commitFile(ws, 'test/a.test.ts', '// new\nexport const a = 1;\n');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.commentRuns(), 0);
    assert.deepEqual(t.checkRuns(), []);
    assert.deepEqual(t.targetedRuns(), ['test/a.test.ts']);
    assert.match(result.summary.join('\n'), PASSED(CHECK, ' on the changed test files only \\(test-only slice\\): test/a\\.test\\.ts'));
  });

  it('runs the whole command, never the entry, on a comment-only change of a test file together with a test helper, and hints', async () => {
    const t = await setup({ base: { 'test/a.test.ts': '// old\nexport const a = 1;\n', 'test/helpers.ts': '// old\nexport const h = 1;\n' } });
    using ws = t.ws;
    writeFileSync(join(ws.root, 'test/a.test.ts'), '// new\nexport const a = 1;\n');
    writeFileSync(join(ws.root, 'test/helpers.ts'), '// new\nexport const h = 1;\n');
    sh(ws.root, 'commit', '-qam', 'comments');
    const result = await step(ws, run => runChecks(ws, run));
    assert.ok(result.passed);
    assert.equal(t.commentRuns(), 0);
    assert.deepEqual(t.checkRuns(), ['one']);
    assert.match(result.summary.join('\n'), PASSED(CHECK, ''));
    assert.match(result.hint, /^Test-only slice: /);
    assert.ok(result.hint.includes(CHECK), result.hint);
  });
});
