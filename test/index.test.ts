import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { beforeEach, describe, it, mock } from 'node:test';
import { z } from 'zod';
import { type Command, ctx, type Handler, load, loadWithActiveTools, type TestContext } from './extension.ts';
import { loadConfig } from '../src/config.ts';
import { redact } from '../src/evidence.ts';
import { noteText } from '../src/legacy-observations.ts';
import { MAX_IDLE_STOP_ATTEMPTS, ORCHESTRATION_TOOLS, resetModuleState, stopDecision } from '../src/index.ts';
import { readRun, reportPath, type Run, runDir, reviewPaths, ticketPath, withRun, type Workspace } from '../src/run.ts';
import { completeSlice, recordReview, runChecks, startReview } from '../src/review.ts';
import { approvePlan, nextSlice, pauseRun, planSlices, resolveStall } from '../src/workflow.ts';
import { checkRuns, countedCheck, seedUnplacedObservation, settleObservations, commit, finding, green, review, sh, slice, tempDir, tempRepo } from './helpers.ts';

beforeEach(() => resetModuleState());

const multiCallMessage = (...names: string[]) => [{ role: 'assistant', content: names.map((name, i) => ({ type: 'toolCall', id: String(i), name, arguments: {} })) }];

describe('tool registration', () => {
  it('advertises each tool schema as JSON Schema, with the scope fix item verdicts as one shape per status', () => {
    const submit = load().get('factory_review_submit');
    assert.deepEqual(Object.keys(submit?.parameters.properties ?? {}).toSorted(), ['domain', 'findings', 'fixItems', 'reviewId']);
    assert.deepEqual(submit?.parameters.required?.toSorted(), ['domain', 'findings', 'reviewId']);
    type Shape = { properties?: { status?: { const?: string; enum?: string[] } }; required?: string[] };
    const fixItems = submit?.parameters.properties?.fixItems as { description?: string; items?: { oneOf?: Shape[] } };
    const shapes = (fixItems.items?.oneOf ?? []).map(shape => ({ required: shape.required?.toSorted(), status: shape.properties?.status?.enum ?? [shape.properties?.status?.const] }));
    assert.deepEqual(shapes, [
      { required: ['decision', 'id', 'reason', 'status'], status: ['waived'] },
      { required: ['id', 'reason', 'status'], status: ['fixed', 'not-a-defect', 'open'] },
    ]);
    assert.match(fixItems.description ?? '', /^Scope domain only, and required for it/);
  });

  it('advertises an escalate item with decision and criterion both optional, so the tool argument check cannot refuse a neither-or-both entry before the factory names the finding', () => {
    const validate = load().get('factory_review_validate');
    const escalate = validate?.parameters.properties?.escalate as { items?: Record<string, unknown> };
    const items = escalate.items as { anyOf?: unknown; oneOf?: unknown; properties?: Record<string, unknown>; required?: string[] };
    assert.ok(!('anyOf' in items) && !('oneOf' in items));
    assert.ok(!JSON.stringify(items).includes('"not"'));
    assert.deepEqual(Object.keys(items.properties ?? {}).toSorted(), ['criterion', 'decision', 'id', 'reason']);
    assert.deepEqual(items.required?.toSorted(), ['id', 'reason']);
  });

  it('makes the orchestrator choose the review domains to skip', () => {
    assert.deepEqual(load().get('factory_review_start')?.parameters.required, ['skip']);
  });

  it('advertises the implementer report fields, fix file items optional', () => {
    const report = load().get('factory_implementer_report');
    assert.deepEqual(Object.keys(report?.parameters.properties ?? {}).toSorted(), ['behaviors', 'checks', 'commits', 'fixItems', 'open']);
    assert.deepEqual(report?.parameters.required?.toSorted(), ['behaviors', 'checks', 'commits', 'open']);
    const items = (report?.parameters.properties?.behaviors as { items?: { properties?: object; required?: string[] } } | undefined)?.items;
    assert.deepEqual(Object.keys(items?.properties ?? {}).toSorted(), ['behavior', 'red', 'seenRed', 'test']);
    assert.deepEqual(items?.required?.toSorted(), ['behavior', 'seenRed', 'test']);
  });

  it('advertises the implementer report with no line or checks-form rule, so the tool argument check lets them through to the factory messages', () => {
    const advertised = z.fromJSONSchema(load().get('factory_implementer_report')?.parameters as never);
    const ok = { behaviors: [], checks: [], commits: [], open: [] };
    for (const open of ['a\nb', 'a\u2028b', 'a\u2029b', 'a\u0085b']) assert.ok(advertised.safeParse({ ...ok, open: [open] }).success, JSON.stringify(open));
    assert.ok(advertised.safeParse({ ...ok, behaviors: [{ behavior: 'b\nc', red: 'r\nr', seenRed: true, test: 't\nt' }], commits: ['a\nb'], fixItems: ['a\nb'] }).success);
    for (const check of ['pnpm run typecheck', 'pnpm run typecheck → exit 0 (flaky)', '→ exit 0']) assert.ok(advertised.safeParse({ ...ok, checks: [check] }).success, check);
    assert.ok(!advertised.safeParse({ behaviors: [], commits: [], open: [] }).success);
    assert.ok(!advertised.safeParse({ ...ok, open: [''] }).success);
    assert.ok(!advertised.safeParse({ ...ok, open: 'x' }).success);
  });

  it('lets only the named agent call each tool', async () => {
    const tools = load();
    const valid: Record<string, unknown> = {
      factory_checks: {},
      factory_implementer_report: { behaviors: [], checks: [], commits: [], open: [] },
      factory_review_submit: { domain: 'bug', findings: [], reviewId: 'r1' },
      factory_review_validate: { dropped: [], downgrade: [], escalate: [], fixWarnings: [], keep: [], reviewId: 'r1' },
    };
    const call = (name: string, caller: TestContext) => tools.get(name)?.execute('id', valid[name], undefined, undefined, caller);
    await assert.rejects(call('factory_review_submit', ctx('sub', 'factory-implementer')) ?? Promise.resolve(), /Only the factory-reviewer agent/);
    await assert.rejects(call('factory_review_validate', ctx('sub', 'factory-reviewer')) ?? Promise.resolve(), /Only the factory-review-validator agent/);
    await assert.rejects(call('factory_checks', ctx('sub', 'factory-implementer')) ?? Promise.resolve(), /Only the main agent/);
    await assert.rejects(call('factory_implementer_report', ctx('main', 'main')) ?? Promise.resolve(), /Only the factory-implementer agent/);
    await assert.rejects(call('factory_implementer_report', ctx('sub', 'factory-reviewer')) ?? Promise.resolve(), /Only the factory-implementer agent/);
  });
});

describe('stopDecision', () => {
  const run = (overrides: Partial<Run> = {}) => ({ events: [{}, {}], ownerSessionId: 'owner', status: 'running', ...overrides }) as unknown as Run;

  it('allows stops for other sessions and for runs that are not running', () => {
    assert.equal(stopDecision(run(), 'someone-else', undefined).action, 'allow');
    assert.equal(stopDecision(run({ status: 'paused' }), 'owner', undefined).action, 'allow');
  });

  it(`blocks idle stops, then pauses on attempt ${MAX_IDLE_STOP_ATTEMPTS}`, () => {
    let attempts: { count: number; events: number } | undefined;
    const actions: string[] = [];
    for (let i = 0; i < MAX_IDLE_STOP_ATTEMPTS; i += 1) {
      const decision = stopDecision(run(), 'owner', attempts);
      actions.push(decision.action);
      if (decision.action === 'block') attempts = decision.attempts;
    }
    assert.deepEqual(actions, [...Array(MAX_IDLE_STOP_ATTEMPTS - 1).fill('block'), 'pause']);
  });

  it('restarts the count when the run made progress', () => {
    const decision = stopDecision(run(), 'owner', { count: MAX_IDLE_STOP_ATTEMPTS - 1, events: 1 });
    assert.equal(decision.action, 'block');
  });

  describe('while the orchestrator waits on an ask', () => {
    const toolCall = (name: string) => ({ role: 'assistant', content: [{ type: 'toolCall', id: name, name, arguments: {} }] });
    const result = (name: string) => ({ role: 'toolResult', toolCallId: name, toolName: name, content: [] });
    const askMessages = [{ role: 'user', content: 'go' }, toolCall('bash'), result('bash'), toolCall('ask'), result('ask')];

    it('waits on an interactive stop whose latest tool call is ask', () => {
      assert.equal(stopDecision(run(), 'owner', undefined, askMessages).action, 'wait');
    });

    it('keeps blocking when another tool call follows the ask', () => {
      const afterAsk = [...askMessages, toolCall('bash'), result('bash')];
      assert.equal(stopDecision(run(), 'owner', undefined, afterAsk).action, 'block');
    });

    it('keeps blocking when there is no tool call', () => {
      assert.equal(stopDecision(run(), 'owner', undefined, [{ role: 'user', content: 'go' }]).action, 'block');
    });

    it('keeps blocking in a headless run even when the latest tool call is ask', () => {
      assert.equal(stopDecision(run({ mode: 'headless' }), 'owner', undefined, askMessages).action, 'block');
    });

    it('uses the last toolCall part of one message: not waiting when ask comes first, waiting when ask comes last', () => {
      assert.equal(stopDecision(run(), 'owner', undefined, multiCallMessage('ask', 'bash')).action, 'block');
      assert.equal(stopDecision(run(), 'owner', undefined, multiCallMessage('bash', 'ask')).action, 'wait');
    });
  });
});

const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root });

/** Commits a file with the given subject, so a build-mode report for a slice with seams passes the factory's test-file gate. */
const commitFile = (root: string, name: string, subject = name) => {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), 'x\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', subject);
};

const oneBehavior = [{ behavior: 'does it', seenRed: true, red: 'failed', test: 'it works' }];

/** A temp git repository with no package.json and no workflows, removed when the `using` scope that holds it ends. */
const emptyRepo = () => tempRepo('factory-index-', { 'README.md': 'base\n' });

describe('implementer sessions', () => {
  /**
   * Starts a run on slice 01 of the empty repo at `root`, with the main and factory-implementer callers.
   *
   * Slice 01's `parentBranch` is the full base commit sha that `factory_plan` pinned for baseRef 'main', not the
   * branch name 'main', so a refusal message that names the slice's parent prints that sha. A test gets it with
   * `String(git(root, 'rev-parse', 'HEAD')).trim()` after `startedRun` returns and before the test makes its own commits.
   */
  const startedRun = async (root: string, checks = 'true', sliceExtra: Record<string, unknown> = {}) => {
    const handlers = new Map<string, Handler>();
    const tools = load({ handlers });
    const main = {
      ...ctx('main', 'main'),
      cwd: root,
      hasUI: true,
      sessionManager: { getSessionId: () => 'session' },
      ui: { confirm: async () => true, editor: async () => checks, notify() {} },
    };
    const implementer = { ...ctx('sub', 'factory-implementer'), cwd: root };
    const call = async (name: string, params: unknown, caller: unknown) => JSON.stringify(await tools.get(name)?.execute('id', params, undefined, undefined, caller));
    await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } }, main);
    const feature = { acceptance: ['works'], blockedBy: [], estimateTokens: 500, seams: ['cli'], title: 'Feature', whatToBuild: 'Feature', ...sliceExtra };
    await call('factory_plan', { baseRef: 'main', slices: [feature], trunk: 'main' }, main);
    const next = await call('factory_next', {}, main);
    return { call, handlers, implementer, main, next };
  };

  it('clears the stored report when the orchestrator spawns a new implementer, not for other agents or spawners', async () => {
    using repo = emptyRepo();
    const { root } = repo;
    const { call, handlers, implementer, main } = await startedRun(root);
    const spawn = (agent: string, spawner: unknown = main) =>
      handlers.get('before_subagent_spawn')?.({ agent, invocationKind: 'task', patterns: [], type: 'before_subagent_spawn' }, spawner);
    const report = { behaviors: [], checks: [], commits: [], open: ['NEEDS SEAM: x'] };
    await call('factory_implementer_report', report, implementer);

    await spawn('factory-reviewer');
    await spawn('factory-implementer', implementer);
    assert.match(await call('factory_implementer_report', report, implementer), /Replaced the stored report/);

    await spawn('factory-implementer');
    writeFileSync(join(root, 'work.txt'), 'x\n');
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'work');
    assert.match(await call('factory_checks', {}, main), /No implementer report was submitted for slice 01/);
  });

  it('clears the report at spawn only after factory_checks that was called first has read it', async () => {
    using repo = emptyRepo();
    const { root } = repo;
    const { call, handlers, implementer, main } = await startedRun(root);
    commitFile(root, 'test/work.test.ts');
    await call('factory_implementer_report', { behaviors: oneBehavior, checks: [], commits: [], open: ['first round'] }, implementer);

    const checks = call('factory_checks', {}, main);
    const spawned = handlers.get('before_subagent_spawn')?.({ agent: 'factory-implementer', invocationKind: 'task', patterns: [], type: 'before_subagent_spawn' }, main);
    assert.match(await checks, /first round/);
    await spawned;
    assert.match(await call('factory_implementer_report', { behaviors: oneBehavior, checks: [], commits: [], open: [] }, implementer), /Stored the report/);
  });

  it('refuses commits items that are not slice commits, lists the slice commits, and keeps the stored report', async () => {
    using repo = emptyRepo();
    const { root } = repo;
    const { call, implementer } = await startedRun(root);
    commitFile(root, 'test/work.test.ts', 'work done');
    const sha = git(root, 'rev-parse', 'HEAD').toString().trim();
    const otherSha = git(root, 'rev-parse', 'HEAD~1').toString().trim();
    const report = (commits: string[], open: string[] = []) => ({ behaviors: oneBehavior, checks: [], commits, open });
    const file = join(root, '.scratch', 'demo', 'reports', '01.md');
    await assert.rejects(call('factory_implementer_report', report(['(see git log)'], ['second']), implementer), (error: Error) => {
      assert.match(error.message, /\(see git log\)/);
      assert.ok(error.message.includes(`${sha.slice(0, 7)} work done`));
      return true;
    });
    assert.equal(existsSync(file), false);

    const stored = await call('factory_implementer_report', report([`${sha.slice(0, 7)} work done`], ['first']), implementer);
    assert.match(stored, /Stored the report/);
    const before = readFileSync(file, 'utf8');
    await assert.rejects(call('factory_implementer_report', report(['(see git log)'], ['second']), implementer), /\(see git log\)/);
    await assert.rejects(call('factory_implementer_report', report([`${otherSha.slice(0, 7)} base`], ['second']), implementer), (error: Error) => {
      const [rejected = '', listed = ''] = error.message.split("The slice's commits:");
      assert.ok(rejected.includes(`${otherSha.slice(0, 7)} base`));
      assert.ok(listed.includes(`${sha.slice(0, 7)} work done`));
      return true;
    });
    await assert.rejects(call('factory_implementer_report', report([`${sha.slice(0, 7)} work done`, '(see git log)', 'also bogus'], ['second']), implementer), (error: Error) => {
      const [rejected = '', listed = ''] = error.message.split("The slice's commits:");
      assert.ok(rejected.includes('(see git log)'));
      assert.ok(rejected.includes('also bogus'));
      assert.ok(!rejected.includes('work done'));
      assert.ok(listed.includes(`${sha.slice(0, 7)} work done`));
      return true;
    });
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.match(await call('factory_implementer_report', report([], ['third']), implementer), /Replaced the stored report/);
  });

  describe('a seamed slice', () => {
    const file = (root: string) => join(root, '.scratch', 'demo', 'reports', '01.md');
    const behavior = { behavior: 'b', seenRed: true, red: 'failed', test: 't' };

    it('refuses a report with no behavior and no stop report, naming the seams, and stores nothing', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      await assert.rejects(call('factory_implementer_report', { behaviors: [], checks: [], commits: [], open: [] }, implementer), /seams \(cli\).*report lists no behavior.*NEEDS SEAM/);
      assert.equal(existsSync(file(repo.root)), false);
    });

    it('refuses an empty behaviors list even when a commit changes a test file, and stores nothing', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      commitFile(repo.root, 'test/a.test.ts');
      await assert.rejects(call('factory_implementer_report', { behaviors: [], checks: [], commits: [], open: [] }, implementer), /report lists no behavior.*NEEDS SEAM/);
      assert.equal(existsSync(file(repo.root)), false);
    });

    it('refuses a report whose behaviors are all unseen red, keeps the earlier report, and says how to see red', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      await call('factory_implementer_report', { behaviors: [], checks: [], commits: [], open: ['NEEDS SEAM: x'] }, implementer);
      const before = readFileSync(file(repo.root), 'utf8');
      commitFile(repo.root, 'test/a.test.ts');
      await assert.rejects(
        call('factory_implementer_report', { behaviors: [{ ...behavior, seenRed: false, red: undefined }], checks: [], commits: [], open: [] }, implementer),
        /Slice 01.*no behavior was seen red.*git restore --source/,
      );
      assert.equal(readFileSync(file(repo.root), 'utf8'), before);
      assert.match(await call('factory_implementer_report', { behaviors: [{ ...behavior, seenRed: false, red: undefined }, behavior], checks: [], commits: [], open: [] }, implementer), /Replaced the stored report/);
    });

    describe('a test-only slice with a noTestReason', () => {
      const unseen = { behaviors: [{ behavior: 'b', seenRed: false, test: 't' }], checks: [], commits: [], open: [] as string[] };
      const refusal = (parent: string) =>
        `Nothing stored. Slice 01 has test seams (cli) but its commits past ${parent} change only test files and no behavior was seen red. To see a changed test red: temporarily weaken the code or input the test covers (for example change the value or message it asserts on to a wrong form an acceptance criterion names), save the change, run \`git restore --source=<slice parent> -- <file>\` to restore that one file, run the test, watch it fail, restore the saved change, run the test green again, then report the failing run as seenRed true with a one-line red. A run that fails only because the test's own expected value was changed does not count. If no such change makes the test fail, report NEEDS SEAM in Open.`;
      const message = async (call: (name: string, args: unknown, who: never) => Promise<unknown>, args: unknown, who: unknown) => {
        try {
          await call('factory_implementer_report', args, who as never);
        } catch (error) {
          return (error as Error).message;
        }
        return 'stored';
      };

      it('refuses an all-unseen-red report with the exact full text, and writes no report file', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'strengthens an assertion' });
        const parent = String(git(repo.root, 'rev-parse', 'HEAD')).trim();
        commitFile(repo.root, 'test/a.test.ts');
        assert.equal(await message(call, unseen, implementer), refusal(parent));
        assert.equal(existsSync(file(repo.root)), false);
      });

      it('refuses when the commits change two test files, and keeps the earlier stored report byte for byte', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'strengthens an assertion' });
        const parent = String(git(repo.root, 'rev-parse', 'HEAD')).trim();
        await call('factory_implementer_report', { ...unseen, open: ['NEEDS SEAM: x'] }, implementer);
        const before = readFileSync(file(repo.root), 'utf8');
        commitFile(repo.root, 'test/a.test.ts');
        commitFile(repo.root, 'test/b.test.ts');
        assert.equal(await message(call, unseen, implementer), refusal(parent));
        assert.equal(readFileSync(file(repo.root), 'utf8'), before);
      });

      it('stores the report when one behavior is seen red and another is not', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'strengthens an assertion' });
        commitFile(repo.root, 'test/a.test.ts');
        assert.match(await call('factory_implementer_report', { ...unseen, behaviors: [...unseen.behaviors, behavior] }, implementer), /Stored the report/);
      });

      it('still refuses a report with no behavior with the existing empty-behaviors text, not the test-only one', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'strengthens an assertion' });
        commitFile(repo.root, 'test/a.test.ts');
        assert.equal(
          await message(call, { ...unseen, behaviors: [] }, implementer),
          'Nothing stored. Slice 01 has test seams (cli) but the report lists no behavior. List the test that pins the code (an existing one is fine) in behaviors with seenRed false, or report NEEDS SEAM in Open.',
        );
      });

      for (const stop of ['NEEDS SEAM: x', 'SLICE TOO BIG: y', 'MISSING DEPENDENCY: z']) {
        it(`stores an all-unseen-red report when Open names ${stop.split(':')[0]}`, async () => {
          using repo = emptyRepo();
          const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'strengthens an assertion' });
          commitFile(repo.root, 'test/a.test.ts');
          assert.match(await call('factory_implementer_report', { ...unseen, open: [stop] }, implementer), /Stored the report/);
        });
      }

      it('stores an all-unseen-red report in fix mode', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'strengthens an assertion' });
        commitFile(repo.root, 'test/a.test.ts');
        const sha = String(git(repo.root, 'rev-parse', 'HEAD')).trim();
        await withRun({ config: loadConfig(repo.root), root: repo.root }, 'demo', run => { run.slices[0]!.fixFromSha = sha; });
        assert.match(await call('factory_implementer_report', { ...unseen, fixItems: ['bug-f1: not a defect: x'] }, implementer), /Stored the report/);
      });

      it('stores an all-unseen-red report for a slice without seams', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'tests only', seams: [] });
        commitFile(repo.root, 'test/a.test.ts');
        assert.match(await call('factory_implementer_report', unseen, implementer), /Stored the report/);
      });
    });

    describe('a seamed slice with a noTestReason whose acceptance criteria name test files', () => {
      const pinned = { behavior: 'b', seenRed: false, test: 'test/b.test.ts' };
      const report = (behaviors: unknown[], open: string[] = []) => ({ behaviors, checks: [], commits: [], open });
      const refusal = (missing: string[]) =>
        `Nothing stored. Slice 01 has test seams (cli) but its acceptance criteria name test files that no behavior names in its test field:\n${missing.join('\n')}\nRun each one and list it in behaviors with its path in test (seenRed false for an existing test that pins the code), or report NEEDS SEAM in Open.`;
      const message = async (call: (name: string, args: unknown, who: never) => Promise<unknown>, args: unknown, who: unknown) => {
        try {
          await call('factory_implementer_report', args, who as never);
        } catch (error) {
          return (error as Error).message;
        }
        return 'stored';
      };
      const three = { acceptance: ['test/c.test.ts pins x', 'also test/b.test.ts and test/a.test.ts, and test/c.test.ts again.'], noTestReason: 'behavior stays the same' };

      it('refuses a report that leaves out two acceptance-named test files, lists them in acceptance order, and keeps the earlier stored report', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', three);
        await call('factory_implementer_report', report([], ['NEEDS SEAM: x']), implementer);
        const before = readFileSync(file(repo.root), 'utf8');
        assert.equal(await message(call, report([pinned]), implementer), refusal(['test/c.test.ts', 'test/a.test.ts']));
        assert.equal(readFileSync(file(repo.root), 'utf8'), before);
        assert.match(await call('factory_implementer_report', report([pinned], ['NEEDS SEAM: x']), implementer), /Replaced the stored report/);
        assert.equal(await message(call, report([pinned]), implementer), refusal(['test/c.test.ts', 'test/a.test.ts']));
        const listed = { ...pinned, test: 'test/a.test.ts, test/b.test.ts, test/c.test.ts' };
        assert.match(await call('factory_implementer_report', report([listed]), implementer), /Replaced the stored report/);
      });

      it('stores a report whose one behavior names two files after a criterion that ends in a period', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { acceptance: ['pins test/a.test.ts and test/b.test.ts.'], noTestReason: 'behavior stays the same' });
        assert.match(await call('factory_implementer_report', report([{ ...pinned, test: 'test/a.test.ts, test/b.test.ts' }]), implementer), /Stored the report/);
      });

      it('stores a report whose two behaviors each name one of the acceptance-named files, and refuses it when one file is named by neither', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { acceptance: ['pins test/b.test.ts and test/a.test.ts, then test/c.test.ts'], noTestReason: 'behavior stays the same' });
        const [a, b, c] = ['a', 'b', 'c'].map(name => ({ ...pinned, test: `test/${name}.test.ts` }));
        assert.equal(await message(call, report([a, b]), implementer), refusal(['test/c.test.ts']));
        assert.match(await call('factory_implementer_report', report([a, b, c]), implementer), /Stored the report/);
      });

      for (const named of ['test/a*.test.ts', 'a.test.ts']) {
        it(`refuses a report that names test/a.test.ts only as '${named}'`, async () => {
          using repo = emptyRepo();
          const { call, implementer } = await startedRun(repo.root, 'true', { acceptance: ['pins test/a.test.ts and test/b.test.ts.'], noTestReason: 'behavior stays the same' });
          assert.equal(await message(call, report([{ ...pinned, test: `${named}, test/b.test.ts` }]), implementer), refusal(['test/a.test.ts']));
          assert.equal(existsSync(file(repo.root)), false);
        });
      }

      it('refuses a report that has a behavior seen red', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', three);
        assert.equal(await message(call, report([{ ...behavior, test: 'test/b.test.ts' }]), implementer), refusal(['test/c.test.ts', 'test/a.test.ts']));
      });

      it('gives the new refusal, not the test-only seen-red one, on a test-only slice, and keeps the existing no-behavior refusal', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', three);
        commitFile(repo.root, 'test/a.test.ts');
        assert.equal(await message(call, report([pinned]), implementer), refusal(['test/c.test.ts', 'test/a.test.ts']));
        assert.match(await message(call, report([]), implementer), /^Nothing stored\. Slice 01 has test seams \(cli\) but the report lists no behavior\. /);
      });

      it('stores the report when Open names NEEDS SEAM', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', three);
        assert.match(await call('factory_implementer_report', report([pinned], ['NEEDS SEAM: x']), implementer), /Stored the report/);
      });

      it('stores the report in fix mode', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', three);
        commitFile(repo.root, 'src/a.ts');
        const sha = String(git(repo.root, 'rev-parse', 'HEAD')).trim();
        await withRun({ config: loadConfig(repo.root), root: repo.root }, 'demo', run => { run.slices[0]!.fixFromSha = sha; });
        assert.match(await call('factory_implementer_report', { ...report([pinned]), fixItems: ['bug-f1: not a defect: x'] }, implementer), /Stored the report/);
      });

      it('stores the report for a slice with seams and no noTestReason', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { acceptance: three.acceptance });
        commitFile(repo.root, 'test/work.test.ts');
        assert.match(await call('factory_implementer_report', report([{ ...behavior, test: 'test/b.test.ts' }]), implementer), /Stored the report/);
      });

      it('stores any behavior when the acceptance criteria name a helper and no test file', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { acceptance: ['test/helpers.ts keeps fakeGh'], noTestReason: 'behavior stays the same' });
        assert.match(await call('factory_implementer_report', report([pinned]), implementer), /Stored the report/);
      });
    });

    describe('the commit order of a seamed slice with a noTestReason', () => {
      const unseen = { behaviors: [{ behavior: 'b', seenRed: false, test: 't' }], checks: [], commits: [] as string[], open: [] as string[] };
      const message = async (call: (name: string, args: unknown, who: never) => Promise<unknown>, args: unknown, who: unknown) => {
        try {
          await call('factory_implementer_report', args, who as never);
        } catch (error) {
          return (error as Error).message;
        }
        return 'stored';
      };
      const head = (root: string) => String(git(root, 'rev-parse', 'HEAD')).trim();
      const short = (root: string) => String(git(root, 'log', '-1', '--format=%h %s')).trim();
      const refusal = (tests: string[], production: string) =>
        `Nothing stored. Slice 01 has test seams (cli) and a noTestReason, so its new pinning tests are committed before the production change, but these test-only commits come after the production commit ${production}:\n${tests.join('\n')}\nReorder these commits, which no stored report lists, so each test-only commit comes before the first production commit and its tests are seen green on the old code, or fold a test-only commit whose tests need the refactored code into the commit that changes that code, then submit again.`;
      const start = (root: string, extra: Record<string, unknown> = {}) => startedRun(root, 'true', { noTestReason: 'behavior stays the same', ...extra });

      it('refuses a test-only commit after a production commit with the exact text, writes no report file, and stores after the reorder remedy it names', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        const parent = head(repo.root);
        commitFile(repo.root, 'src/a.ts', 'move a');
        const production = short(repo.root);
        commitFile(repo.root, 'test/a.test.ts', 'pin a');
        const pinA = short(repo.root);
        commitFile(repo.root, 'test/b.test.ts', 'pin b');
        const pinB = short(repo.root);
        assert.equal(await message(call, unseen, implementer), refusal([pinA, pinB], production));
        assert.equal(existsSync(file(repo.root)), false);
        // Reorder remedy: the test-only commits go before the production commit.
        git(repo.root, 'reset', '-q', '--hard', parent);
        commitFile(repo.root, 'test/a.test.ts', 'pin a');
        commitFile(repo.root, 'test/b.test.ts', 'pin b');
        commitFile(repo.root, 'src/a.ts', 'move a');
        assert.match(await call('factory_implementer_report', unseen, implementer), /Stored the report/);
      });

      it('stores after the fold remedy: the tests and the production change in one commit', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        const parent = head(repo.root);
        commitFile(repo.root, 'src/a.ts', 'move a');
        commitFile(repo.root, 'test/a.test.ts', 'pin a');
        assert.match(await message(call, unseen, implementer), /^Nothing stored\. /);
        git(repo.root, 'reset', '-q', '--soft', parent);
        git(repo.root, 'commit', '-qm', 'move a and pin a');
        assert.match(await call('factory_implementer_report', unseen, implementer), /Stored the report/);
      });

      it('names only the test-only commits after the first production commit', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        commitFile(repo.root, 'test/a.test.ts', 'pin a');
        commitFile(repo.root, 'src/a.ts', 'move a');
        const production = short(repo.root);
        commitFile(repo.root, 'src/b.ts', 'move b');
        commitFile(repo.root, 'test/b.test.ts', 'pin b');
        const late = short(repo.root);
        assert.equal(await message(call, unseen, implementer), refusal([late], production));
      });

      it('stores a test-only commit followed by a production commit', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        commitFile(repo.root, 'test/a.test.ts');
        commitFile(repo.root, 'src/a.ts');
        assert.match(await call('factory_implementer_report', unseen, implementer), /Stored the report/);
      });

      it('stores only production commits', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        commitFile(repo.root, 'src/a.ts');
        commitFile(repo.root, 'src/b.ts');
        assert.match(await call('factory_implementer_report', unseen, implementer), /Stored the report/);
      });

      it('stores one mixed commit that changes a test file and a non-test file', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        mkdirSync(join(repo.root, 'test'), { recursive: true });
        writeFileSync(join(repo.root, 'test/a.test.ts'), 'x\n');
        writeFileSync(join(repo.root, 'src.ts'), 'x\n');
        git(repo.root, 'add', '.');
        git(repo.root, 'commit', '-qm', 'mixed');
        assert.match(await call('factory_implementer_report', unseen, implementer), /Stored the report/);
      });

      it('stores a mixed commit followed by a production commit', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        mkdirSync(join(repo.root, 'test'), { recursive: true });
        writeFileSync(join(repo.root, 'test/a.test.ts'), 'x\n');
        writeFileSync(join(repo.root, 'src.ts'), 'x\n');
        git(repo.root, 'add', '.');
        git(repo.root, 'commit', '-qm', 'mixed');
        commitFile(repo.root, 'src/b.ts');
        assert.match(await call('factory_implementer_report', unseen, implementer), /Stored the report/);
      });

      it('refuses a mixed commit followed by a test-only commit', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        mkdirSync(join(repo.root, 'test'), { recursive: true });
        writeFileSync(join(repo.root, 'test/a.test.ts'), 'x\n');
        writeFileSync(join(repo.root, 'src.ts'), 'x\n');
        git(repo.root, 'add', '.');
        git(repo.root, 'commit', '-qm', 'mixed');
        const production = short(repo.root);
        commitFile(repo.root, 'test/b.test.ts', 'pin b');
        assert.equal(await message(call, unseen, implementer), refusal([short(repo.root)], production));
        assert.equal(existsSync(file(repo.root)), false);
      });

      it('lets a commit that changes no path sit between the commits without changing the outcome', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        commitFile(repo.root, 'src/a.ts', 'move a');
        const production = short(repo.root);
        git(repo.root, 'commit', '-q', '--allow-empty', '-m', 'empty');
        assert.match(await call('factory_implementer_report', unseen, implementer), /Stored the report/);
        git(repo.root, 'commit', '-q', '--allow-empty', '-m', 'empty again');
        commitFile(repo.root, 'test/a.test.ts', 'pin a');
        const pin = short(repo.root);
        rmSync(file(repo.root));
        assert.equal(await message(call, unseen, implementer), refusal([pin], production));
      });

      it('classifies a merge commit by its changes against its first parent', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        const branch = String(git(repo.root, 'rev-parse', '--abbrev-ref', 'HEAD')).trim();
        git(repo.root, 'switch', '-qc', 'side');
        commitFile(repo.root, 'test/a.test.ts', 'pin a');
        git(repo.root, 'switch', '-q', branch);
        commitFile(repo.root, 'test/c.test.ts', 'pin c');
        git(repo.root, 'merge', '-q', '--no-ff', '--no-commit', 'side');
        writeFileSync(join(repo.root, 'src.ts'), 'x\n');
        git(repo.root, 'add', '.');
        git(repo.root, 'commit', '-qm', 'merge side');
        const production = short(repo.root);
        commitFile(repo.root, 'test/b.test.ts', 'pin b');
        assert.equal(await message(call, unseen, implementer), refusal([short(repo.root)], production));
      });

      it('stores a test-only commit that follows an empty commit and no production commit', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        git(repo.root, 'commit', '-q', '--allow-empty', '-m', 'empty');
        commitFile(repo.root, 'test/a.test.ts');
        assert.match(await call('factory_implementer_report', { ...unseen, behaviors: [...unseen.behaviors, behavior] }, implementer), /Stored the report/);
      });

      it('does not refuse a resubmission: the second call is stored, replaces the first, and the reply adds no note', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        commitFile(repo.root, 'test/a.test.ts');
        commitFile(repo.root, 'src/a.ts');
        assert.match(await call('factory_implementer_report', { ...unseen, behaviors: [{ behavior: 'b1', seenRed: false, test: 't' }] }, implementer), /Stored the report/);
        commitFile(repo.root, 'test/b.test.ts', 'pin b');
        const reply = await call('factory_implementer_report', { ...unseen, behaviors: [{ behavior: 'b2', seenRed: false, test: 't' }] }, implementer);
        assert.match(reply, /Replaced the stored report/);
        assert.doesNotMatch(reply, /order|reorder|production/i);
        const stored = readFileSync(file(repo.root), 'utf8');
        assert.match(stored, /→ b2 /);
        assert.doesNotMatch(stored, /→ b1 /);
      });

      it('does not refuse a fix-mode report', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        commitFile(repo.root, 'src/a.ts');
        const sha = head(repo.root);
        commitFile(repo.root, 'test/a.test.ts');
        await withRun({ config: loadConfig(repo.root), root: repo.root }, 'demo', run => { run.slices[0]!.fixFromSha = sha; });
        assert.match(await call('factory_implementer_report', { ...unseen, fixItems: ['bug-f1: not a defect: x'] }, implementer), /Stored the report/);
      });

      it('does not refuse a slice with seams and no noTestReason whose test commit follows its production commit', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root);
        commitFile(repo.root, 'src/a.ts');
        commitFile(repo.root, 'test/a.test.ts');
        assert.match(await call('factory_implementer_report', { behaviors: [behavior], checks: [], commits: [], open: [] }, implementer), /Stored the report/);
      });

      it('does not refuse a report whose Open names NEEDS SEAM', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        commitFile(repo.root, 'src/a.ts');
        commitFile(repo.root, 'test/a.test.ts');
        assert.match(await call('factory_implementer_report', { ...unseen, open: ['NEEDS SEAM: x'] }, implementer), /Stored the report/);
      });

      it('leaves a slice whose commits all change only test files to the seen-red rule', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        commitFile(repo.root, 'test/a.test.ts');
        commitFile(repo.root, 'test/b.test.ts');
        assert.match(await message(call, unseen, implementer), /no behavior was seen red/);
        assert.match(await call('factory_implementer_report', { ...unseen, behaviors: [behavior] }, implementer), /Stored the report/);
      });

      it('gives the no-behavior refusal, not the order one, when both conditions hold', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root);
        commitFile(repo.root, 'src/a.ts');
        commitFile(repo.root, 'test/a.test.ts');
        assert.equal(
          await message(call, { ...unseen, behaviors: [] }, implementer),
          'Nothing stored. Slice 01 has test seams (cli) but the report lists no behavior. List the test that pins the code (an existing one is fine) in behaviors with seenRed false, or report NEEDS SEAM in Open.',
        );
      });

      it('gives the named-test-files refusal, not the order one, when both conditions hold', async () => {
        using repo = emptyRepo();
        const { call, implementer } = await start(repo.root, { acceptance: ['pins test/a.test.ts'] });
        commitFile(repo.root, 'src/a.ts');
        commitFile(repo.root, 'test/a.test.ts');
        assert.equal(
          await message(call, unseen, implementer),
          'Nothing stored. Slice 01 has test seams (cli) but its acceptance criteria name test files that no behavior names in its test field:\ntest/a.test.ts\nRun each one and list it in behaviors with its path in test (seenRed false for an existing test that pins the code), or report NEEDS SEAM in Open.',
        );
      });
    });

    it('stores an all-unseen-red report for a slice with a noTestReason whose commits change a test file and a non-test file', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'docs only' });
      commitFile(repo.root, 'test/a.test.ts');
      commitFile(repo.root, 'src/a.ts');
      assert.match(await call('factory_implementer_report', { behaviors: [{ behavior: 'b', seenRed: false, test: 't' }], checks: [], commits: [], open: [] }, implementer), /Stored the report/);
    });

    it('stores an all-unseen-red report for a slice with a noTestReason that has no commits past its parent', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'docs only' });
      assert.match(await call('factory_implementer_report', { behaviors: [{ behavior: 'b', seenRed: false, test: 't' }], checks: [], commits: [], open: [] }, implementer), /Stored the report/);
    });

    it('refuses a report whose commits change no test file, and keeps the earlier stored report', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      await call('factory_implementer_report', { behaviors: [], checks: [], commits: [], open: ['NEEDS SEAM: x'] }, implementer);
      const before = readFileSync(file(repo.root), 'utf8');
      commitFile(repo.root, 'src/a.ts');
      await assert.rejects(call('factory_implementer_report', { behaviors: [behavior], checks: [], commits: [], open: [] }, implementer), /change no test file.*NEEDS SEAM/);
      assert.equal(readFileSync(file(repo.root), 'utf8'), before);
    });

    it('stores a seen-red-less report with no test file change for a slice that has seams and a noTestReason', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'refactor, behavior unchanged' });
      commitFile(repo.root, 'src/a.ts');
      assert.match(await call('factory_implementer_report', { behaviors: [{ behavior: 'b', seenRed: false, test: 't' }], checks: [], commits: [], open: [] }, implementer), /Stored the report/);
    });

    it('refuses a report with no behavior for a slice that has seams and a noTestReason, and keeps the earlier stored report', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'refactor, behavior unchanged' });
      await call('factory_implementer_report', { behaviors: [], checks: [], commits: [], open: ['NEEDS SEAM: x'] }, implementer);
      const before = readFileSync(file(repo.root), 'utf8');
      commitFile(repo.root, 'src/a.ts');
      await assert.rejects(call('factory_implementer_report', { behaviors: [], checks: [], commits: [], open: [] }, implementer), (error: Error) => /lists no behavior/.test(error.message) && /pins the code.*seenRed false/.test(error.message) && !/red-first/.test(error.message));
      assert.equal(readFileSync(file(repo.root), 'utf8'), before);
    });

    it('refuses with the no-test-file message, not the seen-red one, when only a non-test file is committed and no behavior is seen red', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      commitFile(repo.root, 'src/a.ts');
      await assert.rejects(
        call('factory_implementer_report', { behaviors: [{ ...behavior, seenRed: false, red: undefined }], checks: [], commits: [], open: [] }, implementer),
        (error: Error) => /change no test file/.test(error.message) && !/no behavior was seen red/.test(error.message),
      );
      assert.equal(existsSync(file(repo.root)), false);
    });

    it('refuses with the exact full text of each of the four refusals', async () => {
      const none = { behaviors: [], checks: [], commits: [], open: [] };
      const seen = { behaviors: [{ ...behavior, seenRed: false, red: undefined }], checks: [], commits: [], open: [] };
      const redFirst = 'Commit a red-first test through one of these seams and report it in behaviors, or report NEEDS SEAM in Open.';
      const message = async (call: (name: string, args: unknown, who: never) => Promise<unknown>, args: unknown, who: unknown) => {
        try {
          await call('factory_implementer_report', args, who as never);
        } catch (error) {
          return (error as Error).message;
        }
        return 'stored';
      };
      {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root);
        assert.equal(await message(call, none, implementer), `Nothing stored. Slice 01 has test seams (cli) but the report lists no behavior. ${redFirst}`);
        const parent = String(git(repo.root, 'rev-parse', 'HEAD')).trim();
        commitFile(repo.root, 'src/a.ts');
        const refused = await message(call, { ...none, behaviors: [behavior] }, implementer);
        assert.equal(refused, `Nothing stored. Slice 01 has test seams (cli) but its commits past ${parent} change no test file. ${redFirst}`);
        commitFile(repo.root, 'test/a.test.ts');
        const refusedBuildMode = await message(call, seen, implementer);
        assert.equal(
          refusedBuildMode,
          'Nothing stored. Slice 01 has test seams (cli) but no behavior was seen red. To see a test red honestly: save the production change for that test, run `git restore --source=<slice parent> -- <file>` to restore that one file to its pre-change state, run the test, watch it fail, restore the saved change, run the test green again, and report the failing run as seenRed true with a one-line red. Do not use git stash: it can pick up or restore unrelated changes from other branches.',
        );
      }
      {
        using repo = emptyRepo();
        const { call, implementer } = await startedRun(repo.root, 'true', { noTestReason: 'refactor, behavior unchanged' });
        assert.equal(
          await message(call, none, implementer),
          'Nothing stored. Slice 01 has test seams (cli) but the report lists no behavior. List the test that pins the code (an existing one is fine) in behaviors with seenRed false, or report NEEDS SEAM in Open.',
        );
      }
    });

    it('stores the report when a commit changes a test file', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      commitFile(repo.root, 'test/a.test.ts');
      assert.match(await call('factory_implementer_report', { behaviors: [behavior], checks: [], commits: [], open: [] }, implementer), /Stored the report/);
    });

    it('stores a report with no behavior when Open names a stop report', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      for (const stop of ['NEEDS SEAM: x', 'SLICE TOO BIG: y', 'MISSING DEPENDENCY: z']) {
        assert.match(await call('factory_implementer_report', { behaviors: [], checks: [], commits: [], open: [stop] }, implementer), /Stored the report|Replaced the stored report/);
      }
    });

    it('stores an all-unseen-red report when Open names any stop report', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      commitFile(repo.root, 'test/a.test.ts');
      for (const stop of ['NEEDS SEAM: x', 'SLICE TOO BIG: y', 'MISSING DEPENDENCY: z']) {
        assert.match(await call('factory_implementer_report', { behaviors: [{ behavior: 'b', seenRed: false, test: 't' }], checks: [], commits: [], open: [stop] }, implementer), /Stored the report|Replaced the stored report/);
      }
    });

    it('stores an all-unseen-red report in fix mode', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      commitFile(repo.root, 'test/a.test.ts');
      const sha = String(git(repo.root, 'rev-parse', 'HEAD')).trim();
      await withRun({ config: loadConfig(repo.root), root: repo.root }, 'demo', run => { run.slices[0]!.fixFromSha = sha; });
      assert.match(await call('factory_implementer_report', { behaviors: [{ behavior: 'b', seenRed: false, test: 't' }], checks: [], commits: [], fixItems: ['bug-f1: not a defect: x'], open: [] }, implementer), /Stored the report/);
    });
  });

  describe('checks', () => {
    const reportFile = (root: string) => join(root, '.scratch', 'demo', 'reports', '01.md');
    const base = { behaviors: oneBehavior, commits: [], open: [] };

    it('stores the checks lines in order, after Commits and before Behaviors', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      commitFile(repo.root, 'test/work.test.ts');
      const checks = ['pnpm run typecheck → exit 0', 'sh scripts/test.sh test/report.test.ts → exit 1'];
      await call('factory_implementer_report', { ...base, checks }, implementer);
      const lines = readFileSync(reportFile(repo.root), 'utf8').split('\n');
      const at = (title: string) => lines.indexOf(`${title}:`);
      assert.deepEqual(lines.slice(at('Checks'), at('Behaviors')), ['Checks:', `- ${checks[0]}`, `- ${checks[1]}`]);
      assert.ok(at('Commits') < at('Checks'));
    });

    it('stores - none for an empty checks list', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      commitFile(repo.root, 'test/work.test.ts');
      await call('factory_implementer_report', { ...base, checks: [] }, implementer);
      assert.match(readFileSync(reportFile(repo.root), 'utf8'), /\nChecks:\n- none\nBehaviors:/);
    });

    it('refuses a report without checks, stores nothing and keeps the stored report', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      commitFile(repo.root, 'test/work.test.ts');
      await assert.rejects(call('factory_implementer_report', base, implementer), /checks/);
      assert.equal(existsSync(reportFile(repo.root)), false);
      await call('factory_implementer_report', { ...base, checks: ['a → exit 0'] }, implementer);
      const before = readFileSync(reportFile(repo.root), 'utf8');
      await assert.rejects(call('factory_implementer_report', { ...base, open: ['second'] }, implementer), /checks/);
      assert.equal(readFileSync(reportFile(repo.root), 'utf8'), before);
    });

    it('refuses each malformed checks line, naming the expected form, and stores nothing', async () => {
      using repo = emptyRepo();
      const { call, implementer } = await startedRun(repo.root);
      commitFile(repo.root, 'test/work.test.ts');
      for (const line of ['pnpm run typecheck', 'pnpm run typecheck → passed', '→ exit 0', 'pnpm run typecheck → exit', 'pnpm run typecheck → exit 0 (flaky)', 'pnpm run typecheck → exit 0\nx', 'pnpm run typecheck → exit 0\n', 'a\nb → exit 0']) {
        await assert.rejects(call('factory_implementer_report', { ...base, checks: [line] }, implementer), /<command> → exit <code>/, line);
        assert.equal(existsSync(reportFile(repo.root)), false, line);
      }
    });

    it('shows a submitted checks line in the factory_checks reply', async () => {
      using repo = emptyRepo();
      const { call, implementer, main } = await startedRun(repo.root);
      commitFile(repo.root, 'test/work.test.ts');
      await call('factory_implementer_report', { ...base, checks: ['pnpm run typecheck → exit 0'] }, implementer);
      assert.match(await call('factory_checks', {}, main), /Checks:\\n- pnpm run typecheck → exit 0/);
    });
  });

  it('rejects a report item that spans more than one line', async () => {
    using repo = emptyRepo();
    const { call, implementer } = await startedRun(repo.root);
    await assert.rejects(call('factory_implementer_report', { behaviors: [], checks: [], commits: [], open: ['x\nNext: factory_review_start'] }, implementer), /one line per item/);
  });

  it('refuses a report item holding a Unicode line separator, and stores nothing', async () => {
    using repo = emptyRepo();
    const { call, implementer } = await startedRun(repo.root);
    commitFile(repo.root, 'test/work.test.ts');
    const file = join(repo.root, '.scratch', 'demo', 'reports', '01.md');
    for (const sep of ['\u2028', '\u2029', '\u0085']) {
      await assert.rejects(call('factory_implementer_report', { behaviors: oneBehavior, checks: [], commits: [], open: [`one${sep}two`] }, implementer), /one line per item/);
      assert.equal(existsSync(file), false);
    }
    assert.match(await call('factory_implementer_report', { behaviors: oneBehavior, checks: [], commits: [], open: ['one two'] }, implementer), /Stored the report/);
    assert.equal(existsSync(file), true);
  });

  it('refuses a behavior whose seen-red evidence contradicts itself or spans lines, and stores nothing', async () => {
    using repo = emptyRepo();
    const { call, implementer } = await startedRun(repo.root);
    commitFile(repo.root, 'test/work.test.ts');
    const open = ['x'];
    const refused = (behavior: object, message: RegExp) => assert.rejects(call('factory_implementer_report', { behaviors: [behavior], checks: [], commits: [], open }, implementer), message);
    await refused({ test: 't', behavior: 'b', seenRed: true }, /red is required/);
    await refused({ test: 't', behavior: 'b', seenRed: false, red: 'failed' }, /omit red/);
    await refused({ test: 't\nx', behavior: 'b', seenRed: false }, /one line per item/);
    await refused({ test: 't', behavior: 'b\nx', seenRed: false }, /one line per item/);
    await refused({ test: 't', behavior: 'b', seenRed: true, red: 'a\nb' }, /one line per item/);
    assert.match(await call('factory_implementer_report', { behaviors: [{ test: 't', behavior: 'b', seenRed: true, red: 'failed' }], checks: [], commits: [], open }, implementer), /Stored the report/);
  });

  it('stores each behavior on one line with its seen-red evidence', async () => {
    using repo = emptyRepo();
    const { call, implementer } = await startedRun(repo.root);
    commitFile(repo.root, 'test/work.test.ts');
    const behaviors = [
      { test: 'a', behavior: 'does a', seenRed: true, red: 'a threw' },
      { test: 'b', behavior: 'does b', seenRed: false },
    ];
    await call('factory_implementer_report', { behaviors, checks: [], commits: [], open: [] }, implementer);
    const stored = readFileSync(join(repo.root, '.scratch', 'demo', 'reports', '01.md'), 'utf8');
    assert.match(stored, /Behaviors:\n- a → does a \(seen red: yes — a threw\)\n- b → does b \(seen red: no\)\nOpen:/);
  });

  it('names the report file in the factory_next reply, so the orchestrator can read it without running checks', async () => {
    using repo = emptyRepo();
    const { next } = await startedRun(repo.root);
    assert.match(next, /Implementer report file: \S+\/\.scratch\/demo\/reports\/01\.md/);
    assert.match(next, /Spawn factory-implementer for slice 01/);
    assert.ok(next.includes(', then read its report file (reports/01.md in the run directory) and handle any stop report or shared-helper question in its Open list (skill://software-factory section 4 step 2), then call factory_checks.'), next);
  });

  it('tells the implementer in the ticket that a seam file is a location hint, only for a slice with seams', async () => {
    using withSeams = emptyRepo();
    const seamed = await startedRun(withSeams.root);
    const ticket = readFileSync(/Ticket: ([^\\]+)/.exec(seamed.next)?.[1] ?? '', 'utf8');
    assert.match(ticket, /## Test seams \(agreed at plan approval\)\n\n- cli\n\nEach seam is the public interface the tests go through\. A file named in a seam is a location hint: where that interface lived at plan time\. When this slice moves the interface, test it at its new place and keep no re-export only to match the seam\./);
    using without = emptyRepo();
    const bare = await startedRun(without.root, 'true', { noTestReason: 'docs only', seams: [] });
    const bareTicket = readFileSync(/Ticket: ([^\\]+)/.exec(bare.next)?.[1] ?? '', 'utf8');
    assert.match(bareTicket, /## Test seams \(agreed at plan approval\)\n\nNone\. Reason: docs only\n\n## Checks/);
    assert.doesNotMatch(bareTicket, /location hint/);
  });

  it('shows the noTestReason and the pinning sentence in the ticket of a seamed slice that has one', async () => {
    using repo = emptyRepo();
    const refactor = await startedRun(repo.root, 'true', { noTestReason: 'behavior stays the same' });
    const ticket = readFileSync(/Ticket: ([^\\]+)/.exec(refactor.next)?.[1] ?? '', 'utf8');
    assert.match(ticket, /no re-export only to match the seam\.\n\nNo test needs to go red first: behavior stays the same\. Tests on this slice pin the existing behavior: write them on the old code first, see them green, commit them in a commit that changes only test files before the commit that changes the production code, keep them green, and report them with seenRed false\. An existing test that already pins the code needs no new test file and no new commit: list it as a behavior with seenRed false\. Exception: when this slice's commits change only test files \(for example a slice that strengthens a test's assertion\), factory_implementer_report refuses a report with no behavior seen red: temporarily weaken the code or input the test covers, save the change, run `git restore --source=<slice parent> -- <file>` to restore that one file, run the test, watch it fail, restore the saved change, run the test green again, and report that failing run as seenRed true with a one-line red\. A run that fails only because the test's own expected value was changed does not count\. Name each test file the acceptance criteria name by its path in the test field of a behavior \(one test field may list several paths, for example 'test\/a\.test\.ts, test\/b\.test\.ts'\): factory_implementer_report refuses a report that leaves one out, unless Open names a stop report\.\n\n## Checks/);
    using plain = emptyRepo();
    const normal = await startedRun(plain.root);
    const normalTicket = readFileSync(/Ticket: ([^\\]+)/.exec(normal.next)?.[1] ?? '', 'utf8');
    assert.doesNotMatch(normalTicket, /seenRed false|No test needs to go red|change only test files|no new commit|before the commit that changes the production code/);
  });

  it('renders one period after a noTestReason that already ends with a period', async () => {
    using repo = emptyRepo();
    const refactor = await startedRun(repo.root, 'true', { noTestReason: 'Behavior stays the same.' });
    const ticket = readFileSync(/Ticket: ([^\\]+)/.exec(refactor.next)?.[1] ?? '', 'utf8');
    assert.match(ticket, /\n\nNo test needs to go red first: Behavior stays the same\. Tests on this slice pin the existing behavior: write them on the old code first, see them green, commit them in a commit that changes only test files before the commit that changes the production code, keep them green, and report them with seenRed false\. An existing test that already pins the code needs no new test file and no new commit: list it as a behavior with seenRed false\. Exception: when this slice's commits change only test files \(for example a slice that strengthens a test's assertion\), factory_implementer_report refuses a report with no behavior seen red: temporarily weaken the code or input the test covers, save the change, run `git restore --source=<slice parent> -- <file>` to restore that one file, run the test, watch it fail, restore the saved change, run the test green again, and report that failing run as seenRed true with a one-line red\. A run that fails only because the test's own expected value was changed does not count\. Name each test file the acceptance criteria name by its path in the test field of a behavior \(one test field may list several paths, for example 'test\/a\.test\.ts, test\/b\.test\.ts'\): factory_implementer_report refuses a report that leaves one out, unless Open names a stop report\.\n\n## Checks/);
  });

  it('says in the factory_next reply that factory_checks runs the full checks and the implementer runs only what it touched', async () => {
    using repo = emptyRepo();
    const { next } = await startedRun(repo.root);
    assert.match(next, /Checks that factory_checks runs in full after the implementer commits \(the implementer runs only the typecheck, the test files it touched, and the test files that assert on output it changed, and the test files the repository names for its kind of change\): true\\n/);
    const ticket = readFileSync(/Ticket: ([^\\]+)/.exec(next)?.[1] ?? '', 'utf8');
    assert.match(ticket, /## Checks\n\nfactory_checks runs these in full after the implementer commits; the implementer runs only the typecheck, the test files it touched, and the test files that assert on output it changed, and the test files the repository names for its kind of change\.\n\n- true\n/);
  });

  it('tells the orchestrator to run every reviewer and then the validator in one eval step', async () => {
    using repo = emptyRepo();
    const { root } = repo;
    const { call, implementer, main } = await startedRun(root);
    commitFile(root, 'test/work.test.ts');
    await call('factory_implementer_report', { behaviors: oneBehavior, checks: [], commits: [], open: [] }, implementer);
    await call('factory_checks', {}, main);
    const reply = await call('factory_review_start', { skip: [] }, main);
    assert.match(reply, /in one eval step/);
    assert.match(reply, /wait for every reviewer, then spawn one factory-review-validator/);
  });

  describe('first attempt output of flaky checks in the factory_checks reply', () => {
    const flakyCheck = (dir: string) => `if [ -f '${dir}/seen' ]; then exit 0; fi; touch '${dir}/seen'; echo first-out; exit 1`;

    it('names the first attempt log of a flaky check on a passing reply', async () => {
      using repo = emptyRepo();
      using counter = tempDir('factory-flaky-reply-');
      const { call, main } = await startedRun(repo.root, flakyCheck(counter.root));
      commitFile(repo.root, 'work.txt');
      const reply = await call('factory_checks', {}, main);
      assert.match(reply, /All checks passed/);
      const log = join(runDir({ config: loadConfig(repo.root), root: repo.root }, 'demo'), 'checks', '01-f0-check1-attempt1.log');
      assert.ok(existsSync(log));
      assert.ok(reply.includes(`First attempt output of flaky checks:\\n- ${log}`), reply);
    });

    it('has no such line when no check was flaky', async () => {
      using repo = emptyRepo();
      const { call, main } = await startedRun(repo.root);
      commitFile(repo.root, 'work.txt');
      const reply = await call('factory_checks', {}, main);
      assert.match(reply, /All checks passed/);
      assert.doesNotMatch(reply, /First attempt output of flaky checks/);
    });
  });

  describe('failed test files outside the diff in the factory_checks reply', () => {
    it('lists them under the failed command in the Checks failed reply', async () => {
      using repo = emptyRepo();
      const { call, main } = await startedRun(repo.root, "printf 'FAIL work.txt\\nFAIL other.test.ts\\n'; exit 1");
      writeFileSync(join(repo.root, 'work.txt'), 'x\n');
      git(repo.root, 'add', '.');
      git(repo.root, 'commit', '-qm', 'work');
      const failed = await call('factory_checks', {}, main);
      assert.match(failed, /Failed test files the slice diff does not change:\\n- other\.test\.ts\\n/);
      assert.doesNotMatch(failed, /- work\.txt/);
    });
  });

  describe('host load in the factory_checks reply', () => {
    it('lists the Host lines of a failed check under its command, after the summary, and none on a passing reply', async () => {
      using repo = emptyRepo();
      const { call, main } = await startedRun(repo.root, 'false');
      writeFileSync(join(repo.root, 'work.txt'), 'x\n');
      git(repo.root, 'add', '.');
      git(repo.root, 'commit', '-qm', 'work');
      const failed = await call('factory_checks', {}, main);
      const host = (label: string) => `Host \\(${label} run\\): 1-minute load average \\d+\\.\\d\\d at start, \\d+\\.\\d\\d at end, \\d+ CPUs; host CPU busy \\d+% over \\d+ms wall time`;
      assert.match(failed, new RegExp(`Checks failed\\.\\\\nfalse: failed \\(exit 1\\) in \\d+ms on rerun[^\\\\]*\\\\nHost load of each failed check:\\\\n- false\\\\n${host('first')}\\\\n${host('deciding')}\\\\n`));

      using ok = emptyRepo();
      const passing = await startedRun(ok.root);
      writeFileSync(join(ok.root, 'work.txt'), 'x\n');
      git(ok.root, 'add', '.');
      git(ok.root, 'commit', '-qm', 'work');
      assert.doesNotMatch(await passing.call('factory_checks', {}, passing.main), /Host/);
    });
  });

  describe('flagged files in the factory_checks reply', () => {
    /** Commits `names` as tracked files, then flags each with `flag` (a `git update-index` option). */
    const trackFlagged = (root: string, names: string[], flag: string) => {
      for (const name of names) writeFileSync(join(root, name), 'x\n');
      git(root, 'add', '.');
      git(root, 'commit', '-qm', 'work');
      git(root, 'update-index', flag, ...names);
    };

    it('names a skip-worktree file and its flag on a passing reply and on a reply that reuses standing results', async () => {
      using repo = emptyRepo();
      const { call, main } = await startedRun(repo.root);
      trackFlagged(repo.root, ['local.txt'], '--skip-worktree');
      const first = await call('factory_checks', {}, main);
      assert.match(first, /All checks passed/);
      assert.match(first, /skip-worktree: local\.txt/);
      assert.match(first, /differ from the committed one/);
      const again = await call('factory_checks', {}, main);
      assert.match(again, /reusing their results/);
      assert.match(again, /skip-worktree: local\.txt/);
    });

    it('names an assume-unchanged file with its flag on a failing reply', async () => {
      using repo = emptyRepo();
      const { call, main } = await startedRun(repo.root, 'false');
      trackFlagged(repo.root, ['local.txt'], '--assume-unchanged');
      const reply = await call('factory_checks', {}, main);
      assert.match(reply, /Checks failed/);
      assert.match(reply, /assume-unchanged: local\.txt/);
    });

    it('names both flags for a file that is skip-worktree and assume-unchanged', async () => {
      using repo = emptyRepo();
      const { call, main } = await startedRun(repo.root);
      trackFlagged(repo.root, ['local.txt'], '--skip-worktree');
      git(repo.root, 'update-index', '--assume-unchanged', 'local.txt');
      const reply = await call('factory_checks', {}, main);
      assert.match(reply, /skip-worktree, assume-unchanged: local\.txt/);
    });

    it('adds no flagged-files section when no file is flagged', async () => {
      using repo = emptyRepo();
      const { call, main } = await startedRun(repo.root);
      writeFileSync(join(repo.root, 'work.txt'), 'x\n');
      git(repo.root, 'add', '.');
      git(repo.root, 'commit', '-qm', 'work');
      const reply = await call('factory_checks', {}, main);
      assert.match(reply, /All checks passed/);
      assert.doesNotMatch(reply, /skip-worktree|assume-unchanged/);
    });

    it('lists 20 flagged files and states how many more are flagged', async () => {
      using repo = emptyRepo();
      const { call, main } = await startedRun(repo.root);
      const names = Array.from({ length: 23 }, (_, i) => `f${String(i).padStart(2, '0')}.txt`);
      trackFlagged(repo.root, names, '--skip-worktree');
      const reply = await call('factory_checks', {}, main);
      assert.equal(reply.match(/skip-worktree: f\d\d\.txt/g)?.length, 20);
      assert.match(reply, /and 3 more/);
    });
  });

  describe('checks the slice adds to factory.json in the factory_checks reply', () => {
    const commitConfig = (root: string, content: string) => {
      mkdirSync(join(root, '.omp'), { recursive: true });
      writeFileSync(join(root, '.omp', 'factory.json'), content);
      git(root, 'add', '.');
      git(root, 'commit', '-qm', 'config');
    };

    it('names a committed check the frozen checks lack on a passing and a failing reply, and does not run it', async () => {
      using repo = emptyRepo();
      const { call, main } = await startedRun(repo.root);
      commitConfig(repo.root, JSON.stringify({ checks: ['true', 'touch ran-new.txt'] }));
      const passed = await call('factory_checks', {}, main);
      assert.match(passed, /All checks passed/);
      assert.match(passed, /does not run them:\\n- touch ran-new\.txt/);
      assert.doesNotMatch(passed, /- true\\n/);
      assert.equal(existsSync(join(repo.root, 'ran-new.txt')), false);

      using failing = emptyRepo();
      const second = await startedRun(failing.root, 'false');
      commitConfig(failing.root, JSON.stringify({ checks: ['false', 'echo extra'] }));
      const failed = await second.call('factory_checks', {}, second.main);
      assert.match(failed, /Checks failed/);
      assert.match(failed, /does not run them:\\n- echo extra/);
    });

    it('adds no section when the committed config adds no check, is absent, or is invalid', async () => {
      const cases = [JSON.stringify({ checks: ['true'] }), JSON.stringify({ checks: ['true '] }), undefined, '{not json', JSON.stringify({ checks: [] }), JSON.stringify({ checks: ['true', '   '] }), JSON.stringify({ checks: ['true', 'echo extra'], models: 5 })];
      for (const content of cases) {
        using repo = emptyRepo();
        const { call, main } = await startedRun(repo.root);
        if (content === undefined) {
          writeFileSync(join(repo.root, 'work.txt'), 'x\n');
          git(repo.root, 'add', '.');
          git(repo.root, 'commit', '-qm', 'work');
        } else commitConfig(repo.root, content);
        const reply = await call('factory_checks', {}, main);
        assert.match(reply, /All checks passed/, String(content));
        assert.doesNotMatch(reply, /does not run them/, String(content));
      }
    });

    it('lists a repeated committed check once', async () => {
      using repo = emptyRepo();
      const { call, main } = await startedRun(repo.root);
      commitConfig(repo.root, JSON.stringify({ checks: ['true', 'echo extra', 'echo extra '] }));
      const reply = await call('factory_checks', {}, main);
      assert.match(reply, /does not run them:\\n- echo extra\\nChanged files/);
    });
  });

  it('does not count stops after an ask toward the auto-pause and restarts the count', async () => {
    using repo = emptyRepo();
    const { handlers, main } = await startedRun(repo.root);
    const ask = [{ role: 'assistant', content: [{ type: 'toolCall', id: '1', name: 'ask', arguments: {} }] }, { role: 'toolResult', toolCallId: '1', toolName: 'ask', content: [] }];
    const stop = (messages: unknown[]) => handlers.get('session_stop')?.({ session_id: 'session', messages, type: 'session_stop' }, main);
    const decisions = async (n: number, messages: unknown[]) => {
      const out: unknown[] = [];
      for (let i = 0; i < n; i += 1) out.push(((await stop(messages)) as { decision?: string } | undefined)?.decision);
      return out;
    };
    assert.deepEqual(await decisions(MAX_IDLE_STOP_ATTEMPTS - 1, []), Array(MAX_IDLE_STOP_ATTEMPTS - 1).fill('block'));
    for (let i = 0; i < MAX_IDLE_STOP_ATTEMPTS + 2; i += 1) assert.equal(await stop(ask), undefined);
    assert.deepEqual(await decisions(MAX_IDLE_STOP_ATTEMPTS, []), [...Array(MAX_IDLE_STOP_ATTEMPTS - 1).fill('block'), undefined]);
  });

  describe('stop gate pause event', () => {
    const pauseDetail = async (messages: unknown[], headless = false) => {
      using repo = emptyRepo();
      const { call, handlers, main } = await startedRun(repo.root);
      if (headless) await withRun({ config: loadConfig(repo.root), root: repo.root }, 'demo', run => { run.mode = 'headless'; });
      for (let i = 0; i < MAX_IDLE_STOP_ATTEMPTS; i += 1) await handlers.get('session_stop')?.({ session_id: 'session', messages, type: 'session_stop' }, main);
      const status = JSON.parse(await call('factory_status', {}, main)) as { content: { text: string }[] };
      return /no progress after \d+ stop attempts[^"]*/.exec(status.content[0]?.text ?? '')?.[0];
    };

    it('records the latest tool call name and the collapsed, cut last assistant text', async () => {
      const long = `first   line\n\nsecond ${'x'.repeat(300)}`;
      const messages = [
        { role: 'assistant', content: [{ type: 'toolCall', id: '1', name: 'bash', arguments: {} }] },
        { role: 'toolResult', toolCallId: '1', toolName: 'bash', content: [] },
        { role: 'assistant', content: [{ type: 'text', text: long }] },
      ];
      const detail = await pauseDetail(messages);
      const snippet = `first line second ${'x'.repeat(200)}`.slice(0, 200);
      assert.equal(detail, `no progress after ${MAX_IDLE_STOP_ATTEMPTS} stop attempts; latest tool: bash; last assistant text: ${snippet}`);
    });

    it('names the newer tool call and newer assistant text, not the older ones', async () => {
      const messages = [
        { role: 'assistant', content: [{ type: 'toolCall', id: '1', name: 'read', arguments: {} }] },
        { role: 'toolResult', toolCallId: '1', toolName: 'read', content: [] },
        { role: 'assistant', content: [{ type: 'text', text: 'older words' }] },
        { role: 'assistant', content: [{ type: 'toolCall', id: '2', name: 'bash', arguments: {} }] },
        { role: 'toolResult', toolCallId: '2', toolName: 'bash', content: [] },
        { role: 'assistant', content: [{ type: 'text', text: 'newer words' }] },
      ];
      const detail = await pauseDetail(messages);
      assert.equal(detail, `no progress after ${MAX_IDLE_STOP_ATTEMPTS} stop attempts; latest tool: bash; last assistant text: newer words`);
    });

    it('says none when the session has no tool call and no assistant text, and still pauses', async () => {
      assert.equal(await pauseDetail([]), `no progress after ${MAX_IDLE_STOP_ATTEMPTS} stop attempts; latest tool: none; last assistant text: none`);
    });

    it('names the last toolCall part of a message that holds several, in both orders', async () => {
      assert.match((await pauseDetail(multiCallMessage('ask', 'bash'))) ?? '', /latest tool: bash;/);
      assert.match((await pauseDetail(multiCallMessage('bash', 'ask'), true)) ?? '', /latest tool: ask;/);
      assert.match((await pauseDetail(multiCallMessage('ask', 'bash'), true)) ?? '', /latest tool: bash;/);
    });
  });

  describe('stop gate pause after a provider error', () => {
    const pauseAfter = async (messages: unknown[], headless = false) => {
      using repo = emptyRepo();
      const notices: [string, unknown][] = [];
      const started = await startedRun(repo.root);
      const main = { ...started.main, ui: { ...started.main.ui, notify: (message: string, level?: unknown) => notices.push([message, level]) } };
      if (headless) await withRun({ config: loadConfig(repo.root), root: repo.root }, 'demo', run => { run.mode = 'headless'; });
      const decisions: unknown[] = [];
      for (let i = 0; i < MAX_IDLE_STOP_ATTEMPTS; i += 1) decisions.push(((await started.handlers.get('session_stop')?.({ session_id: 'session', messages, type: 'session_stop' }, main)) as { decision?: string } | undefined)?.decision);
      const status = JSON.parse(await started.call('factory_status', {}, main)) as { content: { text: string }[] };
      const detail = /(?:provider error|no progress) after \d+ stop attempts[^"]*/.exec(status.content[0]?.text ?? '')?.[0];
      return { decisions, detail, notices };
    };
    const failed = (errorMessage?: string) => [{ role: 'assistant', content: [{ type: 'text', text: 'working' }], stopReason: 'error', ...(errorMessage === undefined ? {} : { errorMessage }) }];
    const tail = 'latest tool: none; last assistant text: working';

    it('names the provider error, keeps the stop timing, and notifies', async () => {
      const { decisions, detail, notices } = await pauseAfter(failed('The AWS SSO token has expired'));
      assert.equal(detail, `provider error after ${MAX_IDLE_STOP_ATTEMPTS} stop attempts: The AWS SSO token has expired; ${tail}`);
      assert.deepEqual(decisions, [...Array(MAX_IDLE_STOP_ATTEMPTS - 1).fill('block'), undefined]);
      assert.deepEqual(notices, [['Software factory paused "demo": provider error: The AWS SSO token has expired. /factory resume demo continues.', 'warning']]);
    });

    it('behaves the same in a headless run', async () => {
      assert.equal((await pauseAfter(failed('boom'), true)).detail, `provider error after ${MAX_IDLE_STOP_ATTEMPTS} stop attempts: boom; ${tail}`);
    });

    it('redacts and clips the error text to one line', async () => {
      assert.equal((await pauseAfter(failed('denied Bearer abc123'))).detail, `provider error after ${MAX_IDLE_STOP_ATTEMPTS} stop attempts: denied Bearer <REDACTED>; ${tail}`);
      const long = `line one\n\n${'y'.repeat(400)}`;
      const expected = `line one ${'y'.repeat(400)}`.slice(0, 300);
      assert.equal((await pauseAfter(failed(long))).detail, `provider error after ${MAX_IDLE_STOP_ATTEMPTS} stop attempts: ${expected}…; ${tail}`);
    });

    it('says no error message when the message is absent or blank', async () => {
      const want = `provider error after ${MAX_IDLE_STOP_ATTEMPTS} stop attempts: no error message; ${tail}`;
      assert.equal((await pauseAfter(failed())).detail, want);
      assert.equal((await pauseAfter(failed('  \n '))).detail, want);
    });

    it('counts only the latest assistant message', async () => {
      for (const stopReason of ['stop', 'aborted']) {
        const messages = [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'old' }, { role: 'assistant', content: [{ type: 'text', text: 'working' }], stopReason }];
        const { detail, notices } = await pauseAfter(messages);
        assert.equal(detail, `no progress after ${MAX_IDLE_STOP_ATTEMPTS} stop attempts; ${tail}`);
        assert.deepEqual(notices, [['Software factory paused "demo": no progress. /factory resume demo continues.', 'warning']]);
      }
    });
  });

  describe('stop gate, guard for existing behavior', () => {
    it('keeps the owner idle count when another session stops in between', async () => {
      using repo = emptyRepo();
      const { handlers, main } = await startedRun(repo.root);
      const stop = (sessionId: string) => handlers.get('session_stop')?.({ session_id: sessionId, messages: [], type: 'session_stop' }, main);
      const actions: unknown[] = [];
      for (let i = 0; i < MAX_IDLE_STOP_ATTEMPTS; i += 1) {
        actions.push(((await stop('session')) as { decision?: string } | undefined)?.decision);
        assert.equal(await stop('other'), undefined);
      }
      assert.deepEqual(actions, [...Array(MAX_IDLE_STOP_ATTEMPTS - 1).fill('block'), undefined]);
    });
  });
});

describe('first-run checks dialog', () => {
  const start = (root: string, answers: (string | undefined)[]) => {
    const caller = {
      ...ctx('main', 'main'),
      cwd: root,
      hasUI: true,
      sessionManager: { getSessionId: () => 'session' },
      ui: { editor: async () => answers.shift(), notify() {} },
    };
    const params = { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } };
    return load().get('factory_start')?.execute('id', params, undefined, undefined, caller) ?? Promise.reject(new Error('no tool'));
  };

  it('asks again after an empty submission and starts the run with the typed checks', async () => {
    using repo = emptyRepo();
    const reply = JSON.stringify(await start(repo.root, ['', 'make test']));
    assert.match(reply, /Run \\"demo\\" is intake\. Mode: interactive\. Checks: make test\./);
  });

  it('rejects when the user cancels the dialog', async () => {
    using repo = emptyRepo();
    await assert.rejects(start(repo.root, [undefined]), /cancelled the checks dialog/);
  });

  it('points the new-run and resume Next line and factory_status at issue.md instead of gh', async () => {
    using repo = emptyRepo();
    const main = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, editor: async () => 'make test', notify() {} } };
    const tools = load();
    const run = async (name: string, params: unknown) => (await tools.get(name)?.execute('id', params, undefined, undefined, main) as { content: { text: string }[] }).content[0]?.text ?? '';
    const nextOf = (text: string) => /^Next: (.*)$/m.exec(text)?.[1];
    const fresh = nextOf(await run('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } }));
    assert.match(fresh ?? '', /issue\.md in the run directory.*do not fetch the issue again with gh/);
    assert.equal(nextOf(await run('factory_start', { resume: 'demo' })), fresh);
    const status: { nextAction: string } = JSON.parse(await run('factory_status', {}));
    assert.equal(status.nextAction, fresh);
  });
});

const CHECKS_OK = { '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: ['test -f ok'] }) };

/** Drives a run of `titles` slices in the repo at `root` through the loaded tools until its first slice has committed `ok`. `confirms` records each confirm dialog's message. */
async function sliceAtCommit(root: string, titles = ['Feature']) {
  const confirms: string[] = [];
  const confirm = async (_title: string, message: string) => {
    confirms.push(message);
    return true;
  };
  const caller = { ...ctx('main', 'main'), cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm, notify() {} } };
  const tools = load();
  const call = (name: string, params: unknown) => tools.get(name)?.execute('id', params, undefined, undefined, caller) ?? Promise.reject(new Error('no tool'));
  await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
  const ws = { config: loadConfig(root), root };
  const inputs = titles.map((title, index) => ({ acceptance: ['works'], blockedBy: titles.slice(0, index), estimateTokens: 500, seams: ['cli'], title, whatToBuild: title }));
  await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, inputs)));
  await withRun(ws, 'demo', run => nextSlice(ws, run));
  writeFileSync(join(root, 'ok'), 'x\n');
  sh(root, 'add', 'ok');
  sh(root, 'commit', '-qm', 'add ok');
  return { call, confirms, ws };
}

const BUILT_BY_SECOND = 'Built by slice 02 (Second): this slice need not build it; report only code that contradicts it.';

describe('factory_decide', () => {
  it('tells the orchestrator in its Next line to stop the discarded review, then call factory_review_start', async () => {
    using repo = tempRepo('factory-decide-', CHECKS_OK);
    const { call, ws } = await sliceAtCommit(repo.root);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));

    const reply = (await call('factory_decide', { decisions: ['Late decision.'] })) as { content: { text: string }[] };
    const next = reply.content[0]?.text.split('\n').find(line => line.startsWith('Next: '));
    assert.match(next ?? '', new RegExp(`^Next: Stop the running reviewers and validator of review ${reviewId}; their submissions are refused\\. .*factory_review_start`));
  });

  it('stores a decision on the slice that builds it, marks it in earlier tickets and review data, and shows the owner in the confirm dialog', async () => {
    using repo = tempRepo('factory-decide-owner-', CHECKS_OK);
    const { call, confirms, ws } = await sliceAtCommit(repo.root, ['First', 'Second']);

    await call('factory_decide', { decisions: ['Plain decision.', { slice: '02', text: 'Second builds the export.' }] });
    const run = readRun(ws, 'demo');
    assert.deepEqual(run.decisions, [{ author: 'user', text: 'Plain decision.' }, { author: 'user', text: 'Second builds the export.' }]);
    assert.deepEqual(run.slices.map(item => item.ownsDecisions), [[], [2]]);
    assert.match(confirms.at(-1) ?? '', /^- Plain decision\.\n- Second builds the export\. \(built by slice 02 \(Second\)\)$/);
    assert.equal(run.events.at(-1)?.detail, 'Plain decision.; Second builds the export. (built by slice 02 (Second))');
    const ticket = (index: number) => readFileSync(ticketPath(ws, 'demo', run.slices[index] ?? assert.fail('no slice')), 'utf8');
    assert.match(ticket(0), new RegExp(`\\n1\\. Plain decision\\.\\n2\\. Second builds the export\\. ${BUILT_BY_SECOND.replace(/[.()]/g, '\\$&')}\\n`));
    assert.match(ticket(1), /\n1\. Plain decision\.\n2\. Second builds the export\. Built by this slice\.\n/);

    await withRun(ws, 'demo', run => runChecks(ws, run));
    const opened = await withRun(ws, 'demo', run => startReview(ws, run));
    const first = readFileSync(opened.dataFile, 'utf8');
    await review(ws, opened.reviewId, []);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    assert.ok(first.includes(`\n2. Second builds the export. ${BUILT_BY_SECOND}\n`));
    assert.ok(!first.includes('Built by this slice.'));

    await withRun(ws, 'demo', run => completeSlice(ws, run));
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    commit(ws, 'two');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { dataFile } = await withRun(ws, 'demo', run => startReview(ws, run));
    assert.ok(readFileSync(dataFile, 'utf8').includes('\n2. Second builds the export. Built by this slice.\n'));
  });

  it('lists a decision recorded for a slice as an acceptance line in its ticket and in the review data ticket copy', async () => {
    using repo = tempRepo('factory-decide-accept-', CHECKS_OK);
    const { call, ws } = await sliceAtCommit(repo.root, ['First', 'Second']);
    await call('factory_decide', { decisions: [{ slice: '01', text: 'It does not refuse X.' }] });
    const accept = '- [ ] Decision 1, built by this slice: give each case it names its own test through the seams, including each case it says a rule does not apply to (for example "does not refuse X"). The test reaches that case and asserts its outcome; a test of an exempt case goes red against the rule before the exemption is built. A case about prose is checked by review, not by a test. The decision: It does not refuse X.';
    const run = readRun(ws, 'demo');
    const ticket = readFileSync(ticketPath(ws, 'demo', run.slices[0] ?? assert.fail('no slice')), 'utf8');
    assert.ok(ticket.includes(`\n${accept}\n`), ticket);
    assert.equal(ticket.split('## For the advisor').length, 2);

    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { dataFile } = await withRun(ws, 'demo', run => startReview(ws, run));
    const data = readFileSync(dataFile, 'utf8');
    assert.ok(data.indexOf(accept) > data.indexOf('## Acceptance criteria'), data);
    assert.ok(data.indexOf(accept) < data.indexOf('## Decisions the user already made'), data);
  });

  it('lists the decisions each slice builds in the plan approval and split dialogs', async () => {
    using repo = tempRepo('factory-plan-owners-', CHECKS_OK);
    const { root } = repo;
    const confirms: string[] = [];
    const confirm = async (_title: string, message: string) => {
      confirms.push(message);
      return true;
    };
    const caller = { ...ctx('main', 'main'), cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm, notify() {} } };
    const tools = load();
    const call = (name: string, params: unknown) => tools.get(name)?.execute('id', params, undefined, undefined, caller) ?? Promise.reject(new Error('no tool'));
    await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
    const ws = { config: loadConfig(root), root };
    await call('factory_decide', { decisions: ['Plain decision.', 'Big builds the export.'] });
    const input = (title: string, blockedBy: string[] = []) => ({ acceptance: ['works'], blockedBy, estimateTokens: 500, seams: ['cli'], title, whatToBuild: title });
    await call('factory_plan', { baseRef: 'main', slices: [{ ...input('Big'), ownsDecisions: [2] }, input('After', ['Big'])], trunk: 'main' });
    assert.match(confirms.at(-1) ?? '', /01\. Big\n[^]*\n {3}builds decisions: 2\n {3}~500 tokens\n02\. After\n(?![^]*builds decisions)/);
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    // The factory_reslice schema has no ownsDecisions, so a child's claim is dropped rather than stored.
    await call('factory_reslice', { slices: [{ ...input('Part one'), ownsDecisions: [1] }, input('Part two', ['Part one'])] });
    assert.match(confirms.at(-1) ?? '', /^01\. Part one\n(?:(?!builds decisions)[^])*02\. Part two\n[^]*\n {3}builds decisions: 2\n {3}~500 tokens\n03\. After\n/);
    assert.deepEqual(readRun(ws, 'demo').slices.map(item => item.ownsDecisions), [[], [2], []]);
    const parameters = tools.get('factory_reslice')?.parameters as { properties: { slices: { items: { properties: Record<string, unknown> } } } };
    assert.ok(!('ownsDecisions' in parameters.properties.slices.items.properties));
    assert.ok('title' in parameters.properties.slices.items.properties);
  });

  it('refuses a decision naming a done or unknown slice before the confirm dialog, and records nothing', async () => {
    using repo = tempRepo('factory-decide-refuse-', CHECKS_OK);
    const { call, confirms, ws } = await sliceAtCommit(repo.root, ['First', 'Second']);
    await green(ws);
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    const before = readRun(ws, 'demo');

    await assert.rejects(call('factory_decide', { decisions: ['Plain.', { slice: '01', text: 'Built by First.' }] }), /Slice 01 is done/);
    await assert.rejects(call('factory_decide', { decisions: [{ slice: '07', text: 'Built by nobody.' }] }), /No slice 07/);
    assert.deepEqual(confirms, []);
    assert.deepEqual(readRun(ws, 'demo'), before);
  });

  it('marks a superseded decision as replaced and the superseding one as replacing, in tickets, review data, the dialog and the event', async () => {
    using repo = tempRepo('factory-decide-supersedes-', CHECKS_OK);
    const { call, confirms, ws } = await sliceAtCommit(repo.root);
    const replaced = (by: number) => `[REPLACED by decision ${by}: no longer in force; do not check the code against it or ask for what it said]`;

    await call('factory_decide', { decisions: ['Old one.', 'Old two.', 'Old three.'] });
    const reply = (await call('factory_decide', { decisions: [{ supersedes: [1], text: 'New one.' }, { supersedes: [2, 3], text: 'New two.' }] })) as { content: { text: string }[] };
    assert.match(reply.content[0]?.text ?? '', /^Decisions recorded \(5 in total\)\. Reviews from now on include them\.\nNext: /);
    assert.match(confirms.at(-1) ?? '', /^- New one\. \(replaces decision 1\)\n- New two\. \(replaces decisions 2, 3\)$/);
    const run = readRun(ws, 'demo');
    assert.deepEqual(run.decisions.map(item => item.supersedes), [undefined, undefined, undefined, [1], [2, 3]]);
    assert.equal(run.events.at(-1)?.detail, 'New one. (replaces decision 1); New two. (replaces decisions 2, 3)');
    const lines = (text: string) => [
      `1. Old one. ${replaced(4)}`,
      `2. Old two. ${replaced(5)}`,
      `3. Old three. ${replaced(5)}`,
      '4. New one. (replaces decision 1)',
      '5. New two. (replaces decisions 2, 3)',
    ].map(line => text.includes(`\n${line}\n`) ? '' : line);
    const ticket = readFileSync(ticketPath(ws, 'demo', run.slices[0] ?? assert.fail('no slice')), 'utf8');
    assert.deepEqual(lines(ticket).filter(Boolean), []);

    await withRun(ws, 'demo', current => runChecks(ws, current));
    const { dataFile } = await withRun(ws, 'demo', current => startReview(ws, current));
    assert.deepEqual(lines(readFileSync(dataFile, 'utf8')).filter(Boolean), []);
  });

  it('refuses a supersedes number that is out of range, already superseded or named twice, before the dialog and without recording', async () => {
    using repo = tempRepo('factory-decide-supersedes-refuse-', CHECKS_OK);
    const { call, confirms, ws } = await sliceAtCommit(repo.root);
    await call('factory_decide', { decisions: ['Old.'] });
    await call('factory_decide', { decisions: [{ supersedes: [1], text: 'New.' }] });
    const before = readRun(ws, 'demo');
    const dialogs = confirms.length;

    await assert.rejects(call('factory_decide', { decisions: [{ supersedes: [0], text: 'Zero.' }] }), /decision 0/);
    await assert.rejects(call('factory_decide', { decisions: [{ supersedes: [3], text: 'Not yet recorded.' }] }), /decision 3/);
    await assert.rejects(call('factory_decide', { decisions: [{ supersedes: [1], text: 'Again.' }] }), /decision 1 .*already/);
    await assert.rejects(call('factory_decide', { decisions: [{ supersedes: [2, 2], text: 'Twice.' }] }), /decision 2 .*twice/);
    await assert.rejects(call('factory_decide', { decisions: [{ supersedes: [2], text: 'A.' }, { supersedes: [2], text: 'B.' }] }), /decision 2 .*twice/);
    assert.equal(confirms.length, dialogs);
    assert.deepEqual(readRun(ws, 'demo'), before);
  });

  it('accepts { text, slice, supersedes } and shows the built-by mark with replaces on the replacing decision in an earlier ticket', async () => {
    using repo = tempRepo('factory-decide-supersedes-owner-', CHECKS_OK);
    const { call, ws } = await sliceAtCommit(repo.root, ['First', 'Second']);
    await call('factory_decide', { decisions: ['Old.'] });
    await call('factory_decide', { decisions: [{ slice: '02', supersedes: [1], text: 'New.' }] });
    const run = readRun(ws, 'demo');
    const ticket = readFileSync(ticketPath(ws, 'demo', run.slices[0] ?? assert.fail('no slice')), 'utf8');
    assert.ok(ticket.includes('\n1. Old. [REPLACED by decision 2: no longer in force; do not check the code against it or ask for what it said]\n'), ticket);
    assert.ok(ticket.includes(`\n2. New. ${BUILT_BY_SECOND} (replaces decision 1)\n`), ticket);
  });

  it('shows both the built-by and the replaced mark on a replaced decision owned by a later slice', async () => {
    using repo = tempRepo('factory-decide-supersedes-replaced-owned-', CHECKS_OK);
    const { call, ws } = await sliceAtCommit(repo.root, ['First', 'Second']);
    await call('factory_decide', { decisions: [{ slice: '02', text: 'Old.' }] });
    await call('factory_decide', { decisions: [{ supersedes: [1], text: 'New.' }] });
    const run = readRun(ws, 'demo');
    const ticket = readFileSync(ticketPath(ws, 'demo', run.slices[0] ?? assert.fail('no slice')), 'utf8');
    assert.ok(ticket.includes(`\n1. Old. ${BUILT_BY_SECOND} [REPLACED by decision 2: no longer in force; do not check the code against it or ask for what it said]\n`), ticket);
  });
});

describe('factory_checks', () => {
  it('factory_checks says it reuses the results that passed on the same commit', async () => {
    using repo = tempRepo('factory-checks-', CHECKS_OK);
    const { root } = repo;
    const { call } = await sliceAtCommit(root);
    await call('factory_checks', {});

    const reply = (await call('factory_checks', {})) as { content: { text: string }[] };
    const sha = sh(root, 'rev-parse', 'HEAD');
    assert.match(reply.content[0]?.text ?? '', new RegExp(`All checks already passed on ${sha}; reusing their results, no check ran\\.`));
  });
});

describe('used-up fix budget', () => {
  type Ui = { confirm?: (title: string, body: string) => Promise<boolean>; select?: () => Promise<string | undefined> };
  type Reply = { content: { text: string }[] };

  /** A temp repo whose checks pass once `ok` is committed and `bad` is not, with maxRounds 1; removed when `using` ends. */
  const budgetRepo = (checks = ['test -f ok', '! test -f bad']) => tempRepo('factory-budget-', { '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks, maxRounds: 1 }) });

  /**
   * Starts a run in the budget repo at `root` through the loaded tools, its plan approved and slice 01 started.
   * `call` runs a tool with the given dialog stubs.
   */
  async function budgetRun(root: string, slices: string[]) {
    const tools = load();
    const call = async (name: string, params: unknown, ui: Ui = {}) => {
      const caller = { ...ctx('main', 'main'), cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { notify() {}, ...ui } };
      const tool = tools.get(name);
      if (tool === undefined) throw new Error('no tool');
      return (await tool.execute('id', params, undefined, undefined, caller)) as Reply;
    };
    await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
    const ws: Workspace = { config: loadConfig(root), root };
    await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, slices.map(title => slice(title)))));
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    return { call, ws };
  }

  /** A confirm callback that records the dialog body and reads the file named on its last line while the dialog is open. */
  function confirmReadingFile(ws: Workspace) {
    const asked: string[] = [];
    let text = '';
    const confirm = async (_title: string, body: string) => {
      asked.push(body);
      const file = resolve(ws.root, /: (\S+)$/.exec(body.split('\n').at(-1) ?? '')?.[1] ?? '');
      assert.ok(existsSync(file), 'file must exist when the dialog opens');
      text = readFileSync(file, 'utf8');
      return true;
    };
    return { asked, atDialog: () => text, confirm };
  }

  /**
   * Fails checks once, or twice with the user continuing the stall the second failure hits (roundLimit 2), then takes
   * the slice to green with one thermo observation.
   */
  async function greenWithObservation(ws: Workspace, failures: 1 | 2) {
    commit(ws, 'work.txt');
    for (let i = 0; i < failures; i += 1) await withRun(ws, 'demo', run => runChecks(ws, run));
    if (failures === 2) {
      assert.equal(readRun(ws, 'demo').slices[0]?.stalled, true);
      await withRun(ws, 'demo', run => resolveStall(ws, run, 'continue'));
    }
    commit(ws, 'ok');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, reviewId, [finding('thermo', 'observation', 'naming')]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
  }

  it('explains the used-up budget after a pause, and resume asks to raise it by maxRounds', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    await greenWithObservation(ws, 2);

    const fixed = await call('factory_fix', { bug: 'Crash.', reason: 'tidy' }, { confirm: async () => true, select: async () => 'Pause the run' });
    assert.doesNotMatch(fixed.content[0]?.text ?? '', /The run is (paused|stalled)/);
    assert.match(
      fixed.content[0]?.text ?? '',
      /The user paused the run\. The fix budget of slice 01 "Feature" is used up after 2 fix rounds\. Tell the user that \/factory resume demo asks whether to raise it/,
    );

    const asked: string[] = [];
    const ask = (answer: boolean) => ({ confirm: async (title: string, body: string) => (asked.push(`${title}\n${body}`), answer) });
    await assert.rejects(
      call('factory_start', { resume: 'demo' }, ask(false)),
      /kept "demo" stalled\. The fix budget of slice 01 "Feature" is used up.*\/factory resume demo asks whether to raise it/,
    );
    assert.match(asked[0] ?? '', /slice 01 "Feature" used up its fix budget of 2 rounds/);
    assert.match(asked[0] ?? '', /Raise the fix budget by 1 rounds and resume\?/);
    assert.equal(readRun(ws, 'demo').status, 'stalled');

    await call('factory_start', { resume: 'demo' }, ask(true));
    const resumed = readRun(ws, 'demo');
    assert.deepEqual([resumed.status, resumed.slices[0]?.stalled, resumed.slices[0]?.roundLimit], ['running', false, 3]);
  });

  describe('resume of a committed, reported implement slice', () => {
    async function resumeWith(open: string, listed: boolean | 'none', commits = true, extra: { phase?: 'fix'; unlisted?: boolean } = {}) {
      using repo = budgetRepo();
      const { call, ws } = await budgetRun(repo.root, ['Feature']);
      if (commits) commit(ws, 'f.txt');
      const first = commits ? sh(ws.root, 'rev-parse', '--short=12', 'HEAD') : '';
      if (extra.unlisted) commit(ws, 'g.txt');
      if (extra.phase) await withRun(ws, 'demo', current => { current.slices[0]!.phase = extra.phase!; });
      const sliceNow = readRun(ws, 'demo').slices[0]!;
      const path = reportPath(ws, 'demo', sliceNow);
      if (listed !== 'none') {
        mkdirSync(dirname(path), { recursive: true });
        const sha = extra.unlisted ? first : sh(ws.root, 'rev-parse', '--short=12', 'HEAD');
        writeFileSync(path, `Implementer report:\nCommits:\n${listed ? `- ${sha} c` : '- none'}\nBehaviors:\n- none\nOpen:\n- ${open}\n`);
      }
      await withRun(ws, 'demo', current => pauseRun(current, 'test'));
      const reply = await call('factory_start', { resume: 'demo' }, { confirm: async () => true });
      const run = readRun(ws, 'demo');
      return { events: JSON.stringify(run.events), first, phase: run.slices[0]?.phase, text: reply.content[0]?.text ?? '' };
    }

    it('moves to checks and says to call factory_checks, recording an event', async () => {
      const result = await resumeWith('none', true);
      assert.equal(result.phase, 'checks');
      assert.match(result.text, /Call factory_checks for slice 01/);
      assert.match(result.events, /already committed and reported/);
      assert.ok(result.events.includes(result.first.slice(0, 7)));
    });

    it('keeps implement when the report lacks the commit, is missing, or there are no commits', async () => {
      for (const [listed, commits] of [[false, true], ['none', true], [true, false]] as const) {
        const result = await resumeWith('none', listed, commits);
        assert.equal(result.phase, 'implement');
        assert.match(result.text, /Spawn factory-implementer for slice 01/);
      }
    });

    it('keeps implement when Open holds a stop report', async () => {
      for (const label of ['NEEDS SEAM: x', 'SLICE TOO BIG: rest', 'MISSING DEPENDENCY: y']) assert.equal((await resumeWith(label, true)).phase, 'implement');
    });

    it('keeps implement when one of several commits is unlisted', async () => {
      const result = await resumeWith('none', true, true, { unlisted: true });
      assert.equal(result.phase, 'implement');
      assert.match(result.text, /Spawn factory-implementer for slice 01/);
    });

    it('keeps phase fix and its Next line', async () => {
      const result = await resumeWith('none', true, true, { phase: 'fix' });
      assert.equal(result.phase, 'fix');
      assert.match(result.text, /fix mode/);
      assert.match(result.text, /read its report file \(reports\/01\.md in the run directory\) and handle any stop report in its Open list, then call factory_checks\./);
    });
  });

  describe('resume of a committed, reported fix round', () => {
    async function resumeFix(options: { report: 'none' | 'round' | 'old' | 'stop'; roundCommits?: boolean; checks?: string[]; then?: (call: (name: string, params: unknown) => Promise<unknown>, ws: Workspace) => Promise<void> }) {
      using repo = budgetRepo(options.checks);
      const { call, ws } = await budgetRun(repo.root, ['Feature']);
      commit(ws, 'f.txt');
      const before = sh(ws.root, 'rev-parse', 'HEAD');
      if (options.roundCommits !== false) commit(ws, 'g.txt');
      const round = sh(ws.root, 'rev-parse', '--short=12', 'HEAD');
      await withRun(ws, 'demo', current => {
        current.slices[0]!.phase = 'fix';
        current.slices[0]!.fixFromSha = before;
      });
      const path = reportPath(ws, 'demo', readRun(ws, 'demo').slices[0]!);
      if (options.report !== 'none') {
        mkdirSync(dirname(path), { recursive: true });
        const listed = options.report === 'old' ? before.slice(0, 12) : round;
        writeFileSync(path, `Implementer report:\nCommits:\n- ${listed} c\nBehaviors:\n- none\nOpen:\n- ${options.report === 'stop' ? 'NEEDS SEAM: x' : 'none'}\n`);
      }
      await withRun(ws, 'demo', current => pauseRun(current, 'test'));
      const reply = await call('factory_start', { resume: 'demo' }, { confirm: async () => true });
      const run = readRun(ws, 'demo');
      await options.then?.(call, ws);
      return { events: run.events.map(event => event.detail), phase: run.slices[0]?.phase, round, text: reply.content[0]?.text ?? '' };
    }

    it('moves to checks, records the event and says to call factory_checks', async () => {
      const result = await resumeFix({ report: 'round' });
      assert.equal(result.phase, 'checks');
      assert.ok(result.events.includes(`slice 01 fix round already committed and reported ${result.round.slice(0, 7)}: moved to checks`));
      assert.match(result.text, /Next: Call factory_checks for slice 01 "Feature"\./);
    });

    const counted = [countedCheck('run')];
    const runCount = (ws: Workspace) => (existsSync(join(ws.root, '.git', 'check-runs')) ? checkRuns(ws).length : 0);

    it('factory_checks refuses a commit made after the resume move that the report does not list, and runs no check', async () => {
      await resumeFix({
        checks: counted,
        report: 'round',
        then: async (call, ws) => {
          commit(ws, 'late.txt');
          const oneline = sh(ws.root, 'log', '-1', '--oneline');
          await assert.rejects(call('factory_checks', {}), (error: Error) => {
            assert.match(error.message, /has 1 commits from this fix round that its implementer report does not list/);
            assert.ok(error.message.includes(oneline));
            return true;
          });
          assert.equal(runCount(ws), 0);
        },
      });
    });

    it('factory_checks accepts fix-round commits the report lists by uppercase hex prefixes of 12 and 7 characters, and runs the checks', async () => {
      await resumeFix({
        checks: counted,
        report: 'round',
        then: async (call, ws) => {
          commit(ws, 'late.txt');
          const [late, round] = sh(ws.root, 'log', '-2', '--format=%H').split('\n');
          writeFileSync(
            reportPath(ws, 'demo', readRun(ws, 'demo').slices[0]!),
            `Implementer report:\nCommits:\n- ${round!.slice(0, 12).toUpperCase()} c\n- ${late!.slice(0, 7).toUpperCase()} late\nBehaviors:\n- none\nOpen:\n- none\n`,
          );
          await call('factory_checks', {});
          assert.equal(runCount(ws), 1);
        },
      });
    });

    it('factory_checks runs the checks once after the resume move when no commit was added', async () => {
      await resumeFix({ checks: counted, report: 'round', then: async (call, ws) => { await call('factory_checks', {}); assert.equal(runCount(ws), 1); } });
    });

    it('factory_checks does not refuse an unreported commit of a slice at checks without fixFromSha, and runs the checks', async () => {
      await resumeFix({
        checks: counted,
        report: 'round',
        then: async (call, ws) => {
          await withRun(ws, 'demo', current => { current.slices[0]!.fixFromSha = undefined; });
          commit(ws, 'late.txt');
          await call('factory_checks', {});
          assert.equal(runCount(ws), 1);
        },
      });
    });

    describe('fix file ids the report does not account for', () => {
      const LINE = /Fix file items the implementer report does not account for: ([^\n]*)\nMessage the implementer \(agent:\/\/<id>\) to resubmit its report with factory_implementer_report, with a line that starts with each of these ids exactly as listed, before factory_review_start\. This is not a fix round; do not call factory_checks again for it\./;
      const seedItems = (ws: Workspace, ids: string[], olderId?: string) =>
        withRun(ws, 'demo', current => {
          const target = current.slices[0]!;
          target.fixPath = join(ws.root, 'fixes', '01-f2.md');
          const item = (id: string, path: string) => ({ id, kind: 'check' as const, path, round: 2, summary: id });
          if (olderId !== undefined) target.fixItems.push(item(olderId, join(ws.root, 'fixes', '01-f1.md')));
          for (const id of ids) target.fixItems.push(item(id, target.fixPath));
        });
      const reportWith = (ws: Workspace, lines: string[]) => {
        const path = reportPath(ws, 'demo', readRun(ws, 'demo').slices[0]!);
        const text = readFileSync(path, 'utf8').replace(/Behaviors:/, `Fix file items:\n${lines.map(line => `- ${line}`).join('\n')}\nBehaviors:`);
        writeFileSync(path, text);
      };
      const text = async (call: (name: string, params: unknown) => Promise<unknown>) => ((await call('factory_checks', {})) as Reply).content[0]?.text ?? '';

      it('lists the ids the report lacks, not the ones it accounts for or an earlier fix file holds, and changes nothing else', async () => {
        await resumeFix({
          checks: ['test -f g.txt'],
          report: 'round',
          then: async (call, ws) => {
            await seedItems(ws, ['check-f2-1', 'check-f2-2', '01-r1:foo'], 'check-f1-1');
            reportWith(ws, ['`check-f2-1`: fixed in abc1234', '01-r1:foo fixed in abc1234']);
            const before = readRun(ws, 'demo').slices[0]!;
            const reply = await text(call);
            assert.equal(LINE.exec(reply)?.[1], 'check-f2-2');
            const after = readRun(ws, 'demo').slices[0]!;
            assert.deepEqual([after.fixRounds, after.fixItems], [before.fixRounds, before.fixItems]);
          },
        });
      });

      it('matches only a leading id, and ignores ids in other sections', async () => {
        await resumeFix({
          report: 'round',
          then: async (call, ws) => {
            await seedItems(ws, ['check-f2-1', 'check-f2-2', 'check-f2-3', 'check-f2-4', 'check-f2-5', 'check-f2-6']);
            reportWith(ws, ['check-f2-1 fixed in abc1234', '`check-f2-2` already fixed', 'check-f2-3: not a defect: flaky host', 'check-f2-10 fixed in abc1234', 'fixed check-f2-4 in abc1234', 'see check-f2-5']);
            const path = reportPath(ws, 'demo', readRun(ws, 'demo').slices[0]!);
            writeFileSync(path, readFileSync(path, 'utf8').replace('Fix file items:', '- check-f2-4 fixed in abc1234\nFix file items:').replace(/Open:\n- none/, 'Open:\n- check-f2-6 fixed in abc1234'));
            const reply = await text(call);
            assert.equal(LINE.exec(reply)?.[1], 'check-f2-4, check-f2-5, check-f2-6');
          },
        });
      });

      it('does not treat check-f2-10 as accounting for check-f2-1', async () => {
        await resumeFix({
          report: 'round',
          then: async (call, ws) => {
            await seedItems(ws, ['check-f2-1']);
            reportWith(ws, ['check-f2-10 fixed in abc1234']);
            assert.equal(LINE.exec(await text(call))?.[1], 'check-f2-1');
          },
        });
      });

      it('lists an id stored as <review>:<id> until the report line starts with it exactly', async () => {
        await resumeFix({
          checks: ['test -f g.txt'],
          report: 'round',
          then: async (call, ws) => {
            await seedItems(ws, ['01-r1:foo']);
            reportWith(ws, ['foo fixed in abc1234']);
            assert.equal(LINE.exec(await text(call))?.[1], '01-r1:foo');
            const path = reportPath(ws, 'demo', readRun(ws, 'demo').slices[0]!);
            writeFileSync(path, readFileSync(path, 'utf8').replace('- foo fixed in abc1234', '- 01-r1:foo fixed in abc1234'));
            assert.doesNotMatch(await text(call), /does not account for/);
          },
        });
      });

      it('lists none in build mode or when all are accounted for', async () => {
        await resumeFix({
          checks: ['test -f g.txt'],
          report: 'round',
          then: async (call, ws) => {
            await seedItems(ws, ['check-f2-1']);
            const path = reportPath(ws, 'demo', readRun(ws, 'demo').slices[0]!);
            reportWith(ws, ['check-f2-1 already fixed']);
            assert.doesNotMatch(await text(call), /does not account for/);
            await withRun(ws, 'demo', current => { current.slices[0]!.fixFromSha = undefined; });
            rmSync(path);
            assert.doesNotMatch(await text(call), /does not account for/);
          },
        });
      });

      it('lists every id when no report is stored', async () => {
        await resumeFix({
          checks: ['test -f g.txt'],
          report: 'none',
          roundCommits: false,
          then: async (call, ws) => {
            await seedItems(ws, ['check-f2-1', 'check-f2-2']);
            assert.equal(LINE.exec(await text(call))?.[1], 'check-f2-1, check-f2-2');
          },
        });
      });

      it('lists the checked fix file ids when a check fails and when standing results are reused', async () => {
        await resumeFix({
          checks: ['test -f g.txt'],
          report: 'round',
          then: async (call, ws) => {
            await seedItems(ws, ['check-f2-1']);
            const passed = await text(call);
            assert.match(passed, /All checks passed/);
            assert.equal(LINE.exec(passed)?.[1], 'check-f2-1');
            const reused = await text(call);
            assert.match(reused, /reusing their results/);
            assert.equal(LINE.exec(reused)?.[1], 'check-f2-1');
          },
        });
        await resumeFix({
          checks: ['test -f missing.txt'],
          report: 'round',
          then: async (call, ws) => {
            await seedItems(ws, ['check-f2-1']);
            const failed = await text(call);
            assert.match(failed, /Checks failed/);
            assert.equal(LINE.exec(failed)?.[1], 'check-f2-1');
          },
        });
      });
    });

    it('keeps fix without round commits, with a round commit unlisted, without a report, or with a stop report', async () => {
      for (const options of [{ report: 'round', roundCommits: false }, { report: 'old' }, { report: 'none' }, { report: 'stop' }] as const) {
        assert.equal((await resumeFix(options)).phase, 'fix');
      }
    });
  });

  it('names the report file and the stop-report step before factory_checks in the factory_next reply for phase fix', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    await withRun(ws, 'demo', current => { current.slices[0]!.phase = 'fix'; });
    const text = (await call('factory_next', {})).content[0]?.text ?? '';
    assert.match(text, /Spawn factory-implementer in fix mode.*, then read its report file \(reports\/01\.md in the run directory\) and handle any stop report in its Open list, then call factory_checks\./);
  });

  it('resumes a paused run that is not stalled when factory_start is called as factory_status says', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    await withRun(ws, 'demo', current => pauseRun(current, 'test'));
    const status = JSON.stringify(await call('factory_status', {}));
    assert.match(status, /call factory_start with resume \\"demo\\"/);
    const asked: string[] = [];
    await call('factory_start', { resume: 'demo' }, { confirm: async (_title, body) => (asked.push(body), true) });
    assert.deepEqual(asked, ['Resume "demo" (paused)?']);
    assert.equal(readRun(ws, 'demo').status, 'running');
  });

  it('names the branch switch in the factory_start resume reply, and nothing when the slice branch is checked out', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    const branch = readRun(ws, 'demo').slices[0]!.branch;
    await withRun(ws, 'demo', current => pauseRun(current, 'test'));
    execFileSync('git', ['switch', '-c', 'other'], { cwd: repo.root });
    const yes = { confirm: async () => true };
    const switched = await call('factory_start', { resume: 'demo' }, yes);
    assert.match(switched.content[0]?.text ?? '', new RegExp(`from other to ${branch}`));
    await withRun(ws, 'demo', current => pauseRun(current, 'test'));
    const same = await call('factory_start', { resume: 'demo' }, yes);
    assert.doesNotMatch(same.content[0]?.text ?? '', /Switched the checkout|did not switch/);
  });

  it('names the mismatch in the factory_start resume reply and leaves a dirty checkout alone', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    const branch = readRun(ws, 'demo').slices[0]!.branch;
    await withRun(ws, 'demo', current => pauseRun(current, 'test'));
    execFileSync('git', ['switch', '-c', 'other'], { cwd: repo.root });
    const tracked = join(repo.root, '.omp', 'factory.json');
    const dirty = `${readFileSync(tracked, 'utf8')}\n`;
    writeFileSync(tracked, dirty);
    const reply = await call('factory_start', { resume: 'demo' }, { confirm: async () => true });
    assert.match(reply.content[0]?.text ?? '', new RegExp(`Slice 01 works on ${branch}, but other is checked out and resume did not switch it`));
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: repo.root, encoding: 'utf8' }).trim(), 'other');
    assert.equal(execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=no'], { cwd: repo.root, encoding: 'utf8' }), ' M .omp/factory.json\n');
    assert.equal(readFileSync(tracked, 'utf8'), dirty);
  });

  it('names the mismatch in the factory_start resume reply when git switch fails on a clean tree', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    const branch = readRun(ws, 'demo').slices[0]!.branch;
    await withRun(ws, 'demo', current => pauseRun(current, 'test'));
    execFileSync('git', ['switch', '-c', 'other'], { cwd: repo.root });
    writeFileSync(join(repo.root, '.git', 'index.lock'), '');
    assert.equal(execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: repo.root, encoding: 'utf8' }), '');
    const reply = await call('factory_start', { resume: 'demo' }, { confirm: async () => true });
    const note = `Slice 01 works on ${branch}, but other is checked out and resume did not switch it. Any changes must be committed or removed and ${branch} checked out before the next factory tool.`;
    assert.ok((reply.content[0]?.text ?? '').includes(note));
    assert.ok(!(reply.content[0]?.text ?? '').includes('Switched the checkout'));
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: repo.root, encoding: 'utf8' }).trim(), 'other');
  });

  it('reports the switch when a failing post-checkout hook makes git switch exit nonzero', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    const branch = readRun(ws, 'demo').slices[0]!.branch;
    await withRun(ws, 'demo', current => pauseRun(current, 'test'));
    execFileSync('git', ['switch', '-c', 'other'], { cwd: repo.root });
    const hook = join(repo.root, '.git', 'hooks', 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const reply = await call('factory_start', { resume: 'demo' }, { confirm: async () => true });
    assert.match(reply.content[0]?.text ?? '', new RegExp(`from other to ${branch}`));
    assert.doesNotMatch(reply.content[0]?.text ?? '', /did not switch/);
  });

  it('keeps a paused run that is not stalled paused when the user declines the resume dialog', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    await withRun(ws, 'demo', current => pauseRun(current, 'test'));
    const asked: string[] = [];
    await assert.rejects(call('factory_start', { resume: 'demo' }, { confirm: async (_title, body) => (asked.push(body), false) }), /The user kept "demo" paused\./);
    assert.deepEqual(asked, ['Resume "demo" (paused)?']);
    assert.equal(readRun(ws, 'demo').status, 'paused');
  });

  it('refuses factory_reopen of a done slice on a paused stall with the stall notice, before any dialog', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature', 'Second']);
    commit(ws, 'ok');
    await green(ws);
    await withRun(ws, 'demo', current => completeSlice(ws, current));
    await withRun(ws, 'demo', current => nextSlice(ws, current));
    commit(ws, 'bad');
    for (let i = 0; i < 2; i += 1) await withRun(ws, 'demo', current => runChecks(ws, current));
    await withRun(ws, 'demo', current => resolveStall(ws, current, 'pause'));

    let dialogs = 0;
    await assert.rejects(
      call('factory_reopen', { reason: 'bug', slice: '01' }, { confirm: async () => (dialogs++, true) }),
      /fix budget of slice 02 "Second" is used up.*\/factory resume demo asks whether to raise it/,
    );
    assert.equal(dialogs, 0);
  });

  it('asks to raise the budget on resume when a stall was interrupted before the user chose', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    await greenWithObservation(ws, 1);
    const interrupted = { confirm: async () => true, select: async () => Promise.reject(new Error('omp exited')) };
    await assert.rejects(call('factory_fix', { bug: 'Crash.', reason: 'tidy' }, interrupted), /omp exited/);
    assert.deepEqual([readRun(ws, 'demo').status, readRun(ws, 'demo').slices[0]?.stalled], ['running', true]);

    const asked: string[] = [];
    const ask = (answer: boolean) => ({ confirm: async (_title: string, body: string) => (asked.push(body), answer) });
    await assert.rejects(call('factory_start', { resume: 'demo' }, ask(false)), /kept "demo" stalled/);
    assert.match(asked[0] ?? '', /Raise the fix budget by 1 rounds and resume\?/);
    assert.equal(readRun(ws, 'demo').status, 'stalled');

    await call('factory_start', { resume: 'demo' }, ask(true));
    const resumed = readRun(ws, 'demo');
    assert.deepEqual([resumed.status, resumed.slices[0]?.stalled, resumed.slices[0]?.roundLimit], ['running', false, 2]);
  });

  it('sends a green slice back to fix for a bug alone, showing the bug in the dialog', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    commit(ws, 'ok');
    await green(ws);
    const asked: string[] = [];
    const fixed = await call('factory_fix', { bug: 'Empty input crashes the parser.', reason: 'Found while demoing.' }, { confirm: async (title: string, body: string) => (asked.push(`${title}\n${body}`), true) });
    assert.match(asked[0] ?? '', /^Fix a bug in slice 01 "Feature"\?\nFound while demoing\.\n\n- Bug: Empty input crashes the parser\./);
    assert.match(fixed.content[0]?.text ?? '', /Slice 01 is back in fix for bug\. Fix file: .*01-f1\.md/);
    assert.equal(readRun(ws, 'demo').slices[0]?.phase, 'fix');
    assert.match(readRun(ws, 'demo').events.find(event => event.kind === 'fix-after-green')?.detail ?? '', /: bug$/);
  });

  it('lists the bug before the observation ids in the fix-after-green event and the reply', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    await greenWithObservation(ws, 1);
    const asked: string[] = [];
    const fixed = await call('factory_fix', { bug: 'Crash.', observations: ['thermo-naming'], reason: 'tidy' }, { confirm: async (title: string, body: string) => (asked.push(`${title}\n${body}`), true), select: async () => 'Pause the run' });
    assert.match(asked[0] ?? '', /^Fix a bug and observations in slice 01 "Feature"\?\n[^\n]*\n\n- Bug: Crash\.\n- thermo-naming: naming/);
    assert.match(fixed.content[0]?.text ?? '', /Slice 01 is back in fix for bug, thermo-naming\./);
    assert.match(readRun(ws, 'demo').events.find(event => event.kind === 'fix-after-green')?.detail ?? '', /: bug, thermo-naming$/);
  });

  it('factory_fix for observations only never stalls or mentions the fix budget, even at the round limit', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    await greenWithObservation(ws, 2);
    const asked: string[] = [];
    let selects = 0;
    const fixed = await call('factory_fix', { observations: ['thermo-naming'], reason: 'tidy' }, { confirm: async (title: string, body: string) => (asked.push(`${title}\n${body}`), true), select: async () => (selects++, 'Pause the run') });
    assert.equal(asked.length, 1);
    assert.match(asked[0] ?? '', /^Fix observations in slice 01 "Feature"\?\n/);
    assert.doesNotMatch(asked[0] ?? '', /fix budget/);
    assert.doesNotMatch(asked[0] ?? '', /Full (bug|note) \(/);
    assert.equal(existsSync(join(runDir(ws, 'demo'), 'confirmed')), false);
    assert.doesNotMatch(fixed.content[0]?.text ?? '', /fix budget|used up/);
    assert.equal(selects, 0);
    const slice = readRun(ws, 'demo').slices[0];
    assert.deepEqual([slice?.stalled, slice?.fixRounds, slice?.phase], [false, 2, 'fix']);
  });

  it('factory_fix for an observation whose id is "bug" is an observation round with no fix budget sentence', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    commit(ws, 'ok');
    await green(ws);
    await seedUnplacedObservation(ws, 'bug');
    const asked: string[] = [];
    await call('factory_fix', { observations: ['bug'], reason: 'tidy' }, { confirm: async (title: string, body: string) => (asked.push(`${title}\n${body}`), true), select: async () => 'Pause the run' });
    assert.match(asked[0] ?? '', /^Fix observations in slice 01 "Feature"\?\n/);
    assert.doesNotMatch(asked[0] ?? '', /fix budget/);
  });

  it('shows the whole redacted bug in the factory_fix dialog, as stored in the fix file', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    commit(ws, 'ok');
    await green(ws);
    const asked: string[] = [];
    const bug = `Saving a draft loses the title. token=ghp_${'a'.repeat(30)}\n${'log line\n'.repeat(600)}END`;
    const fixed = await call('factory_fix', { bug, reason: 'Found while demoing.' }, { confirm: async (title: string, body: string) => (asked.push(`${title}\n${body}`), true) });
    const shown = redact(bug);
    assert.ok((asked[0] ?? '').includes(`- Bug: ${shown}\n`));
    assert.doesNotMatch(asked[0] ?? '', /\.\.\.\[truncated\]|ghp_/);
    const fixPath = /Fix file: (\S+)/.exec(fixed.content[0]?.text ?? '')?.[1] ?? '';
    assert.ok(readFileSync(resolve(ws.root, fixPath), 'utf8').includes(shown));
    assert.equal(readRun(ws, 'demo').slices[0]?.phase, 'fix');
  });

  it('ends the factory_fix dialog with the file holding the whole bug, and its line and character counts', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    commit(ws, 'ok');
    await green(ws);
    const dialog = confirmReadingFile(ws);
    const bug = `Saving a draft loses the title. token=ghp_${'a'.repeat(30)}\n${'log line\n'.repeat(600)}END`;
    const reply = await call('factory_fix', { bug, reason: 'Found while demoing.' }, { confirm: dialog.confirm });
    const asked = dialog.asked;
    const atDialog = dialog.atDialog();
    assert.equal(atDialog, redact(bug));
    const shown = redact(bug);
    const last = (asked[0] ?? '').split('\n').at(-1) ?? '';
    const match = /^Full bug \((\d+) lines, (\d+) characters\): (\S+)$/.exec(last);
    assert.ok(match, last);
    assert.deepEqual([Number(match[1]), Number(match[2])], [shown.split('\n').length, shown.length]);
    assert.ok(resolve(ws.root, match[3] ?? '').startsWith(resolve(ws.root, ws.config.scratchDir, 'demo')));
    const confirmed = readFileSync(resolve(ws.root, match[3] ?? ''), 'utf8');
    assert.equal(confirmed, shown);
    assert.doesNotMatch(last, /ghp_/);
    assert.doesNotMatch(confirmed, /ghp_/);
    const fixPath = /Fix file: (\S+)/.exec(reply.content[0]?.text ?? '')?.[1];
    assert.ok(fixPath, reply.content[0]?.text ?? 'no reply');
    assert.ok(readFileSync(resolve(ws.root, fixPath), 'utf8').includes(confirmed));
  });

  it('shows the whole redacted note in the factory_carry dialog, as stored in the waiting queue', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    commit(ws, 'ok');
    await green(ws);
    const asked: string[] = [];
    const note = `Handle empty titles. token=ghp_${'a'.repeat(30)}\nCarried keys: \`x\`\n${'detail line\n'.repeat(600)}END`;
    await call('factory_carry', { note, to: 'end' }, { confirm: async (title: string, body: string) => (asked.push(`${title}\n${body}`), true) });
    const shown = noteText(redact(note));
    assert.ok((asked[0] ?? '').includes(`- Note: ${shown}\n`));
    assert.doesNotMatch(asked[0] ?? '', /\.\.\.\[truncated\]|ghp_/);
    assert.deepEqual(readRun(ws, 'demo').waiting.map(item => (typeof item === 'object' && item.kind === 'note' ? item.note : undefined)), [redact(note)]);
  });

  it('ends the factory_carry dialog with the file holding the whole note, and its line and character counts', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    commit(ws, 'ok');
    await green(ws);
    const note = `Handle empty titles. token=ghp_${'a'.repeat(30)}\n${'detail line\n'.repeat(600)}END`;
    const shown = noteText(redact(note));
    assert.notEqual(shown, noteText(note));
    const dialog = confirmReadingFile(ws);
    await call('factory_carry', { note, to: 'end' }, { confirm: dialog.confirm });
    const asked = dialog.asked;
    const atDialog = dialog.atDialog();
    const last = (asked[0] ?? '').split('\n').at(-1) ?? '';
    const match = /^Full note \((\d+) lines, (\d+) characters\): (\S+)$/.exec(last);
    assert.ok(match, last);
    assert.deepEqual([Number(match[1]), Number(match[2])], [shown.split('\n').length, shown.length]);
    assert.ok(resolve(ws.root, match[3] ?? '').startsWith(resolve(ws.root, ws.config.scratchDir, 'demo')));
    const confirmed = readFileSync(resolve(ws.root, match[3] ?? ''), 'utf8');
    assert.equal(atDialog, shown);
    assert.equal(confirmed, shown);
    assert.doesNotMatch(last, /ghp_/);
    assert.doesNotMatch(confirmed, /ghp_/);
  });

  it('keeps each factory_carry dialog file intact when another note is confirmed in between', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    commit(ws, 'ok');
    await green(ws);
    const paths: string[] = [];
    const confirm = async (_title: string, body: string) => (paths.push(/: (\S+)$/.exec(body)?.[1] ?? ''), true);
    await call('factory_carry', { note: 'First note.', to: 'end' }, { confirm });
    await call('factory_carry', { note: 'Second note.', to: 'end' }, { confirm });
    assert.notEqual(paths[0], paths[1]);
    assert.equal(readFileSync(resolve(ws.root, paths[0] ?? ''), 'utf8'), noteText('First note.'));
    assert.equal(readFileSync(resolve(ws.root, paths[1] ?? ''), 'utf8'), noteText('Second note.'));
  });

  it('shows the same redacted note in the factory_carry dialog and the ticket of a pending slice', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature', 'Second']);
    await greenWithObservation(ws, 1);
    const asked: string[] = [];
    const note = `Handle empty titles. token=ghp_${'a'.repeat(30)}\n${'detail line\n'.repeat(600)}END`;
    await call('factory_carry', { note, to: '02' }, { confirm: async (title: string, body: string) => (asked.push(`${title}\n${body}`), true) });
    const shown = noteText(redact(note));
    assert.ok((asked[0] ?? '').includes(`- Note: ${shown}\n`));
    assert.doesNotMatch(asked[0] ?? '', /\.\.\.\[truncated\]|ghp_/);
    const ticket = readFileSync(ticketPath(ws, 'demo', readRun(ws, 'demo').slices[1] ?? assert.fail('no slice')), 'utf8');
    assert.ok(ticket.includes(shown));
    assert.doesNotMatch(ticket, /\.\.\.\[truncated\]|ghp_/);
  });

  it('refuses factory_fix with neither a bug nor observations, before any dialog', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    commit(ws, 'ok');
    await green(ws);
    let dialogs = 0;
    await assert.rejects(call('factory_fix', { reason: 'tidy' }, { confirm: async () => (dialogs++, true) }), /factory_fix needs a bug, observation ids, or both/);
    assert.equal(dialogs, 0);
    assert.equal(readRun(ws, 'demo').slices[0]?.phase, 'ready');
  });

  it('factory_start activates factory_carry', async () => {
    using repo = tempRepo('factory-carry-', CHECKS_OK);
    const activated: string[] = [];
    const caller = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { notify() {} } };
    await load({ activated }).get('factory_start')?.execute('id', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } }, undefined, undefined, caller);
    assert.ok(activated.includes('factory_carry'));
  });

  it('carries an observation and a note into a pending slice after the user confirms, and keeps the active slice green', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature', 'Second']);
    await greenWithObservation(ws, 1);
    const asked: string[] = [];
    const answer = (ok: boolean) => ({ confirm: async (title: string, body: string) => (asked.push(`${title}\n${body}`), ok) });
    const params = { note: 'Log the parse time.', observations: ['thermo-naming'], to: '02' };

    const declined = await call('factory_carry', params, answer(false));
    assert.match(declined.content[0]?.text ?? '', /The user did not carry/);
    assert.deepEqual(readRun(ws, 'demo').slices[1]?.carried, []);

    const carried = await call('factory_carry', params, answer(true));
    assert.match(asked[0] ?? '', /^Carry into slice 02 "Second"\?\n- Note: Log the parse time\.\n- thermo-naming: naming\n\nSlice 01 keeps its green review\. Slice 02 builds these, and its reviewers check them\.\n\nFull note \(\d+ lines, \d+ characters\): \S+$/);
    assert.match(carried.content[0]?.text ?? '', /Carried note, thermo-naming into slice 02 "Second"\. Ticket: .*02-second\.md\nNext: Call factory_complete_slice for slice 01/);
    const state = readRun(ws, 'demo');
    assert.match(state.events.find(event => event.kind === 'carry')?.detail ?? '', /^\S+ to slice 02: note, thermo-naming$/);
    assert.equal(state.slices[0]?.phase, 'ready');
    assert.match(readFileSync(ticketPath(ws, 'demo', state.slices[1] ?? assert.fail('no slice')), 'utf8'), /## Carried-in work[\s\S]*Log the parse time\.[\s\S]*thermo-naming/);
  });

  it('refuses factory_carry to a slice that is not pending, before any dialog', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature', 'Second']);
    await greenWithObservation(ws, 1);
    let dialogs = 0;
    await assert.rejects(call('factory_carry', { note: 'Later.', to: '01' }, { confirm: async () => (dialogs++, true) }), /Slice 01 is active; factory_carry takes a pending slice/);
    assert.equal(dialogs, 0);
  });

  it('factory_carry queues the active slice\'s observations, refuses a second carry of them, and the slice then completes', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature', 'Second', 'Third']);
    await greenWithObservation(ws, 1);
    const asked: string[] = [];
    const yes = { confirm: async (_title: string, body: string) => (asked.push(body), true) };

    const toEnd = await call('factory_carry', { observations: ['thermo-naming'], to: 'end' }, yes);
    assert.equal(asked.length, 1);
    assert.doesNotMatch(asked[0] ?? '', /Full (bug|note) \(/);
    assert.equal(existsSync(join(runDir(ws, 'demo'), 'confirmed')), false);
    assert.match(toEnd.content[0]?.text ?? '', /^Queued thermo-naming for the next factory_follow_up slice \(1 waiting\)/);
    assert.equal(readRun(ws, 'demo').events.at(-1)?.slice, '01');
    await assert.rejects(call('factory_carry', { observations: ['thermo-naming'], to: '03' }, yes), /Observations already carried: thermo-naming\./);
    assert.deepEqual(readRun(ws, 'demo').slices[2]?.carried, []);

    await call('factory_complete_slice', {});
    await call('factory_next', {});
    await assert.rejects(call('factory_carry', { observations: ['thermo-naming'], to: '03' }, yes), /Slice 02 has no green review to carry observations or a note from/);
  });

  it('queues work for the end with factory_carry, lists it in factory_status, refuses factory_retro, and factory_follow_up takes it', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature']);
    await greenWithObservation(ws, 1);
    const asked: string[] = [];
    const yes = { confirm: async (title: string, body: string) => (asked.push(`${title}\n${body}`), true) };
    const before = readRun(ws, 'demo').slices;

    const queued = await call('factory_carry', { note: 'Log the parse time.', observations: ['thermo-naming'], to: 'end' }, yes);
    assert.match(asked[0] ?? '', /^Carry to the end of the run\?\n- Note: Log the parse time\.\n- thermo-naming: naming\n\nSlice 01 keeps its green review\. They wait on the run: the next factory_follow_up slice builds them/);
    assert.match(queued.content[0]?.text ?? '', /^Queued note, thermo-naming for the next factory_follow_up slice \(2 waiting\)\.\nNext: Call factory_complete_slice for slice 01/);
    assert.deepEqual(readRun(ws, 'demo').slices.map(item => ({ ...item, unplaced: [] })), before.map(item => ({ ...item, unplaced: [] })));

    const status = await call('factory_status', {});
    assert.match(status.content[0]?.text ?? '', /"waiting": \[\n\s+"### From green review 01-r1 of slice 01 \\"Feature\\"\\n\\nLog the parse time\.\\n\\nCarried keys: \(none\)",\n\s+"### From green review 01-r1 of slice 01 \\"Feature\\"\\n\\n#### \[observation\] thermo-naming/);

    await withRun(ws, 'demo', current => completeSlice(ws, current));
    await assert.rejects(call('factory_retro', { findings: [] }), /Carried items wait for the end of the run \(2\)\. Call factory_follow_up for them/);

    const followUp = { acceptance: ['logged'], estimateTokens: 500, seams: ['cli'], title: 'Polish', whatToBuild: 'Polish' };
    const added = await call('factory_follow_up', followUp, yes);
    assert.match(asked[1] ?? '', /The slice also takes the carried items waiting on the run \(2\)\./);
    assert.match(added.content[0]?.text ?? '', /^Slice 02 "Polish" is added on .*, with the waiting carried items \(2\)\.\nOverlap with done slices \(file-level\):\n- \S+ \(ok\): slice 01 "Feature" changed this file[\s\S]*\nNext: Call factory_next/);
    const state = readRun(ws, 'demo');
    assert.deepEqual(state.waiting, []);
    assert.match(readFileSync(ticketPath(ws, 'demo', state.slices[1] ?? assert.fail('no slice')), 'utf8'), /## Carried-in work[\s\S]*Log the parse time\./);
  });

  describe('factory_follow_up overlap report', () => {
    const followUp = { acceptance: ['logged'], estimateTokens: 500, seams: ['cli'], title: 'Polish', whatToBuild: 'Polish' };

    async function queued(ws: Workspace, call: Awaited<ReturnType<typeof budgetRun>>['call'], paths: string[], note?: string) {
      commit(ws, 'work.txt');
      await withRun(ws, 'demo', run => runChecks(ws, run));
      commit(ws, 'ok');
      await withRun(ws, 'demo', run => runChecks(ws, run));
      const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
      await review(ws, reviewId, paths.map(path => ({ ...finding('thermo', 'observation', path), path: 'ok' })));
      await withRun(ws, 'demo', run => recordReview(ws, run));
      await call('factory_carry', { ...(note === undefined ? {} : { note }), observations: paths.map(path => `thermo-${path}`), to: 'end' }, { confirm: async () => true });
      // A review only accepts findings in its diff, so point the not-overlapping entries at a file the slice did not change.
      await withRun(ws, 'demo', run => {
        for (const entry of run.observations) if (entry.id === 'thermo-untouched') entry.location = 'untouched:1';
      });
      await withRun(ws, 'demo', current => completeSlice(ws, current));
    }

    it('lists the waiting item whose file its own slice changed, not the other, in the reply and the dialog, and still adds the slice', async () => {
      using repo = budgetRepo();
      const { call, ws } = await budgetRun(repo.root, ['Feature']);
      await queued(ws, call, ['ok', 'untouched']);
      const asked: string[] = [];
      const added = await call('factory_follow_up', followUp, { confirm: async (_title: string, body: string) => (asked.push(body), true) });
      const line = (key: string, path: string) => `- ${key} (${path}): slice 01 "Feature" changed this file; a factory_reopen of slice 01 that changes the same lines conflicts when this slice restacks onto it.`;
      const changedKey = `${readRun(ws, 'demo').observations.find(entry => entry.id === 'thermo-ok')?.key}`;
      const otherKey = `${readRun(ws, 'demo').observations.find(entry => entry.id === 'thermo-untouched')?.key}`;
      for (const text of [asked[0] ?? '', added.content[0]?.text ?? '']) {
        assert.match(text, /Overlap with done slices \(file-level\):\n/);
        assert.ok(text.includes(line(changedKey, 'ok')));
        assert.ok(!text.includes(otherKey));
      }
      assert.match(asked[0] ?? '', /takes the carried items waiting on the run \(2\)\.\n\nOverlap with done slices/);
      assert.match(added.content[0]?.text ?? '', /with the waiting carried items \(2\)\.\nOverlap[\s\S]*\nNext: /);
      const state = readRun(ws, 'demo');
      assert.deepEqual(state.waiting, []);
      assert.equal(state.slices[1]?.carried.length, 2);
      const ticket = readFileSync(ticketPath(ws, 'demo', state.slices[1] ?? assert.fail('no slice')), 'utf8');
      assert.ok(ticket.includes(changedKey) && ticket.includes(otherKey));
    });

    it('puts the doc-copy warning after the overlap block in the dialog and the reply', async () => {
      using repo = budgetRepo();
      const { call, ws } = await budgetRun(repo.root, ['Feature']);
      await queued(ws, call, ['ok']);
      assert.equal(sh(ws.root, 'rev-parse', '--abbrev-ref', 'HEAD'), readRun(ws, 'demo').slices[0]?.branch);
      commit(ws, 'rules.md', 'The retry budget wording.\n');
      const asked: string[] = [];
      const added = await call('factory_follow_up', { ...followUp, whatToBuild: 'Change the retry budget wording.' }, { confirm: async (_title: string, body: string) => (asked.push(body), true) });
      const key = `${readRun(ws, 'demo').observations.find(entry => entry.id === 'thermo-ok')?.key}`;
      const overlap = `Overlap with done slices (file-level):\n- ${key} (ok): slice 01 "Feature" changed this file; a factory_reopen of slice 01 that changes the same lines conflicts when this slice restacks onto it.`;
      const docCopies = 'Warning: done slices of the run changed these Markdown files with key words of this slice\'s whatToBuild, and no acceptance criterion names them, so a copy of the rule this slice changes may be left unchanged. Name each copy in an acceptance criterion, or say why it stays unchanged. The warning refuses nothing.\n- rules.md: slice 01 "Feature" added lines with the key words budget, retry, wording';
      assert.ok((asked[0] ?? '').includes(`(1).\n\n${overlap}\n\n${docCopies}\n\nThe slice branches from `), asked[0] ?? '');
      assert.ok((added.content[0]?.text ?? '').includes(`(1).\n${overlap}\n${docCopies}\nNext: `), added.content[0]?.text ?? '');
    });

    it('records the overlap block in the followUp gate event of a headless run', async () => {
      using repo = budgetRepo();
      const { call, ws } = await budgetRun(repo.root, ['Feature']);
      await queued(ws, call, ['ok']);
      await withRun(ws, 'demo', run => { run.mode = 'headless'; });
      await call('factory_follow_up', followUp, {});
      const event = readRun(ws, 'demo').events.find(item => item.detail.includes('gate followUp (auto)'));
      assert.match(event?.detail ?? '', /Overlap with done slices \(file-level\):\n- \S+ \(ok\): slice 01/);
    });

    it('keeps the overlap block in the headless gate event when the follow-up text is long', async () => {
      using repo = budgetRepo();
      const { call, ws } = await budgetRun(repo.root, ['Feature']);
      await queued(ws, call, ['ok']);
      await withRun(ws, 'demo', run => { run.mode = 'headless'; });
      await call('factory_follow_up', { ...followUp, whatToBuild: 'Long. '.repeat(1_000) }, {});
      const event = readRun(ws, 'demo').events.find(item => item.detail.includes('gate followUp (auto)'));
      assert.match(event?.detail ?? '', /Overlap with done slices \(file-level\):\n- \S+ \(ok\): slice 01/);
    });

    it('keeps every overlap line in the headless gate event when the block is longer than the event clip', async () => {
      using repo = budgetRepo();
      const { call, ws } = await budgetRun(repo.root, ['Feature']);
      const ids = Array.from({ length: 14 }, (_, index) => `many${index}`);
      await queued(ws, call, ids);
      await withRun(ws, 'demo', run => { run.mode = 'headless'; });
      const added = await call('factory_follow_up', { ...followUp, whatToBuild: 'Long. '.repeat(1_000) }, {});
      const keys = readRun(ws, 'demo').observations.filter(entry => ids.includes(entry.id.replace('thermo-', ''))).map(entry => entry.key);
      assert.equal(keys.length, 14);
      const detail = readRun(ws, 'demo').events.find(item => item.detail.includes('gate followUp (auto)'))?.detail ?? '';
      const block = (added.content[0]?.text ?? '').slice((added.content[0]?.text ?? '').indexOf('Overlap with done slices'), (added.content[0]?.text ?? '').indexOf('\nNext: '));
      assert.ok(block.length > 2_000);
      assert.ok(detail.includes(block));
      for (const key of keys) assert.ok(detail.includes(`- ${key} (ok):`));
    });

    it('redacts the follow-up text before the headless event clip, so a credential cut at the clip leaves no prefix', async () => {
      const eventDetail = async (whatToBuild: string) => {
        using repo = budgetRepo();
        const { call, ws } = await budgetRun(repo.root, ['Feature']);
        await queued(ws, call, ['ok']);
        await withRun(ws, 'demo', run => { run.mode = 'headless'; });
        await call('factory_follow_up', { ...followUp, whatToBuild }, {});
        return readRun(ws, 'demo').events.find(item => item.detail.includes('gate followUp (auto)'))?.detail ?? '';
      };
      const room = (await eventDetail('x'.repeat(5_000))).match(/x+/)?.[0].length ?? 0;
      assert.ok(room > 100, `room ${room}`);
      const detail = await eventDetail(`${'x'.repeat(room - 6)} ghp_${'a1B2'.repeat(9)}${'z'.repeat(5_000)}`);
      assert.doesNotMatch(detail, /ghp_/);
    });

    it('holds no overlap text when no waiting item overlaps', async () => {
      using repo = budgetRepo();
      const { call, ws } = await budgetRun(repo.root, ['Feature']);
      await queued(ws, call, ['untouched'], 'Log it.');
      const asked: string[] = [];
      const added = await call('factory_follow_up', followUp, { confirm: async (_title: string, body: string) => (asked.push(body), true) });
      assert.doesNotMatch(asked[0] ?? '', /Overlap with done slices/);
      assert.doesNotMatch(added.content[0]?.text ?? '', /Overlap with done slices/);
      assert.match(added.content[0]?.text ?? '', /^Slice 02 "Polish" is added on .*, with the waiting carried items \(2\)\.\nNext: /);
    });

    /** Slice 02 of a two-slice run changes `other`; the waiting item queued from slice 01 is left in the queue. */
    async function twoDone(ws: Workspace, call: (name: string, params: unknown, ui?: Ui) => Promise<Reply>) {
      await queued(ws, call, ['ok']);
      await withRun(ws, 'demo', run => nextSlice(ws, run));
      commit(ws, 'other');
      await withRun(ws, 'demo', run => { const second = run.slices[1]; if (second !== undefined) second.status = 'done'; });
    }

    it('compares only the observation\'s own slice: a path only another done slice changed gives no overlap', async () => {
      using repo = budgetRepo();
      const { call, ws } = await budgetRun(repo.root, ['Feature', 'Second']);
      await twoDone(ws, call);
      await withRun(ws, 'demo', run => { for (const entry of run.observations) if (entry.id === 'thermo-ok') entry.location = 'other:1'; });
      const state = readRun(ws, 'demo');
      assert.equal(state.observations.find(entry => entry.id === 'thermo-ok')?.slice, '01');
      assert.deepEqual(state.slices.map(item => item.status), ['done', 'done']);
      const asked: string[] = [];
      const added = await call('factory_follow_up', followUp, { confirm: async (_title: string, body: string) => (asked.push(body), true) });
      assert.equal(asked.length, 1);
      assert.doesNotMatch(asked[0] ?? '', /Overlap with done slices/);
      assert.doesNotMatch(added.content[0]?.text ?? '', /Overlap with done slices/);
    });

    it('lists a waiting item whose ledger location has the symbol (path:line) form', async () => {
      using repo = budgetRepo();
      const { call, ws } = await budgetRun(repo.root, ['Feature', 'Second']);
      await twoDone(ws, call);
      await withRun(ws, 'demo', run => { for (const entry of run.observations) if (entry.id === 'thermo-ok') entry.location = 'parse (ok:7)'; });
      const key = `${readRun(ws, 'demo').observations.find(entry => entry.id === 'thermo-ok')?.key}`;
      const added = await call('factory_follow_up', followUp, { confirm: async () => true });
      assert.ok((added.content[0]?.text ?? '').includes(`- ${key} (ok): slice 01 "Feature" changed this file; `));
    });
  });

  it('does not send a paused stall to the retro while carried items wait', async () => {
    using repo = budgetRepo();
    const { call, ws } = await budgetRun(repo.root, ['Feature', 'Second']);
    await greenWithObservation(ws, 1);
    await call('factory_carry', { note: 'Log the parse time.', to: 'end' }, { confirm: async () => true });
    await settleObservations(ws);
    await withRun(ws, 'demo', current => completeSlice(ws, current));
    await withRun(ws, 'demo', current => nextSlice(ws, current));
    commit(ws, 'bad');
    await call('factory_checks', {});
    const paused = await call('factory_checks', {}, { select: async () => 'Pause the run' });
    const text = paused.content[0]?.text ?? '';
    assert.match(text, /The user paused the run\. The fix budget of slice 02 "Second" is used up/);
    assert.match(text, /Carried items wait on the run \(1\), so the retro waits: after \/factory resume, a factory_follow_up slice takes them \(Next: asks for it once every existing slice is done\)\. Stop now\./);
    assert.doesNotMatch(text, /Run the retro now/);
  });
});

describe('active run in a fresh extension copy', () => {
  const SOURCE = { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' };
  const reviewer = (root: string) => ({ ...ctx('sub', 'factory-reviewer'), cwd: root });
  const submit = (root: string, reviewId: string) =>
    load().get('factory_review_submit')?.execute('id', { domain: 'bug', findings: [], reviewId }, undefined, undefined, reviewer(root)) ?? Promise.reject(new Error('no tool'));
  /** Calls factory_start in a new extension copy as the main session `mainId` in the checkout at `root`. */
  const startIn = async (root: string, params: unknown, mainId: string) => {
    const main = { ...ctx('main', 'main'), agent: { ...ctx('main', 'main').agent, id: mainId }, cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
    return load().get('factory_start')?.execute('id', params, undefined, undefined, main);
  };
  /** A reviewer child of `parentId` at turn_end in a new extension copy; the audit records it in the run bound to `root`. */
  const turnEnd = async (root: string, parentId: string) => {
    const handlers = new Map<string, Handler>();
    load({ handlers });
    const child = {
      ...ctx('sub', 'factory-reviewer'),
      agent: { ...ctx('sub', 'factory-reviewer').agent, parentId },
      cwd: root,
      sessionManager: { getSessionId: () => `child-of-${parentId}` },
    };
    await handlers.get('turn_end')?.({}, child);
  };
  const auditedSessions = (root: string, feature: string) => readRun({ config: loadConfig(root), root }, feature).agents.map(agent => agent.sessionId);

  /** Runs one slice to an open review through the tools of one extension copy, then resets the module state: the next `load()` is a copy with no binding, like a worker thread's. */
  async function openReview(root: string) {
    const { ws } = await sliceAtCommit(root);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    resetModuleState();
    return { reviewId, ws };
  }

  it('records factory_review_submit for the open review of the run another copy bound, and refuses another review id', async () => {
    using repo = tempRepo('factory-fresh-submit-', CHECKS_OK);
    const { reviewId, ws } = await openReview(repo.root);

    await assert.rejects(submit(repo.root, 'not-the-review'), /Review not-the-review is not the active review\./);
    assert.match(JSON.stringify(await submit(repo.root, reviewId)), /Recorded 0 bug findings for /);
    assert.equal(readRun(ws, 'demo').slices[0]?.review?.submissions.bug?.agentId, 'factory-reviewer-1');
  });

  it('keeps the workspace the run started with when factory.json moves scratchDir', async () => {
    using repo = tempRepo('factory-fresh-scratch-', CHECKS_OK);
    const { reviewId, ws } = await openReview(repo.root);
    writeFileSync(join(repo.root, '.omp/factory.json'), JSON.stringify({ baseRef: 'main', checks: ['test -f ok'], scratchDir: '.moved' }));

    assert.match(JSON.stringify(await submit(repo.root, reviewId)), /Recorded 0 bug findings for /);
    // The submission landed in the run state the run started with, and nothing was created under the moved scratchDir.
    assert.equal(readRun(ws, 'demo').slices[0]?.review?.submissions.bug?.agentId, 'factory-reviewer-1');
    assert.equal(existsSync(join(repo.root, '.moved')), false);
  });

  it('treats a pointer whose config or feature would leave the repository as no active run', async () => {
    using repo = tempRepo('factory-fresh-tamper-', CHECKS_OK);
    const { reviewId, ws } = await openReview(repo.root);
    const pointer = join(repo.root, '.git', 'software-factory-active-run.json');
    const bound = JSON.parse(readFileSync(pointer, 'utf8')) as { config: { scratchDir: string }; feature: string };

    writeFileSync(pointer, JSON.stringify({ ...bound, config: { ...bound.config, scratchDir: '../elsewhere' } }));
    await assert.rejects(submit(repo.root, reviewId), /No active factory run/);
    writeFileSync(pointer, JSON.stringify({ ...bound, feature: '../demo' }));
    await assert.rejects(submit(repo.root, reviewId), /No active factory run/);
    assert.equal(readRun(ws, 'demo').slices[0]?.review?.submissions.bug, undefined);
  });

  it('tracks implementer compaction in a copy with no binding', async () => {
    using repo = tempRepo('factory-fresh-compaction-', CHECKS_OK);
    const { ws } = await sliceAtCommit(repo.root);
    resetModuleState();
    const handlers = new Map<string, Handler>();
    load({ handlers });

    await handlers.get('auto_compaction_start')?.({}, { ...ctx('sub', 'factory-implementer'), cwd: repo.root, getContextUsage: () => ({ tokens: 1234 }) });

    const slice = readRun(ws, 'demo').slices[0];
    assert.deepEqual([slice?.compactions, slice?.peakContextTokens], [1, 1234]);
  });

  it('audits a child at turn_end in a copy with no binding, and gives each worktree its own run', async () => {
    using repo = tempRepo('factory-fresh-hook-', CHECKS_OK);
    using other = tempDir('factory-fresh-hook-wt-');
    const worktree = join(other.root, 'wt');
    await startIn(repo.root, { feature: 'one', source: SOURCE }, 'main-one');
    sh(repo.root, 'worktree', 'add', '-q', '-b', 'wt', worktree);
    await startIn(worktree, { feature: 'two', source: SOURCE }, 'main-two');
    resetModuleState();

    await turnEnd(worktree, 'main-two');

    assert.deepEqual(auditedSessions(worktree, 'two'), ['child-of-main-two']);
    resetModuleState();
    await turnEnd(repo.root, 'main-one');

    assert.deepEqual(auditedSessions(repo.root, 'one'), ['child-of-main-one']);
    assert.deepEqual(auditedSessions(worktree, 'two'), ['child-of-main-two']);
  });

  it('binds a resumed run, so a copy with no binding audits into it', async () => {
    using repo = tempRepo('factory-fresh-resume-', CHECKS_OK);
    await startIn(repo.root, { feature: 'demo', source: SOURCE }, 'main-start');
    await startIn(repo.root, { feature: 'other', source: SOURCE }, 'main-other');
    await startIn(repo.root, { resume: 'demo' }, 'main-resume');
    resetModuleState();

    await turnEnd(repo.root, 'main-resume');

    assert.deepEqual(auditedSessions(repo.root, 'demo'), ['child-of-main-resume']);
    assert.deepEqual(auditedSessions(repo.root, 'other'), []);
  });

  it('lists the kept open review paths in the resume reply text', async () => {
    using repo = tempRepo('factory-fresh-resume-review-', CHECKS_OK);
    const { reviewId, ws } = await openReview(repo.root);

    const result = await startIn(repo.root, { resume: 'demo' }, 'main-resume');
    const first = result !== null && typeof result === 'object' && 'content' in result && Array.isArray(result.content) ? result.content[0] : undefined;
    const text: string = first !== null && typeof first === 'object' && 'text' in first && typeof first.text === 'string' ? first.text : '';

    const line = text.split('\n').find((candidate: string) => candidate.startsWith(`Open review ${reviewId}: `)) ?? '';
    const paths = reviewPaths(ws, { feature: 'demo' }, reviewId);
    assert.ok(line.includes(`Data file: ${paths.dataFile};`), line);
    assert.ok(line.includes(`Reference dir: ${paths.referenceDir};`), line);
    assert.ok(line.includes(`Findings dir: ${paths.findingsDir};`), line);
    assert.match(line, /domains with no submission: .*\bbug\b.*\bscope\b.*; validation submitted: no$/);
  });

  /** A run bound in `root` whose state directory was then deleted, in a copy with no binding. */
  const startThenDeleteState = async (root: string) => {
    await startIn(root, { feature: 'demo', source: SOURCE }, 'main-start');
    rmSync(join(root, loadConfig(root).scratchDir, 'demo'), { force: true, recursive: true });
    resetModuleState();
  };

  const RESUME_NEXT = 'Every slice is done. Run the retro (skill://retro) and record it with factory_retro.';
  const RESUME_HINT = 'The factory tools are not loaded: call factory_start with resume: "demo" first. ';

  /** A running "demo" run in a fresh module state, with the extension loaded with `initialActive` tools active, or the real startup tools by default. */
  const resumeSetup = async (prefix: string, initialActive?: string[]) => {
    const repo = tempRepo(prefix, CHECKS_OK);
    await startIn(repo.root, { feature: 'demo', source: SOURCE }, 'main-start');
    await withRun({ config: loadConfig(repo.root), root: repo.root }, 'demo', run => { run.status = 'running'; });
    resetModuleState();
    const handlers = new Map<string, Handler>();
    const commands = new Map<string, Command>();
    const { tools, activeTools } = loadWithActiveTools({ commands, handlers, initialActive });
    const notices: string[] = [];
    const main = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, editor: async () => 'true', notify: (message: string) => notices.push(message) } };
    const stop = async () => ((await handlers.get('session_stop')?.({ session_id: 'session', messages: [], type: 'session_stop' }, main)) as { reason: string }).reason;
    const active = activeTools;
    return { active, commands, main, notices, stop, tools, [Symbol.dispose]: () => repo[Symbol.dispose]() };
  };

  it('tells the orchestrator to resume in the stop block reason and /factory status while the factory tools are not loaded, and not once they are', async () => {
    using setup = await resumeSetup('factory-fresh-resume-hint-');
    const { active, commands, main, notices, stop, tools } = setup;

    assert.deepEqual(active(), ['factory_start']);
    assert.equal(await stop(), `${RESUME_HINT}Software factory run "demo" is not finished. Next: ${RESUME_NEXT}`);
    await commands.get('factory')?.handler('status', main);
    assert.equal(notices.at(-1), `Active run: demo: ${RESUME_HINT}${RESUME_NEXT}\nRuns: demo`);

    await tools.get('factory_start')?.execute('id', { resume: 'demo' }, undefined, undefined, main);
    for (const name of ['factory_start', ...ORCHESTRATION_TOOLS]) assert.ok(active().includes(name), name);
    assert.equal(await stop(), `Software factory run "demo" is not finished. Next: ${RESUME_NEXT}`);
    await commands.get('factory')?.handler('status', main);
    assert.doesNotMatch(notices.at(-1) ?? '', /factory_start/);
  });

  it('replaces the default active tools with an explicit initialActive, including an empty list', async () => {
    for (const initialActive of [[], ['x']]) {
      const { activeTools } = loadWithActiveTools({ initialActive });
      assert.deepEqual(activeTools(), initialActive);
    }
  });

  it('tells the orchestrator to resume when any single orchestration tool is not loaded', async () => {
    for (const missing of ORCHESTRATION_TOOLS) {
      using setup = await resumeSetup('factory-fresh-resume-hint-partial-', ['factory_start', ...ORCHESTRATION_TOOLS.filter(name => name !== missing)]);

      assert.equal(await setup.stop(), `${RESUME_HINT}Software factory run "demo" is not finished. Next: ${RESUME_NEXT}`, `missing ${missing}`);
    }
  });

  it('starts a new run when the pointer names a run whose state is gone, and rebinds the pointer', async () => {
    using repo = tempRepo('factory-fresh-stale-start-', CHECKS_OK);
    await startThenDeleteState(repo.root);

    await startIn(repo.root, { feature: 'next', source: SOURCE }, 'main-next');
    resetModuleState();
    await turnEnd(repo.root, 'main-next');

    assert.deepEqual(auditedSessions(repo.root, 'next'), ['child-of-main-next']);
  });

  it('allows a stop when the pointer names a run whose state is gone', async () => {
    using repo = tempRepo('factory-fresh-stale-stop-', CHECKS_OK);
    await startThenDeleteState(repo.root);
    const handlers = new Map<string, Handler>();
    load({ handlers });
    const main = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, ui: { notify() {} } };

    assert.equal(await handlers.get('session_stop')?.({ session_id: 'session' }, main), undefined);
  });

  it('shows the bound feature and the read error in /factory status when its state is gone', async () => {
    using repo = tempRepo('factory-fresh-stale-status-', CHECKS_OK);
    await startThenDeleteState(repo.root);
    const commands = new Map<string, Command>();
    load({ commands });
    const notices: string[] = [];
    const main = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, ui: { notify: (message: string) => notices.push(message) } };

    await commands.get('factory')?.handler('status', main);

    assert.match(notices.join('\n'), /Active run: demo: .*state unreadable \(.*ENOENT/);
  });

  /** How many times the pointer file is read while `call` runs. */
  async function pointerReads(call: () => Promise<unknown>) {
    const original = fs.readFileSync;
    let reads = 0;
    mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]).endsWith('software-factory-active-run.json')) reads += 1;
      return original(...args);
    });
    syncBuiltinESMExports();
    try {
      await call();
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    return reads;
  }

  it('reads the pointer file once per tool call, for a bound tool and for factory_start', async () => {
    using repo = tempRepo('factory-fresh-pointer-once-', CHECKS_OK);
    await startThenDeleteState(repo.root);
    const main = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
    const start = load().get('factory_start');

    assert.equal(await pointerReads(async () => start?.execute('id', { feature: 'next', source: SOURCE }, undefined, undefined, main)), 1);
    resetModuleState();
    const status = load().get('factory_status');
    assert.equal(await pointerReads(async () => status?.execute('id', {}, undefined, undefined, main)), 1);
  });

  it('returns without throwing from turn_end and auto_compaction_start for an implementer whose bound run state is gone', async () => {
    using repo = tempRepo('factory-fresh-stale-track-', CHECKS_OK);
    await startThenDeleteState(repo.root);
    const handlers = new Map<string, Handler>();
    load({ handlers });
    const implementer = { ...ctx('sub', 'factory-implementer'), cwd: repo.root, getContextUsage: () => ({ tokens: 1234 }), sessionManager: { getSessionId: () => 'child' } };

    for (const name of ['auto_compaction_start', 'turn_end']) {
      const handler = handlers.get(name);
      assert.ok(handler, `${name} handler is registered`);
      await assert.doesNotReject(async () => handler({}, implementer));
    }
  });

  it('uses the bound workspace for /factory submit with no argument after scratchDir moved', async () => {
    using repo = tempRepo('factory-fresh-submit-cmd-', CHECKS_OK);
    await startIn(repo.root, { feature: 'demo', source: SOURCE }, 'main-start');
    resetModuleState();
    writeFileSync(join(repo.root, '.omp/factory.json'), JSON.stringify({ baseRef: 'main', checks: ['test -f ok'], scratchDir: '.moved' }));
    const commands = new Map<string, Command>();
    load({ commands });
    const asked: string[] = [];
    const messages: string[] = [];
    const ui = {
      confirm: async (title: string, message: string) => {
        asked.push(title);
        messages.push(message);
        return false;
      },
      notify() {},
      setStatus() {},
    };
    const main = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, ui };

    await commands.get('factory')?.handler('submit', main);

    // It read the run from the original scratchDir to build the dialog, and created nothing under the moved one.
    assert.deepEqual(asked, ['Open draft PRs?']);
    assert.match(messages[0] ?? '', /Each slice PR title is set to "<feature>: NN <slice title>", overwriting a title edited by hand\./);
    assert.equal(existsSync(join(repo.root, '.moved')), false);
  });
});

describe('factory_start git architecture warning', () => {
  const run = async (root: string, params: unknown, checkGit: () => string | undefined) => {
    const main = { ...ctx('main', 'main'), cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
    return JSON.stringify(await load({ checkGit }).get('factory_start')?.execute('id', params, undefined, undefined, main));
  };
  const source = { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' };

  it('adds the warning line to a new run reply and to a resume reply', async () => {
    using repo = tempRepo('factory-gitwarn-', CHECKS_OK);
    const started = await run(repo.root, { feature: 'demo', source }, () => 'WARN-GIT');
    assert.match(started, /WARN-GIT/);
    const resumed = await run(repo.root, { resume: 'demo' }, () => 'WARN-GIT');
    assert.match(resumed, /WARN-GIT/);
  });

  it('leaves the reply without a warning when the check finds none, and never fails when it throws', async () => {
    using repo = tempRepo('factory-gitwarn-none-', CHECKS_OK);
    assert.doesNotMatch(await run(repo.root, { feature: 'demo', source }, () => undefined), /WARN-GIT/);
    const resumed = await run(repo.root, { resume: 'demo' }, () => { throw new Error('boom'); });
    assert.match(resumed, /Run \\"demo\\"/);
  });

  it('/factory checks saves and announces the list without repeated commands', async () => {
    using repo = tempRepo('factory-checks-dedupe-', { 'README.md': 'x\n' });
    const commands = new Map<string, Command>();
    load({ commands });
    const notices: string[] = [];
    const main = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, editor: async () => 'a\nb\na', notify: (message: string) => notices.push(message) } };
    await commands.get('factory')?.handler('checks', main);
    assert.match(notices.at(-1) ?? '', /^Saved checks: a; b\. /);
    assert.deepEqual(JSON.parse(readFileSync(join(repo.root, '.scratch', 'checks.json'), 'utf8')).checks, ['a', 'b']);
  });

  it('a headless start with no configured checks saves the detected checks and records the gate checks (auto) decision naming them', async () => {
    using repo = tempRepo('factory-headless-auto-checks-', { 'package.json': JSON.stringify({ scripts: { lint: 'x', test: 'y' } }), 'ticket.md': '# Add the widget\n\nBuild it.\n' });
    const commands = new Map<string, Command>();
    load({ commands });
    const main = { ...ctx('main', 'main'), cwd: repo.root, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
    await commands.get('factory')?.handler('headless ticket.md', main);
    const ws = { config: loadConfig(repo.root), root: repo.root };
    const saved = JSON.parse(readFileSync(join(repo.root, '.scratch', 'checks.json'), 'utf8')).checks as string[];
    assert.ok(saved.length > 0);
    assert.deepEqual(readRun(ws, 'ticket').events.filter(event => event.kind === 'autonomous').map(event => event.detail), [`gate checks (auto): saved the detected checks: ${saved.join('; ')}`]);
  });

  it('does not run the check for /factory headless', async () => {
    using repo = tempRepo('factory-gitwarn-headless-', CHECKS_OK);
    writeFileSync(join(repo.root, 'demo.md'), '# Demo\n\nDo it\n');
    const commands = new Map<string, Command>();
    let calls = 0;
    load({ checkGit: () => { calls += 1; return 'WARN-GIT'; }, commands });
    const main = { ...ctx('main', 'main'), cwd: repo.root, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
    await commands.get('factory')?.handler('headless demo.md', main);
    assert.equal(calls, 0);
  });
});
