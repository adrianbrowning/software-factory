import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, it } from 'node:test';
import { ctx, load } from './extension.ts';
import { loadConfig } from '../src/config.ts';
import { resetModuleState } from '../src/index.ts';
import { type Finding, readRun, REVIEW_DOMAINS, statePath, withRun, type Workspace } from '../src/run.ts';
import { approvePlan, nextAction, nextSlice, planSlices } from '../src/workflow.ts';
import { commit, finding, slice, tempRepo } from './helpers.ts';

beforeEach(() => resetModuleState());

type Reply = { content: { text: string }[]; details?: { dataFile?: string; domains?: string[]; reviewId?: string } };

/** A run with slice Feature (a test seam, so testing always reviews) and Second, driven through the registered tools. */
async function setup(root: string) {
  const tools = load();
  const call = async (name: string, params: unknown, agent: 'main' | 'factory-implementer' | 'factory-reviewer' | 'factory-review-validator' = 'main') => {
    const caller = { ...ctx(agent === 'main' ? 'main' : 'sub', agent), cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return (await tool.execute('id', params, undefined, undefined, caller)) as Reply;
  };
  await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
  const ws: Workspace = { config: loadConfig(root), root };
  await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, [slice('Feature'), slice('Second', ['Feature'])])));
  await withRun(ws, 'demo', run => nextSlice(ws, run));
  commit(ws, 'ok');
  await call('factory_checks', {});

  /** Every domain of `domains` submits (its own findings, else none), the validator keeps `keep` and drops the rest, then the review is recorded. */
  const finish = async (domains: string[], findings: Finding[], keep: string[], record = true) => {
    const reviewId = readRun(ws, 'demo').slices[0]?.review?.id ?? assert.fail('no review');
    for (const domain of domains) {
      const own = findings.filter(item => item.domain === domain);
      await call('factory_review_submit', { domain, findings: own, reviewId, ...(domain === 'scope' ? { fixItems: readRun(ws, 'demo').slices[0]?.fixItems.map(item => ({ id: item.id, reason: 'fixed in the diff', status: 'fixed' })) ?? [] } : {}) }, 'factory-reviewer');
    }
    const dropped = findings.filter(item => !keep.includes(item.id)).map(item => ({ id: item.id, reason: 'outside the fix diff' }));
    await call('factory_review_validate', { dropped, keep, reviewId }, 'factory-review-validator');
    return record ? call('factory_review_record', {}) : undefined;
  };
  const open = async (params: unknown = { skip: [] }) => {
    const opened = await call('factory_review_start', params);
    return { dataFile: opened.details?.dataFile ?? assert.fail('no data file'), domains: [...(opened.details?.domains ?? [])].sort(), reviewId: opened.details?.reviewId ?? '' };
  };
  /** Opens a review of the committed work that blocks on `blocking` and goes to the fix loop. */
  const red = async (blocking: Finding) => {
    const opened = await open();
    await finish(opened.domains, [blocking], [blocking.id]);
    return opened;
  };
  return { call, finish, open, red, ws };
}

const repo = () => tempRepo('factory-targeted-', { '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: ['test -f ok'] }) });
const targetedSection = (file: string) => /## TARGETED REVIEW\n([\s\S]*?)\n## /.exec(readFileSync(file, 'utf8'))?.[1] ?? assert.fail('no TARGETED REVIEW section');
const sorted = (...domains: string[]) => [...domains].sort();
/** The domains of a full review of the test repo: the factory path rules skip these three for its one plain file. */
const FULL_DOMAINS = REVIEW_DOMAINS.filter(domain => !['react-ts', 'test-validity', 'devops'].includes(domain));
/** Reds the first review on `security`, fixes it and goes green on the targeted review: the next review is the full one after a targeted green. */
async function targetedGreen(setupResult: Awaited<ReturnType<typeof setup>>) {
  const { call, finish, open, red, ws } = setupResult;
  await red(finding('security', 'high', 'leak'));
  commit(ws, 'second.txt', 'a\nb\n');
  await call('factory_checks', {});
  const targeted = await open();
  await finish(targeted.domains, [], []);
  return targeted;
}


describe('targeted re-review', () => {
  it('opens a targeted review of the failing domains plus bug, scope and testing after a red review, and says so in the data file with the fix diff', async () => {
    using dir = repo();
    const { call, open, red, ws } = await setup(dir.root);
    const first = await red(finding('security', 'high', 'leak'));
    assert.ok(first.domains.length > 4, 'the first review is a full one');
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});

    const targeted = await open({ skip: [{ domain: 'security', reason: 'the orchestrator skip list applies only to a full review' }] });
    assert.deepEqual(targeted.domains, sorted('security', 'bug', 'scope', 'testing'));
    const data = readFileSync(targeted.dataFile, 'utf8');
    assert.match(data, /## TARGETED REVIEW\n/);
    assert.match(/## TARGETED REVIEW\n([\s\S]*?)\n## /.exec(data)?.[1] ?? '', new RegExp(`This review follows review ${first.reviewId}`));
    assert.match(targetedSection(targeted.dataFile), /- second\.txt: 1-2\n/, 'the fix diff changed lines are listed');
    assert.doesNotMatch(/## TARGETED REVIEW\n([\s\S]*?)\n## /.exec(data)?.[1] ?? '', /- ok: /, 'lines of the slice outside the fix diff are not listed');
    assert.match(data, /add second\.txt/, 'the commits of the fix diff are listed');
  });

  it('starts the data file of a full review and of a targeted review with one advisor note that scopes notes to the watched role', async () => {
    using dir = repo();
    const { call, open, red, ws } = await setup(dir.root);
    const first = await red(finding('security', 'high', 'leak'));
    const full = readFileSync(first.dataFile, 'utf8');
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});
    const targeted = readFileSync((await open()).dataFile, 'utf8');
    assert.match(targeted, /## TARGETED REVIEW\n/);
    for (const data of [full, targeted]) {
      assert.ok(data.startsWith('## FOR THE ADVISOR\n'));
      assert.equal(data.split('## FOR THE ADVISOR').length, 2);
      assert.ok(data.indexOf('## FOR THE ADVISOR') < data.indexOf('## PR METADATA'));
      const note = /## FOR THE ADVISOR\n([\s\S]*?)\n## PR METADATA/.exec(data)?.[1] ?? '';
      assert.match(note, /factory-reviewer/);
      assert.match(note, /factory-review-validator/);
      assert.match(note, /Scope each note to the role/);
      assert.match(note, /factory_review_submit/);
      assert.match(note, /fixItems/);
      assert.match(note, /skill:\/\/<name>/);
      assert.match(note, /~\/\.claude\/skills\/<name>/);
      assert.match(note, /factory_review_validate/);
      assert.match(note, /empty findings list is a valid submission/);
    }
  });

  it('a fresh slice review is full', async () => {
    using dir = repo();
    const { open } = await setup(dir.root);
    const first = await open({ skip: [] });
    assert.doesNotMatch(readFileSync(first.dataFile, 'utf8'), /## TARGETED REVIEW/);
  });

  it('keeps an observation only on a fix diff line: the validator must drop one outside it, and blocking findings anywhere count', async () => {
    using dir = repo();
    const { call, finish, open, red, ws } = await setup(dir.root);
    await red(finding('security', 'high', 'leak'));
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});
    const targeted = await open();
    const inside = { ...finding('bug', 'observation', 'inside'), path: 'second.txt' };
    const outside = finding('bug', 'observation', 'outside');
    const blockingElsewhere = finding('security', 'high', 'still');

    // The reviewers' submissions are accepted; factory_review_validate refuses a validation that keeps the observation outside the fix diff, and the validator corrects it.
    await assert.rejects(finish(targeted.domains, [inside, outside, blockingElsewhere], [inside.id, outside.id, blockingElsewhere.id]), /outside the fix diff[\s\S]*bug-outside/);
    const reviewId = targeted.reviewId;
    await call('factory_review_validate', { dropped: [{ id: outside.id, reason: 'outside the fix diff' }], keep: [inside.id, blockingElsewhere.id], reviewId }, 'factory-review-validator');
    const recorded = await call('factory_review_record', {});
    assert.match(recorded?.content[0]?.text ?? '', /1 blocking findings/, 'a blocking finding outside the fix diff still blocks');
    assert.equal(readRun(ws, 'demo').slices[0]?.phase, 'fix');
  });

  it('refuses a validation that downgrades a blocking finding outside the fix diff to a kept observation', async () => {
    using dir = repo();
    const { call, open, red, ws } = await setup(dir.root);
    await red(finding('security', 'high', 'leak'));
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});
    const targeted = await open();
    const reviewId = targeted.reviewId;
    const blocking = finding('security', 'high', 'old');
    for (const domain of targeted.domains) {
      await call('factory_review_submit', { domain, findings: domain === 'security' ? [blocking] : [], reviewId, ...(domain === 'scope' ? { fixItems: readRun(ws, 'demo').slices[0]?.fixItems.map(item => ({ id: item.id, reason: 'fixed', status: 'fixed' })) } : {}) }, 'factory-reviewer');
    }
    await assert.rejects(
      call('factory_review_validate', { downgrade: [{ id: blocking.id, reason: 'minor' }], dropped: [], keep: [], reviewId }, 'factory-review-validator'),
      /outside the fix diff/,
    );
  });

  it('lists only the changed line of a fix diff, and refuses keeping an observation on an unchanged line two lines away', async () => {
    using dir = repo();
    const { call, finish, open, ws } = await setup(dir.root);
    const original = Array.from({ length: 12 }, (_, index) => `line${index + 1}`);
    commit(ws, 'lines.txt', `${original.join('\n')}\n`);
    await call('factory_checks', {});
    const opened = await open();
    await finish(opened.domains, [finding('security', 'high', 'leak')], [finding('security', 'high', 'leak').id]);
    commit(ws, 'lines.txt', `${original.map((text, index) => (index === 5 ? 'changed' : text)).join('\n')}\n`);
    await call('factory_checks', {});
    const targeted = await open();
    const data = readFileSync(targeted.dataFile, 'utf8');
    assert.match(data, /- lines\.txt: 6(-6)?\n/, 'only the changed line is listed');
    const near = { ...finding('bug', 'observation', 'near'), line: 8, path: 'lines.txt' };
    await assert.rejects(finish(targeted.domains, [near], [near.id]), /outside the fix diff[\s\S]*bug-near/);
    const last = { ...finding('bug', 'observation', 'last'), line: 6, path: 'lines.txt' };
    await finish(targeted.domains, [last], [last.id], false);
  });

  it('allows a full review on the same commit after a targeted green, and completes only after the full one is green', async () => {
    using dir = repo();
    const { call, finish, open, red, ws } = await setup(dir.root);
    await red(finding('security', 'high', 'leak'));
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});
    assert.match(nextAction(readRun(ws, 'demo')), /targeted review[\s\S]*factory_review_start with no skips[\s\S]*picks the domains/);
    const targeted = await open();
    const green = await finish(targeted.domains, [], []);
    assert.match(green?.content[0]?.text ?? '', /Review is green/);
    assert.match(nextAction(readRun(ws, 'demo')), /targeted[\s\S]*factory_review_start/);

    await assert.rejects(call('factory_complete_slice', {}), /full review/);
    const before = readRun(ws, 'demo').slices[0]?.checked?.sha;
    const full = await open({ skip: [] });
    assert.deepEqual(full.domains, sorted(...FULL_DOMAINS.filter(domain => !['security', 'bug', 'scope', 'testing'].includes(domain))), 'the review after a targeted green runs only the domains the targeted review did not run');
    assert.doesNotMatch(readFileSync(full.dataFile, 'utf8'), /## TARGETED REVIEW/);
    assert.equal(readRun(ws, 'demo').slices[0]?.checked?.sha, before, 'on the same commit, with no new checks');
    await assert.rejects(call('factory_complete_slice', {}), /The slice has no green review yet/);
    await finish(full.domains, [], []);
    assert.match((await call('factory_complete_slice', {})).content[0]?.text ?? '', /Slice 01 is done/);
  });

  it('goes back to targeted rounds when the full review after a targeted green blocks', async () => {
    using dir = repo();
    const { call, finish, open, red, ws } = await setup(dir.root);
    await red(finding('security', 'high', 'leak'));
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});
    await finish((await open()).domains, [], []);
    const full = await open({ skip: [] });
    await finish(full.domains, [finding('thermo', 'high', 'naming')], ['thermo-naming']);
    commit(ws, 'third.txt');
    await call('factory_checks', {});
    assert.deepEqual((await open()).domains, sorted('thermo', 'bug', 'scope', 'testing'));
  });

  it('lets a slice complete after a full green and a targeted green of an observation fix round only', async () => {
    using dir = repo();
    const { call, finish, open, ws } = await setup(dir.root);
    const full = await open({ skip: [] });
    await finish(full.domains, [finding('thermo', 'observation', 'naming')], ['thermo-naming']);
    await call('factory_fix', { observations: ['thermo-naming'], reason: 'tidy' });
    commit(ws, 'tidy.txt');
    await call('factory_checks', {});
    const targeted = await open({ skip: [{ domain: 'thermo', reason: 'ignored in a targeted review' }] });
    assert.deepEqual(targeted.domains, sorted('thermo', 'bug', 'scope', 'testing'));
    await finish(targeted.domains, [], []);
    assert.match((await call('factory_complete_slice', {})).content[0]?.text ?? '', /Slice 01 is done/);
  });

  it('words the data file of the targeted review after an observation-only round as completing the slice, and after a red review as followed by a full review', async () => {
    using dir = repo();
    const { call, finish, open, ws } = await setup(dir.root);
    const full = await open({ skip: [] });
    await finish(full.domains, [finding('thermo', 'observation', 'naming')], ['thermo-naming']);
    await call('factory_fix', { observations: ['thermo-naming'], reason: 'tidy' });
    commit(ws, 'tidy.txt');
    await call('factory_checks', {});
    const after = targetedSection((await open()).dataFile);
    assert.match(after, new RegExp(`follows the observation-only fix round after review ${full.reviewId}`));
    assert.match(after, /\(thermo\)/);
    assert.match(after, /Its green completes the slice with no full review\./);
    assert.doesNotMatch(after, /A full review of this commit follows once this one is green; it runs only the domains this review does not run, unless this review is accepted unresolved or a fix item is pending\./);
    assert.doesNotMatch(after, /domains that blocked/);
  });

  it('keeps the full-review wording when an observation-only round starts after a targeted green that no full green stands behind', async () => {
    using dir = repo();
    const { call, finish, open, red, ws } = await setup(dir.root);
    await red(finding('security', 'high', 'leak'));
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});
    await finish((await open()).domains, [{ ...finding('security', 'observation', 'naming'), path: 'second.txt' }], ['security-naming']);
    await call('factory_fix', { observations: ['security-naming'], reason: 'tidy' });
    commit(ws, 'tidy.txt');
    await call('factory_checks', {});
    const section = targetedSection((await open()).dataFile);
    assert.match(section, /A full review of this commit follows once this one is green; it runs only the domains this review does not run, unless this review is accepted unresolved or a fix item is pending\./);
    assert.doesNotMatch(section, /Its green completes the slice with no full review\./);
  });

  it('keeps the red-review wording in the data file of a targeted review after a red review', async () => {
    using dir = repo();
    const { call, open, red, ws } = await setup(dir.root);
    await red(finding('security', 'high', 'leak'));
    commit(ws, 'second.txt');
    await call('factory_checks', {});
    const section = targetedSection((await open()).dataFile);
    assert.match(section, /It runs only the domains that blocked it/);
    assert.match(section, /A full review of this commit follows once this one is green; it runs only the domains this review does not run, unless this review is accepted unresolved or a fix item is pending\./);
  });

  it('reads a stored targeting without the observation-only field as the targeting of a red review', async () => {
    using dir = repo();
    const { call, open, red, ws } = await setup(dir.root);
    await red(finding('security', 'high', 'leak'));
    commit(ws, 'second.txt');
    await call('factory_checks', {});
    await withRun(ws, 'demo', run => {
      delete run.slices[0]!.targeting!.observationOnly;
    });
    assert.ok(!('observationOnly' in JSON.parse(readFileSync(statePath(ws, 'demo'), 'utf8')).slices[0].targeting));
    const section = targetedSection((await open()).dataFile);
    assert.match(section, /It runs only the domains that blocked it/);
    assert.match(section, /A full review of this commit follows once this one is green; it runs only the domains this review does not run, unless this review is accepted unresolved or a fix item is pending\./);
  });

  it('does not let an earlier full green excuse a targeted green that follows a red review', async () => {
    using dir = repo();
    const { call, finish, open, ws } = await setup(dir.root);
    await finish((await open({ skip: [] })).domains, [], []);
    await call('factory_decide', { decisions: ['Later decision.'] });
    const again = await open({ skip: [] });
    await finish(again.domains, [finding('thermo', 'high', 'naming')], ['thermo-naming']);
    commit(ws, 'second.txt');
    await call('factory_checks', {});
    await finish((await open()).domains, [], []);
    await assert.rejects(call('factory_complete_slice', {}), /full review/);
  });

  it('needs a full review after a bug fix round that follows a full green, even with observations in the round', async () => {
    using dir = repo();
    const { call, finish, open, ws } = await setup(dir.root);
    const full = await open({ skip: [] });
    await finish(full.domains, [finding('thermo', 'observation', 'naming')], ['thermo-naming']);
    await call('factory_fix', { bug: 'it crashes', observations: ['thermo-naming'], reason: 'user found it' });
    commit(ws, 'tidy.txt');
    await call('factory_checks', {});
    const next = await open({ skip: [] });
    assert.doesNotMatch(readFileSync(next.dataFile, 'utf8'), /## TARGETED REVIEW/);
    assert.ok(next.domains.length > 4);
    await finish(next.domains, [], []);
    assert.match((await call('factory_complete_slice', {})).content[0]?.text ?? '', /Slice 01 is done/);
  });
});

describe('targeted re-review in other flows', () => {
  it('needs a full review after a headless accepted-unresolved targeted review', async () => {
    using dir = repo();
    const { call, finish, open, red, ws } = await setup(dir.root);
    await red(finding('security', 'high', 'leak'));
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});
    await withRun(ws, 'demo', run => {
      run.mode = 'headless';
      const active = run.slices[0];
      if (active !== undefined) active.fixRounds = active.roundLimit;
    });
    const targeted = await open();
    const reply = await finish(targeted.domains, [finding('security', 'high', 'still')], ['security-still']);
    assert.match(reply?.content[0]?.text ?? '', /unresolved/i);
    assert.equal(readRun(ws, 'demo').slices[0]?.phase, 'ready');
    await assert.rejects(call('factory_complete_slice', {}), /full review/);
    assert.deepEqual((await open({ skip: [] })).domains, sorted(...FULL_DOMAINS), 'the accepted blocking finding is re-checked by a review of every domain');
  });

  it('keeps a file-level observation on a file the fix deletes, because the data file lists it as having no hunk lines', async () => {
    using dir = tempRepo('factory-targeted-', { '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: ['test -f ok'] }), 'gone.txt': 'a\n' });
    const { call, finish, open } = await setup(dir.root);
    const first = await open();
    await finish(first.domains, [finding('security', 'high', 'leak')], ['security-leak']);
    execFileSync('git', ['rm', '-q', 'gone.txt'], { cwd: dir.root });
    execFileSync('git', ['commit', '-qm', 'remove gone.txt'], { cwd: dir.root });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir.root, encoding: 'utf8' }).trim();
    await call('factory_implementer_report', { behaviors: [], checks: [], commits: [`${sha.slice(0, 7)} remove gone.txt`], fixItems: ['security-leak: already fixed'], open: [] }, 'factory-implementer');
    await call('factory_checks', {});
    const targeted = await open();
    assert.match(targetedSection(targeted.dataFile), /- gone\.txt: \(no hunk lines/);
    const { line: _line, ...base } = finding('bug', 'observation', 'deleted');
    const fileLevel: Finding = { ...base, path: 'gone.txt' };
    const recorded = await finish(targeted.domains, [fileLevel], [fileLevel.id]);
    assert.match(recorded?.content[0]?.text ?? '', /Review is green/);
  });

  it('renders None. for a fix diff that changes no lines', async () => {
    using dir = repo();
    const { call, finish, open } = await setup(dir.root);
    await finish((await open()).domains, [finding('security', 'high', 'leak')], ['security-leak']);
    execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'empty fix'], { cwd: dir.root });
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir.root, encoding: 'utf8' }).trim();
    await call('factory_implementer_report', { behaviors: [], checks: [], commits: [`${sha.slice(0, 7)} empty fix`], fixItems: ['security-leak: already fixed'], open: [] }, 'factory-implementer');
    await call('factory_checks', {});
    assert.match(targetedSection((await open()).dataFile), /Changed lines \(new side\):\n\nNone\.\n/);
  });

  it('refuses a file-level observation on a file whose fix changed lines', async () => {
    using dir = repo();
    const { call, finish, open, ws } = await setup(dir.root);
    await finish((await open()).domains, [finding('security', 'high', 'leak')], ['security-leak']);
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});
    const targeted = await open();
    assert.match(targetedSection(targeted.dataFile), /- second\.txt: 1-2/);
    const { line: _line, ...base } = finding('bug', 'observation', 'long');
    const fileLevel: Finding = { ...base, path: 'second.txt' };
    await assert.rejects(finish(targeted.domains, [fileLevel], [fileLevel.id]), /outside the fix diff/);
  });

  it('gives a restacked slice a full review, not one targeted over its pre-restack base', async () => {
    using dir = repo();
    const { call, finish, open, ws } = await setup(dir.root);
    await finish((await open({ skip: [] })).domains, [], []);
    await call('factory_complete_slice', {});
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    commit(ws, 'second.txt', 'a\n');
    await call('factory_checks', {});
    const second = await call('factory_review_start', { skip: [] });
    const reviewId = second.details?.reviewId ?? assert.fail('no review');
    const blocking = { ...finding('security', 'high', 'leak'), line: 1, path: 'second.txt' };
    for (const domain of second.details?.domains ?? []) {
      await call('factory_review_submit', { domain, findings: domain === 'security' ? [blocking] : [], reviewId, ...(domain === 'scope' ? { fixItems: [] } : {}) }, 'factory-reviewer');
    }
    await call('factory_review_validate', { dropped: [], keep: [blocking.id], reviewId }, 'factory-review-validator');
    await call('factory_review_record', {});
    assert.ok(readRun(ws, 'demo').slices[1]?.targeting !== undefined, 'the red review targets the next one');

    await call('factory_reopen', { reason: 'bug', slice: '01' });
    commit(ws, 'fix.txt');
    await call('factory_checks', {});
    await finish((await open({ skip: [] })).domains, [], []);
    await call('factory_complete_slice', {});

    await withRun(ws, 'demo', run => nextSlice(ws, run));
    assert.equal(readRun(ws, 'demo').slices[1]?.targeting, undefined);
    await call('factory_checks', {});
    const next = await call('factory_review_start', { skip: [] });
    assert.doesNotMatch(readFileSync(next.details?.dataFile ?? assert.fail('no data file'), 'utf8'), /## TARGETED REVIEW/);
  });
});

describe('review of an observation-only round', () => {
  /** A full green review that kept the thermo-naming observation, a fix round for it, and the opened targeted review. */
  async function observationRound(root: string, decide = false) {
    const parts = await setup(root);
    const { call, finish, open, ws } = parts;
    if (decide) await call('factory_decide', { decisions: ['Keep it tidy.'] });
    const full = await open({ skip: [] });
    await finish(full.domains, [finding('thermo', 'observation', 'naming')], ['thermo-naming']);
    await call('factory_fix', { observations: ['thermo-naming'], reason: 'tidy' });
    commit(ws, 'tidy.txt', 'a\nb\n');
    await call('factory_checks', {});
    return { ...parts, full, targeted: await open() };
  }
  /** Every domain of the review submits `findings` of its own; scope's verdict for each fix item is `status`. */
  async function submitAll(parts: Awaited<ReturnType<typeof observationRound>>, findings: Finding[], status = 'fixed') {
    const { call, targeted, ws } = parts;
    for (const domain of targeted.domains) {
      const fixItems = readRun(ws, 'demo').slices[0]?.fixItems.map(item => ({ id: item.id, reason: 'checked against the diff', status }));
      await call('factory_review_submit', { domain, findings: findings.filter(item => item.domain === domain), reviewId: targeted.reviewId, ...(domain === 'scope' ? { fixItems } : {}) }, 'factory-reviewer');
    }
  }
  const validate = (parts: Awaited<ReturnType<typeof observationRound>>, input: Record<string, unknown>) =>
    parts.call('factory_review_validate', { dropped: [], keep: [], reviewId: parts.targeted.reviewId, ...input }, 'factory-review-validator');
  const KEEPS_NONE = /observation-only round's review keeps no observations/;

  it('refuses keeping an observation on a fix diff line or outside it, and downgrading a high finding, each naming its id', async () => {
    using dir = repo();
    const parts = await observationRound(dir.root);
    const inside = { ...finding('bug', 'observation', 'inside'), path: 'tidy.txt' };
    const outside = finding('bug', 'observation', 'outside');
    const high = finding('bug', 'high', 'old');
    await submitAll(parts, [inside, outside, high]);
    await assert.rejects(validate(parts, { dropped: [{ id: outside.id, reason: 'x' }, { id: high.id, reason: 'x' }], keep: [inside.id] }), new RegExp(`${KEEPS_NONE.source}[\\s\\S]*bug-inside`));
    await assert.rejects(validate(parts, { dropped: [{ id: inside.id, reason: 'x' }, { id: high.id, reason: 'x' }], keep: [outside.id] }), new RegExp(`${KEEPS_NONE.source}[\\s\\S]*bug-outside`));
    await assert.rejects(
      validate(parts, { downgrade: [{ id: high.id, reason: 'minor' }], dropped: [{ id: inside.id, reason: 'x' }, { id: outside.id, reason: 'x' }] }),
      new RegExp(`${KEEPS_NONE.source}[\\s\\S]*bug-old`),
    );
  });

  it('accepts dropping every observation as `observation-only round`, records green, and places none of them', async () => {
    using dir = repo();
    const parts = await observationRound(dir.root);
    const { call, targeted, ws } = parts;
    const inside = { ...finding('bug', 'observation', 'inside'), path: 'tidy.txt' };
    const outside = finding('bug', 'observation', 'outside');
    await submitAll(parts, [inside, outside]);
    const dropped = [inside, outside].map(item => ({ id: item.id, reason: 'observation-only round' }));
    await validate(parts, { dropped });
    assert.match((await call('factory_review_record', {})).content[0]?.text ?? '', /Review is green/);
    const run = readRun(ws, 'demo');
    assert.deepEqual(run.slices[0]?.unplaced.map(item => item.finding.id), []);
    assert.ok(!JSON.stringify(run.observations ?? []).includes('bug-inside') && !JSON.stringify(run.observations ?? []).includes('bug-outside'));
    const recorded = JSON.parse(readFileSync(`${dirOf(targeted.dataFile)}/review.json`, 'utf8')) as { dropped: unknown };
    assert.deepEqual(recorded.dropped, dropped);
  });

  it('accepts an observation escalated to high, which blocks, and keeps a high finding outside the fix diff blocking', async () => {
    using dir = repo();
    const parts = await observationRound(dir.root, true);
    const { call, ws } = parts;
    const escalated = { ...finding('bug', 'observation', 'esc'), path: 'tidy.txt' };
    await submitAll(parts, [escalated]);
    await validate(parts, { escalate: [{ decision: 1, id: escalated.id, reason: 'breaks decision 1' }] });
    assert.match((await call('factory_review_record', {})).content[0]?.text ?? '', /1 blocking findings/);
    assert.equal(readRun(ws, 'demo').slices[0]?.phase, 'fix');
  });

  it('blocks on a high finding outside the fix diff', async () => {
    using dir = repo();
    const parts = await observationRound(dir.root);
    const { call, ws } = parts;
    const high = finding('bug', 'high', 'old');
    await submitAll(parts, [high]);
    await validate(parts, { keep: [high.id] });
    assert.match((await call('factory_review_record', {})).content[0]?.text ?? '', /1 blocking findings/);
    assert.equal(readRun(ws, 'demo').slices[0]?.phase, 'fix');
  });

  it('lets the scope verdict decide each fix item: an item left open blocks and is in the fix file', async () => {
    using dir = repo();
    const parts = await observationRound(dir.root);
    const { call, ws } = parts;
    await submitAll(parts, [], 'open');
    await validate(parts, {});
    const text = (await call('factory_review_record', {})).content[0]?.text ?? '';
    assert.match(text, /1 open fix items/);
    assert.match(readFileSync(readRun(ws, 'demo').slices[0]?.fixPath ?? assert.fail('no fix file'), 'utf8'), /thermo-naming/);
  });

  it('validates a review whose stored targeted record has no observation-only marker under the fix-diff-line rule', async () => {
    using dir = repo();
    const parts = await observationRound(dir.root);
    const { call, ws } = parts;
    await withRun(ws, 'demo', run => {
      delete run.slices[0]!.review!.targeted!.observationOnly;
    });
    const inside = { ...finding('bug', 'observation', 'inside'), path: 'tidy.txt' };
    await submitAll(parts, [inside]);
    await validate(parts, { keep: [inside.id] });
    assert.match((await call('factory_review_record', {})).content[0]?.text ?? '', /Review is green/);
  });

  it('words the data file: no observations, a scope verdict per fix item, and the fix item text for other domains', async () => {
    using dir = repo();
    const { targeted } = await observationRound(dir.root);
    const data = readFileSync(targeted.dataFile, 'utf8');
    const section = targetedSection(targeted.dataFile);
    assert.match(section, /Report no observations, only blocking findings anywhere in the slice diff; the scope reviewer gives a verdict for each fix item; the validator escalates an observation that breaks a decision or criterion, and drops every other with the reason `observation-only round`\./);
    assert.doesNotMatch(section, /Report an observation only on a line the fix changed/);
    assert.match(data, /Another domain reports a fix item's remaining problem only at critical or high severity; the scope verdict decides the item\./);
  });
});

const dirOf = (file: string) => file.slice(0, file.lastIndexOf('/'));

describe('full review after a targeted green', () => {
  it('leaves out the domains the targeted review ran, lists them as skipped with its id, and says so in the data file', async () => {
    using dir = repo();
    const env = await setup(dir.root);
    const targeted = await targetedGreen(env);
    assert.deepEqual(targeted.domains, sorted('security', 'bug', 'scope', 'testing'));
    const full = await env.open({ skip: [] });
    const skipped = readRun(env.ws, 'demo').slices[0]?.review?.skipped ?? [];
    for (const domain of ['security', 'bug', 'scope', 'testing']) {
      assert.ok(!full.domains.includes(domain), `${domain} already ran`);
      assert.ok(skipped.find(item => item.domain === domain)?.reason.includes(targeted.reviewId), `${domain} is skipped naming ${targeted.reviewId}`);
    }
    for (const domain of FULL_DOMAINS.filter(item => !['security', 'bug', 'scope', 'testing'].includes(item))) assert.ok(full.domains.includes(domain), `${domain} runs`);
    assert.match(readFileSync(full.dataFile, 'utf8'), new RegExp(`## LIMITED FULL REVIEW\\n\\nThis full review follows targeted green review ${targeted.reviewId} on this commit\\. It leaves out the domains that review already ran: security, testing, bug, scope\\.`));
  });

  it('still applies the orchestrator skips to the remaining domains, and refuses a skip of a required domain', async () => {
    using dir = repo();
    const env = await setup(dir.root);
    await targetedGreen(env);
    await assert.rejects(env.call('factory_review_start', { skip: [{ domain: 'bug', reason: 'nothing' }] }), /These domains always review this slice: bug/);
    const full = await env.open({ skip: [{ domain: 'performance', reason: 'no hot path' }] });
    assert.ok(!full.domains.includes('performance'));
    assert.ok(full.domains.includes('thermo'));
  });

  it('opens no review when the targeted green ran every domain, and lets the slice complete', async () => {
    using dir = repo();
    const { call, finish, open, ws } = await setup(dir.root);
    const others = FULL_DOMAINS.filter(domain => !['bug', 'scope', 'testing'].includes(domain));
    const blocking = others.map(domain => finding(domain, 'high', 'x'));
    const first = await open();
    await finish(first.domains, blocking, blocking.map(item => item.id));
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});
    const targeted = await open();
    assert.deepEqual(targeted.domains, sorted(...FULL_DOMAINS));
    await finish(targeted.domains, [], []);
    await assert.rejects(call('factory_complete_slice', {}), /full review/);
    const reviews = readRun(ws, 'demo').slices[0]?.reviews;
    const reply = await call('factory_review_start', { skip: [] });
    assert.match(reply.content[0]?.text ?? '', new RegExp(`No review opened: targeted green review ${targeted.reviewId} left no domain.*stands as the slice's full review\\. Next: factory_complete_slice`));
    const slice = readRun(ws, 'demo').slices[0];
    assert.equal(slice?.reviews, reviews, 'no review was opened');
    assert.equal(slice?.fullGreen, true);
    assert.equal(readRun(ws, 'demo').events.filter(event => event.kind === 'review-green' && event.detail.includes(`${targeted.reviewId} stands as the full review`)).length, 1);
    assert.match((await call('factory_complete_slice', {})).content[0]?.text ?? '', /Slice 01 is done/);
    
  });

  /** A red review that keeps one observation, a fix commit and a targeted green over every domain: the next review start finds nothing to run. */
  async function standingWithObservation(root: string, headless: boolean) {
    const env = await setup(root);
    const others = FULL_DOMAINS.filter(domain => !['bug', 'scope', 'testing'].includes(domain));
    const blocking = others.map(domain => finding(domain, 'high', 'x'));
    const note = { ...finding('thermo', 'observation', 'tidy'), category: 'misleading-doc' as const };
    const first = await env.open();
    await env.finish(first.domains, [...blocking, note], [...blocking.map(item => item.id), note.id]);
    commit(env.ws, 'second.txt', 'a\nb\n');
    await env.call('factory_checks', {});
    const targeted = await env.open();
    assert.deepEqual(targeted.domains, sorted(...FULL_DOMAINS));
    await env.finish(targeted.domains, [], []);
    if (headless) await withRun(env.ws, 'demo', run => { run.mode = 'headless'; });
    assert.deepEqual(readRun(env.ws, 'demo').slices[0]?.unplaced.map(entry => entry.finding.id), [note.id]);
    return { ...env, targeted };
  }

  it('lists the unplaced observations with their defaults in an interactive run, and sends the orchestrator to factory_place', async () => {
    using dir = repo();
    const { call, targeted, ws } = await standingWithObservation(dir.root, false);
    const text = (await call('factory_review_start', { skip: [] })).content[0]?.text ?? '';
    assert.match(text, new RegExp(`^No review opened: targeted green review ${targeted.reviewId} left no domain.*stands as the slice's full review\\.\n`));
    assert.match(text, /thermo-tidy/);
    assert.match(text, /- Category: misleading-doc\n- Review: \S+\n- Default placement: fix in this slice/);
    assert.match(text, /Show the user one ask with these defaults preselected, then call factory_place/);
    assert.doesNotMatch(text, /Next: factory_complete_slice\.$/);
    assert.ok(text.endsWith(`\nNext: ${nextAction(readRun(ws, 'demo'))}`), text);
  });

  it('lists the unplaced observations with their defaults in a headless run, and ends with the next action', async () => {
    using dir = repo();
    const { call, targeted, ws } = await standingWithObservation(dir.root, true);
    const text = (await call('factory_review_start', { skip: [] })).content[0]?.text ?? '';
    assert.match(text, new RegExp(`^No review opened: targeted green review ${targeted.reviewId} left no domain`));
    assert.match(text, /thermo-tidy/);
    assert.match(text, /- Category: misleading-doc\n- Review: \S+\n- Default placement: fix in this slice/);
    assert.match(text, /factory_complete_slice places them by default, so there is nothing to ask the user/);
    assert.doesNotMatch(text, /Show the user one ask/);
    assert.ok(text.endsWith(`\nNext: ${nextAction(readRun(ws, 'demo'))}`), text);
  });

  it('runs every domain when a decision was recorded after the targeted green', async () => {
    using dir = repo();
    const env = await setup(dir.root);
    await targetedGreen(env);
    await env.call('factory_decide', { decisions: ['Keep it as is.'] });
    assert.deepEqual((await env.open({ skip: [] })).domains, sorted(...FULL_DOMAINS));
  });
});
