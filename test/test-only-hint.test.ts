import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { resetModuleState } from '../src/index.ts';
import { readRun, ticketPath, withRun } from '../src/run.ts';
import { approvePlan, nextSlice, planSlices, writeTicket } from '../src/workflow.ts';
import { ctx, load } from './extension.ts';
import { sh, tempRepo } from './helpers.ts';

beforeEach(() => resetModuleState());

const ONE = 'sh .git/check.sh one';
const TWO = 'sh .git/check.sh two';
const TEMPLATE = 'sh .git/targeted.sh {files}';
const TAIL = String.raw`\. A testOnlyFiles template for a check command in \.omp/factory\.json runs only the changed test files of a test-only slice \(README Configure section\)\.$`;
const HEAD = String.raw`^Test-only slice: these checks ran as whole commands with no testOnlyFiles template: `;
const PATH_TAIL = String.raw`\. The slice does not meet the testOnlyFiles rule \(every changed path has a test file name, none is deleted, none starts with -\), so testOnlyFiles templates do not run on it \(README Configure section\)\.$`;
const PATH_HEAD = String.raw`^Test-only slice: these checks ran as whole commands: `;
const pinnedPath = (...commands: string[]) => new RegExp(`${PATH_HEAD}${commands.map(command => `${command.replaceAll('.', String.raw`\.`)} in (\\d+)ms`).join('; ')}${PATH_TAIL}`);
const pinned = (...commands: string[]) => new RegExp(`${HEAD}${commands.map(command => `${command.replaceAll('.', String.raw`\.`)} in (\\d+)ms`).join('; ')}${TAIL}`);

type Options = { base?: Record<string, string>; checks?: string[]; testOnly?: Record<string, string> };

/** A run whose slice 01 is started on a repository that holds the factory.json, with check scripts under .git. The check script sleeps on the first run of each check only (0.3 s for one, 0.6 s for two), so the durations of the two checks and of a check's first run and its rerun differ. `call` runs a factory tool and returns its reply text. */
async function started({ base = {}, checks = [ONE, TWO], testOnly = {} }: Options = {}) {
  const repo = tempRepo('factory-hint-', { ...base, '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks, testOnlyFiles: testOnly }) });
  const { root } = repo;
  writeFileSync(join(root, '.git', 'check.sh'), 'if [ ! -f ".git/ran-$1" ]; then touch ".git/ran-$1"; if [ "$1" = one ]; then sleep 0.3; else sleep 0.6; fi; fi\nif [ -f ".git/fail-$1" ]; then echo boom; exit 1; fi\nexit 0\n'); // allow-sub-second-sleep: gives each check a distinct duration, a duration bound
  writeFileSync(join(root, '.git', 'targeted.sh'), 'if [ -f .git/targeted-fail ]; then exit 1; fi\nexit 0\n');
  const caller = { ...ctx('main', 'main'), cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
  const tools = load();
  const call = async (name: string) => {
    const reply = (await tools.get(name)?.execute('id', {}, undefined, undefined, caller)) as { content: { text: string }[] };
    return reply.content[0]?.text ?? '';
  };
  await tools.get('factory_start')?.execute('id', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } }, undefined, undefined, caller);
  const ws = { config: loadConfig(root), root };
  const inputs = [{ acceptance: ['works'], blockedBy: [], estimateTokens: 500, seams: ['cli'], title: 'Feature', whatToBuild: 'Feature' }];
  await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, inputs)));
  await withRun(ws, 'demo', run => nextSlice(ws, run));
  const commitFile = (name: string) => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), 'x\n');
    sh(root, 'add', '--', name);
    sh(root, 'commit', '-qm', name);
  };
  const commitDeletion = (name: string) => {
    sh(root, 'rm', '-q', '--', name);
    sh(root, 'commit', '-qm', `delete ${name}`);
  };
  const flag = (name: string) => writeFileSync(join(root, '.git', name), '');
  return { call, checks: () => call('factory_checks'), commitDeletion, commitFile, flag, repo, root, ws };
}

/** The reply lines from the first summary line on: the line after `All checks passed.` or `Checks failed.`. */
const afterHead = (reply: string) => reply.split('\n').slice(1);

/** Asserts the slice ticket holds no hint as the checks call left it, and again after it is rewritten from the run state the checks left (the path a hint in slice state would reach). */
function assertTicketWithoutHint(ws: Parameters<typeof readRun>[0]) {
  const run = readRun(ws, 'demo');
  const slice = run.slices[0]!;
  assert.doesNotMatch(readFileSync(ticketPath(ws, 'demo', slice), 'utf8'), /Test-only slice/);
  writeTicket(ws, run, slice);
  assert.doesNotMatch(readFileSync(ticketPath(ws, 'demo', slice), 'utf8'), /Test-only slice/);
}

describe('factory_checks test-only hint', () => {
  it('lists every check without a template on the line right after the summary lines of a passing reply, each with its own first-run duration', async () => {
    const t = await started();
    using _repo = t.repo;
    t.commitFile('test/a.test.ts');
    const lines = afterHead(await t.checks());
    const [one, two] = [lines[0] ?? '', lines[1] ?? ''];
    const durations = [/^sh \.git\/check\.sh one: passed in (\d+)ms$/.exec(one)?.[1], /^sh \.git\/check\.sh two: passed in (\d+)ms$/.exec(two)?.[1]];
    assert.notEqual(durations[0], undefined);
    assert.notEqual(durations[1], undefined);
    assert.notEqual(durations[0], durations[1]);
    const hint = pinned(ONE, TWO).exec(lines[2] ?? '');
    assert.deepEqual(hint?.slice(1), durations);
  });

  it('lists only the check without a template, and not a check whose template run failed and fell back to the whole command', async () => {
    const t = await started({ testOnly: { [TWO]: TEMPLATE } });
    using _repo = t.repo;
    t.commitFile('test/a.test.ts');
    const withTemplate = afterHead(await t.checks());
    assert.match(withTemplate[1] ?? '', /^sh \.git\/check\.sh two: passed in \d+ms on the changed test files only \(test-only slice\): test\/a\.test\.ts$/);
    assert.equal(pinned(ONE).exec(withTemplate[2] ?? '')?.[1], /^sh \.git\/check\.sh one: passed in (\d+)ms$/.exec(withTemplate[0] ?? '')?.[1]);

    const fallback = await started({ testOnly: { [TWO]: TEMPLATE } });
    using _fallbackRepo = fallback.repo;
    fallback.flag('targeted-fail');
    fallback.commitFile('test/a.test.ts');
    const lines = afterHead(await fallback.checks());
    assert.match(lines[1] ?? '', /^sh \.git\/check\.sh two: passed in \d+ms \(after a failed test-only run of the changed test files\)$/);
    assert.match(lines[2] ?? '', pinned(ONE));
  });

  it('has no hint line when every check has a template', async () => {
    const t = await started({ testOnly: { [ONE]: TEMPLATE, [TWO]: TEMPLATE } });
    using _repo = t.repo;
    t.commitFile('test/a.test.ts');
    const reply = await t.checks();
    assert.match(reply, /^All checks passed\./);
    assert.deepEqual(reply.split('\n').filter(line => line.startsWith('Test-only slice:')), []);
  });

  it('shows the hint right after the summary lines of a failed reply, and leaves the fix file, the checks-fail event and the fix rounds without it', async () => {
    const t = await started({ checks: [ONE] });
    using _repo = t.repo;
    t.flag('fail-one');
    t.commitFile('test/a.test.ts');
    const reply = await t.checks();
    const lines = afterHead(reply);
    const summary = /^sh \.git\/check\.sh one: failed \(exit 1\) in (\d+)ms on rerun \(first failed \(exit 1\) in (\d+)ms\)$/.exec(lines[0] ?? '');
    assert.notEqual(summary, null);
    assert.notEqual(summary?.[1], summary?.[2]);
    assert.equal(pinned(ONE).exec(lines[1] ?? '')?.[1], summary?.[2]);
    assert.match(lines[2] ?? '', /^Host load of each failed check:$/);
    const fixPath = /^Fix file: (.+)$/m.exec(reply)?.[1] ?? '';
    assert.doesNotMatch(readFileSync(fixPath, 'utf8'), /Test-only slice/);
    assertTicketWithoutHint(t.ws);
    const run = readRun(t.ws, 'demo');
    assert.equal(run.slices[0]?.fixRounds, 1);
    assert.equal(run.events.find(event => event.kind === 'checks-fail')?.detail, ONE);
  });

  it('shows no hint when the slice also changes a non-test path', async () => {
    const mixed = await started();
    using _mixedRepo = mixed.repo;
    mixed.commitFile('test/a.test.ts');
    mixed.commitFile('work.txt');
    const mixedReply = await mixed.checks();
    assert.match(mixedReply, /^All checks passed\./);
    assert.match(mixedReply, /^sh \.git\/check\.sh one: passed in \d+ms$/m);
    assert.doesNotMatch(mixedReply, /Test-only slice:/);

    const helperAndSource = await started();
    using _sourceRepo = helperAndSource.repo;
    helperAndSource.commitFile('test/helpers.ts');
    helperAndSource.commitFile('src/a.ts');
    assert.doesNotMatch(await helperAndSource.checks(), /Test-only slice:/);
  });

  it('lists every check with the path wording when the slice changes only a helper under test/, also a check that has a template', async () => {
    const helper = await started({ testOnly: { [TWO]: TEMPLATE } });
    using _helperRepo = helper.repo;
    helper.commitFile('test/helpers.ts');
    const lines = afterHead(await helper.checks());
    const durations = [/^sh \.git\/check\.sh one: passed in (\d+)ms$/.exec(lines[0] ?? '')?.[1], /^sh \.git\/check\.sh two: passed in (\d+)ms$/.exec(lines[1] ?? '')?.[1]];
    assert.notEqual(durations[0], undefined);
    assert.notEqual(durations[1], undefined);
    assert.deepEqual(pinnedPath(ONE, TWO).exec(lines[2] ?? '')?.slice(1), durations);
  });

  it('lists every check with the path wording when the slice deletes a test file', async () => {
    const t = await started({ base: { 'test/a.test.ts': 'x\n' }, testOnly: { [TWO]: TEMPLATE } });
    using _repo = t.repo;
    t.commitDeletion('test/a.test.ts');
    const lines = afterHead(await t.checks());
    const durations = [/^sh \.git\/check\.sh one: passed in (\d+)ms$/.exec(lines[0] ?? '')?.[1], /^sh \.git\/check\.sh two: passed in (\d+)ms$/.exec(lines[1] ?? '')?.[1]];
    assert.notEqual(durations[0], undefined);
    assert.notEqual(durations[1], undefined);
    assert.deepEqual(pinnedPath(ONE, TWO).exec(lines[2] ?? '')?.slice(1), durations);
  });

  it('lists every check with the path wording when the slice changes only a test file whose name starts with a dash', async () => {
    const t = await started({ testOnly: { [TWO]: TEMPLATE } });
    using _repo = t.repo;
    t.commitFile('-a.test.ts');
    const lines = afterHead(await t.checks());
    const durations = [/^sh \.git\/check\.sh one: passed in (\d+)ms$/.exec(lines[0] ?? '')?.[1], /^sh \.git\/check\.sh two: passed in (\d+)ms$/.exec(lines[1] ?? '')?.[1]];
    assert.notEqual(durations[0], undefined);
    assert.notEqual(durations[1], undefined);
    assert.deepEqual(pinnedPath(ONE, TWO).exec(lines[2] ?? '')?.slice(1), durations);
  });

  it('lists every check with the path wording for the issue example diff (a helper and a test file), and runs no template there', async () => {
    const t = await started({ testOnly: { [ONE]: TEMPLATE, [TWO]: TEMPLATE } });
    using _repo = t.repo;
    t.commitFile('test/extension.ts');
    t.commitFile('test/index.test.ts');
    const lines = afterHead(await t.checks());
    assert.match(lines[0] ?? '', /^sh \.git\/check\.sh one: passed in \d+ms$/);
    assert.match(lines[1] ?? '', /^sh \.git\/check\.sh two: passed in \d+ms$/);
    assert.match(lines[2] ?? '', pinnedPath(ONE, TWO));
  });

  it('shows the path wording in a failed reply and leaves the fix file, the event and the fix rounds without it', async () => {
    const t = await started({ checks: [ONE] });
    using _repo = t.repo;
    t.flag('fail-one');
    t.commitFile('test/helpers.ts');
    const reply = await t.checks();
    const lines = afterHead(reply);
    assert.match(lines[1] ?? '', pinnedPath(ONE));
    assert.match(lines[2] ?? '', /^Host load of each failed check:$/);
    assert.doesNotMatch(readFileSync(/^Fix file: (.+)$/m.exec(reply)?.[1] ?? '', 'utf8'), /Test-only slice/);
    assertTicketWithoutHint(t.ws);
    const run = readRun(t.ws, 'demo');
    assert.equal(run.slices[0]?.fixRounds, 1);
    assert.equal(run.events.find(event => event.kind === 'checks-fail')?.detail, ONE);
  });

  it('shows no hint in the reply that reuses stored results, and writes none to the event or the stored results of the run that ran', async () => {
    const t = await started();
    using _repo = t.repo;
    t.commitFile('test/a.test.ts');
    assert.match(await t.checks(), /^All checks passed\.\n.*\n.*\nTest-only slice: /);
    assertTicketWithoutHint(t.ws);
    const slice = readRun(t.ws, 'demo').slices[0];
    assert.doesNotMatch(JSON.stringify(slice?.checked), /Test-only slice/);
    assert.doesNotMatch(readRun(t.ws, 'demo').events.find(event => event.kind === 'checks-pass')?.detail ?? '', /Test-only slice/);
    const again = await t.checks();
    assert.match(again, /^All checks already passed on [0-9a-f]{40}; reusing their results, no check ran\./);
    assert.doesNotMatch(again, /Test-only slice:/);
  });
});
