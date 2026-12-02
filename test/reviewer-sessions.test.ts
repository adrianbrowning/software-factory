import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { ctx, type Handler, load } from './extension.ts';
import { commit, sh, tempDir, tempRepo } from './helpers.ts';
import { loadConfig } from '../src/config.ts';
import { resetModuleState } from '../src/index.ts';
import { discardReview, readRun, REVIEW_DOMAINS, withRun } from '../src/run.ts';
import { runChecks, startReview } from '../src/review.ts';
import { approvePlan, nextSlice, planSlices } from '../src/workflow.ts';

beforeEach(() => resetModuleState());

const FILES = { '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: ['test -f ok'] }) };
const SOURCE = { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' };
const RESUME_MAIN = 'main-resume';

type Details = { openReview?: { reviewId: string; missingDomains: string[]; runningReviewers: { agentId: string; domain: string }[] } };

/** Calls factory_start in a new extension copy as the main session `mainId` in the checkout at `root`. */
async function startIn(root: string, params: unknown, mainId: string) {
  const base = ctx('main', 'main');
  const main = { ...base, agent: { ...base.agent, id: mainId }, cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
  const result = await load().get('factory_start')?.execute('id', params, undefined, undefined, main);
  // The fake returns the tool's reply as unknown; its shape is the reply() shape of src/tool-replies.ts.
  const reply = result as { content: { text: string }[]; details: Details };
  return { details: reply.details, text: reply.content[0]?.text ?? '' };
}

/** A resume reply (a new extension copy, main agent `main-resume`) of the run "demo" bound in `root`. */
const resume = (root: string) => startIn(root, { resume: 'demo' }, RESUME_MAIN);

/** The run "demo" with one slice that has an open review covering every domain except those in `skip` (none by default), bound to the main session `main-start`. */
async function openReview(root: string, skip: { domain: (typeof REVIEW_DOMAINS)[number]; reason: string }[] = []) {
  await startIn(root, { feature: 'demo', source: SOURCE }, 'main-start');
  const ws = { config: loadConfig(root), root };
  const inputs = [{ acceptance: ['works'], blockedBy: [], estimateTokens: 500, seams: ['cli'], title: 'Feature', whatToBuild: 'Feature' }];
  await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, inputs)));
  await withRun(ws, 'demo', run => nextSlice(ws, run));
  writeFileSync(join(root, 'ok'), 'x\n');
  sh(root, 'add', 'ok');
  commit(ws, 'add ok');
  await withRun(ws, 'demo', run => runChecks(ws, run));
  const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run, skip));
  resetModuleState();
  return { reviewId, ws };
}

/** The factory-reviewer child hooks of one new extension copy, and a child context for each agent id. */
function reviewerHooks(root: string) {
  const handlers = new Map<string, Handler>();
  load({ handlers });
  const child = (agentId: string, parentId = RESUME_MAIN, name = 'factory-reviewer') => ({
    ...ctx('sub', name),
    agent: { ...ctx('sub', name).agent, id: agentId, parentId },
    cwd: root,
    sessionManager: { getSessionId: () => `session-${agentId}` },
  });
  const fire = (event: string, payload: object, context: unknown) => handlers.get(event)?.({ type: event, ...payload }, context);
  return {
    child,
    end: (context: unknown, willContinue?: true) => fire('agent_end', { messages: [], willContinue }, context),
    shutdown: (context: unknown) => fire('session_shutdown', {}, context),
    start: (context: unknown, prompt: string) => fire('before_agent_start', { prompt, systemPrompt: [] }, context),
  };
}

const promptFor = (reviewId: string, domain: string) => `Review id: ${reviewId}\nDomain: ${domain}\nData file: /x/data.md`;

/** Binds the resume to the main session `main-resume`, so child hooks of a new copy find the run. */
async function resumed(root: string) {
  await resume(root);
  resetModuleState();
}

describe('resume names the reviewers of an open review that still run', () => {
  it('lists a running reviewer after the domains with no submission, and keeps the line ending', async () => {
    using repo = tempRepo('factory-reviewers-', FILES);
    const { reviewId } = await openReview(repo.root);
    await resumed(repo.root);
    const hooks = reviewerHooks(repo.root);

    await hooks.start(hooks.child('rev-bug'), promptFor(reviewId, 'bug'));
    const { details, text } = await resume(repo.root);

    const line = text.split('\n').find(candidate => candidate.startsWith(`Open review ${reviewId}: `)) ?? '';
    assert.match(line, /; domains with no submission: [^;]*\bbug\b[^;]*\bscope\b[^;]*; still running in this omp process \(do not spawn again\): bug \(agent rev-bug\); validation submitted: no$/);
    assert.deepEqual(details.openReview?.runningReviewers, [{ agentId: 'rev-bug', domain: 'bug' }]);
    assert.ok(details.openReview?.missingDomains.includes('bug'), 'bug stays a domain with no submission');
  });

  it('tells the Next line to spawn only the domains without a running reviewer, and to spawn nothing when all run', async () => {
    using repo = tempRepo('factory-reviewers-next-', FILES);
    const { reviewId } = await openReview(repo.root, REVIEW_DOMAINS.filter(domain => !['bug', 'scope', 'testing'].includes(domain)).map(domain => ({ domain, reason: 'docs only' })));
    await resumed(repo.root);
    const hooks = reviewerHooks(repo.root);

    await hooks.start(hooks.child('rev-bug'), promptFor(reviewId, 'bug'));
    const one = (await resume(repo.root)).text.split('\n').find(line => line.startsWith('Next: ')) ?? '';
    assert.match(one, /spawn only the reviewers for the domains with no submission and no running reviewer \(testing, scope\); wait for the running reviewers \(bug\)/);
    assert.match(one, /wait for the running reviewers \(bug\)/);
    assert.doesNotMatch(one, /spawn only the reviewers for the domains with no submission \(/);

    await hooks.start(hooks.child('rev-scope'), promptFor(reviewId, 'scope'));
    const both = (await resume(repo.root)).text.split('\n').find(line => line.startsWith('Next: ')) ?? '';
    assert.match(both, /spawn only the reviewers for the domains with no submission and no running reviewer \(testing\); wait for the running reviewers \(bug, scope\), then the validator/);

    await hooks.start(hooks.child('rev-testing'), promptFor(reviewId, 'testing'));
    const all = (await resume(repo.root)).text.split('\n').find(line => line.startsWith('Next: ')) ?? '';
    assert.match(all, /spawn no reviewer; wait for the running reviewers \(testing, bug, scope\), then the validator/);
  });

  it('stops listing a reviewer after its agent_end, or its session_shutdown, but not after an agent_end that will continue', async () => {
    using repo = tempRepo('factory-reviewers-end-', FILES);
    const { reviewId } = await openReview(repo.root);
    await resumed(repo.root);
    const hooks = reviewerHooks(repo.root);
    const bug = hooks.child('rev-bug');
    const scope = hooks.child('rev-scope');
    await hooks.start(bug, promptFor(reviewId, 'bug'));
    await hooks.start(scope, promptFor(reviewId, 'scope'));
    const running = async () => (await resume(repo.root)).details.openReview?.runningReviewers.map(entry => entry.domain);

    assert.deepEqual(await running(), ['bug', 'scope']);
    await hooks.end(bug, true);
    assert.deepEqual(await running(), ['bug', 'scope']);
    await hooks.end(bug);
    assert.deepEqual(await running(), ['scope']);
    const { text } = await resume(repo.root);
    assert.match(text, /still running in this omp process \(do not spawn again\): scope \(agent rev-scope\); validation submitted: no/);
    await hooks.shutdown(scope);
    assert.deepEqual(await running(), []);
    assert.doesNotMatch((await resume(repo.root)).text, /still running/);
  });

  it('lists no reviewer that another omp process recorded, or whose domain already has a submission', async () => {
    using repo = tempRepo('factory-reviewers-scope-', FILES);
    const { reviewId, ws } = await openReview(repo.root);
    await resumed(repo.root);
    const hooks = reviewerHooks(repo.root);
    await hooks.start(hooks.child('rev-bug'), promptFor(reviewId, 'bug'));
    await hooks.start(hooks.child('rev-scope'), promptFor(reviewId, 'scope'));

    const reviewer = { ...ctx('sub', 'factory-reviewer'), cwd: repo.root };
    await load().get('factory_review_submit')?.execute('id', { domain: 'scope', findings: [], fixItems: [], reviewId }, undefined, undefined, reviewer);
    await withRun(ws, 'demo', run => {
      const bug = run.slices[0]?.review?.reviewers.find(record => record.domain === 'bug');
      assert.equal(bug?.processId, process.pid);
      if (bug !== undefined) bug.processId = process.pid + 1;
    });

    const { details, text } = await resume(repo.root);
    assert.deepEqual(details.openReview?.runningReviewers, []);
    assert.doesNotMatch(text, /still running/);
  });

  it('records a reviewer only for the one domain and review its prompt names, and reads CRLF prompts', async () => {
    using repo = tempRepo('factory-reviewers-prompts-', FILES);
    const { reviewId, ws } = await openReview(repo.root, [{ domain: 'security', reason: 'no input handling' }]);
    await resumed(repo.root);
    const hooks = reviewerHooks(repo.root);
    const rejected = [
      `Review id ${reviewId}\nDomain: bug`,
      `Review id: ${reviewId}\nDomain: bug scope`,
      `Review id: ${reviewId}\nDomain: security`,
      'Review id: other-r9\nDomain: bug',
      `Review id: ${reviewId}\nbug`,
      `Review id: ${reviewId}`,
    ];
    for (const [index, prompt] of rejected.entries()) await hooks.start(hooks.child(`rev-${index}`), prompt);
    await hooks.start(hooks.child('rev-other-name', RESUME_MAIN, 'factory-implementer'), promptFor(reviewId, 'bug'));
    await hooks.start(hooks.child('rev-other-parent', 'someone-else'), promptFor(reviewId, 'bug'));
    assert.deepEqual((await resume(repo.root)).details.openReview?.runningReviewers, []);
    assert.deepEqual(readRun(ws, 'demo').slices[0]?.review?.reviewers, []);

    await hooks.start(hooks.child('rev-crlf'), `Review id: ${reviewId}\r\nDomain: bug\r\n`);
    assert.deepEqual((await resume(repo.root)).details.openReview?.runningReviewers, [{ agentId: 'rev-crlf', domain: 'bug' }]);
  });

  it('starts a review opened after a discarded one with no reviewer records', async () => {
    using repo = tempRepo('factory-reviewers-discard-', FILES);
    const { reviewId, ws } = await openReview(repo.root);
    await resumed(repo.root);
    const hooks = reviewerHooks(repo.root);
    await hooks.start(hooks.child('rev-bug'), promptFor(reviewId, 'bug'));
    assert.deepEqual((await resume(repo.root)).details.openReview?.runningReviewers, [{ agentId: 'rev-bug', domain: 'bug' }]);

    await withRun(ws, 'demo', run => {
      const slice = run.slices[0];
      if (slice !== undefined) discardReview(run, slice, 'test');
    });
    const { reviewId: next } = await withRun(ws, 'demo', run => startReview(ws, run, []));

    const { details, text } = await resume(repo.root);
    assert.notEqual(next, reviewId);
    assert.equal(details.openReview?.reviewId, next);
    assert.deepEqual(details.openReview?.runningReviewers, []);
    assert.doesNotMatch(text, /still running/);
  });

  it('records the end of a reviewer after another main session resumed the run, and keeps runningReviewers out of factory_status', async () => {
    using repo = tempRepo('factory-reviewers-rebind-', FILES);
    const { reviewId } = await openReview(repo.root);
    await resumed(repo.root);
    const hooks = reviewerHooks(repo.root);
    const bug = hooks.child('rev-bug');
    await hooks.start(bug, promptFor(reviewId, 'bug'));
    await startIn(repo.root, { resume: 'demo' }, 'main-second');
    resetModuleState();
    const later = reviewerHooks(repo.root);

    const base = ctx('main', 'main');
    const status = await load().get('factory_status')?.execute('id', {}, undefined, undefined, { ...base, cwd: repo.root });
    assert.doesNotMatch(JSON.stringify(status), /runningReviewers/);
    await later.end(bug);

    assert.deepEqual((await startIn(repo.root, { resume: 'demo' }, 'main-third')).details.openReview?.runningReviewers, []);
  });

  it('leaves the reply as before when no reviewer runs', async () => {
    using repo = tempRepo('factory-reviewers-none-', FILES);
    const { reviewId } = await openReview(repo.root);

    const { details, text } = await resume(repo.root);

    const line = text.split('\n').find(candidate => candidate.startsWith(`Open review ${reviewId}: `)) ?? '';
    assert.doesNotMatch(line, /still running/);
    assert.deepEqual(details.openReview?.runningReviewers, []);
  });

  it('does nothing and never throws outside a run, outside a git repo, or when the run state is gone', async () => {
    using plain = tempRepo('factory-reviewers-norun-', FILES);
    using outside = tempDir('factory-reviewers-outside-');
    using gone = tempRepo('factory-reviewers-gone-', FILES);
    const { reviewId } = await openReview(gone.root);
    await resumed(gone.root);
    rmSync(join(gone.root, loadConfig(gone.root).scratchDir, 'demo'), { force: true, recursive: true });
    resetModuleState();

    for (const root of [plain.root, outside.root, gone.root]) {
      const hooks = reviewerHooks(root);
      const child = hooks.child('rev-bug');
      await hooks.start(child, promptFor(reviewId, 'bug'));
      await hooks.end(child);
      await hooks.shutdown(child);
    }
    assert.equal(readRunOrUndefined(plain.root), undefined);
    assert.equal(readRunOrUndefined(gone.root), undefined);
    assert.equal(existsSync(join(plain.root, loadConfig(plain.root).scratchDir)), false);
    assert.equal(existsSync(join(gone.root, loadConfig(gone.root).scratchDir, 'demo')), false);
  });
});

function readRunOrUndefined(root: string) {
  try {
    return readRun({ config: loadConfig(root), root }, 'demo');
  } catch {
    return undefined;
  }
}
