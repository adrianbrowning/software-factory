import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, it } from 'node:test';
import { ctx, load } from './extension.ts';
import { loadConfig } from '../src/config.ts';
import { resetModuleState } from '../src/index.ts';
import { carriedKeysLine, carriesKey } from '../src/legacy-observations.ts';
import { activeSlice, Invalidated, type Finding, readRun, REVIEW_DOMAINS, runDir, ticketPath, withRun, type Workspace } from '../src/run.ts';
import { defaultChoice } from '../src/place.ts';
import { keptFindings, validationSchema } from '../src/review-record.ts';
import { fixAfterGreen } from '../src/observations.ts';
import { completeSlice, recordReview, runChecks, startReview, submitDomain, submitValidation } from '../src/review.ts';
import { addFollowUp, applyReslice, approvePlan, nextAction, nextSlice, planReslice, planSlices, restartSlice } from '../src/workflow.ts';
import { CHECKS_OK, commit, renderedCarried, fakeGh, finding, headlessSubmitRun, noFixItems, retroDoneRun, review, reviewActive, slice, submitGreenWithObservation, tempRepo } from './helpers.ts';

beforeEach(() => resetModuleState());

type Reply = { content: { text: string }[] };

const repo = (extra: Record<string, unknown> = {}) => tempRepo('factory-place-', { 'demo.md': '# Demo\n\nDo it.\n', '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: ['test -f ok'], ...extra }) });
const holdFixed = (ws: Workspace) => withRun(ws, 'demo', run => {
  const id = activeSlice(run)?.id ?? '';
  run.observations.push({ id: 'held', key: 'held-key', location: 'a', placement: 'fixed', problem: 'p', review: '01-r0', slice: id, title: 't' });
});

/** An observation of `domain` (thermo by default) with an explicit category. */
const observation = (name: string, category: NonNullable<Finding['category']>, domain = 'thermo'): Finding => ({ ...finding(domain as Finding['domain'], 'observation', name), category, problem: `${name} misleads the reader` });

/** The observation with a problem long enough that the `gh issue create` command line holding the item body passes 500 characters. */
const longBody = (entry: Finding): Finding => ({ ...entry, problem: 'long body '.repeat(100) });

/** An interactive run of slices Feature and Second, driven through the registered tools; `dialogs` collects every confirm title (all answered yes). */
async function interactive(root: string) {
  const tools = load();
  const dialogs: string[] = [];
  const call = async (name: string, params: unknown, confirm: (title: string) => Promise<boolean> = async () => true) => {
    const caller = { ...ctx('main', 'main'), cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async (title: string) => (dialogs.push(title), confirm(title)), notify() {} } };
    const tool = tools.get(name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    return (await tool.execute('id', params, undefined, undefined, caller)) as Reply;
  };
  await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
  const ws: Workspace = { config: loadConfig(root), root };
  await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, [slice('Feature'), slice('Second', ['Feature'])])));
  await withRun(ws, 'demo', run => nextSlice(ws, run));
  commit(ws, 'ok');
  await withRun(ws, 'demo', run => runChecks(ws, run));
  /** A full review with these findings (all kept), recorded; returns the record reply. */
  const full = async (findings: Finding[]) => {
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, reviewId, findings);
    return call('factory_review_record', {});
  };
  return { call, dialogs, full, ws };
}

describe('batched observation placement', () => {
  it('refuses an observation without a category at submission', async () => {
    using dir = repo();
    const { ws } = await interactive(dir.root);
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    const bare = { ...finding('thermo', 'observation', 'naming'), category: undefined };
    await assert.rejects(withRun(ws, 'demo', run => submitDomain(ws, run, { agentId: 'a', domain: 'thermo', findings: [bare], reviewId })), /observation without a category/);
  });

  it('refuses a downgrade of a finding without a category unless the validator gives a valid one, and places the downgraded finding by it', async () => {
    using dir = repo();
    const { call, ws } = await interactive(dir.root);
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    const bare = { ...finding('thermo', 'high', 'gap'), category: undefined };
    const skipped = readRun(ws, 'demo').slices.find(item => item.review?.id === reviewId)?.review?.skipped ?? [];
    for (const domain of REVIEW_DOMAINS.filter(name => !skipped.some(entry => entry.domain === name))) {
      const findings = domain === 'thermo' ? [bare] : [];
      await withRun(ws, 'demo', run => submitDomain(ws, run, { agentId: `r-${domain}`, domain, findings, reviewId, ...noFixItems(domain) }));
    }
    const downgrade = (category?: string) =>
      withRun(ws, 'demo', run => submitValidation(ws, run, { agentId: 'validator', downgrade: [{ id: bare.id, reason: 'not a correctness or requirement gap', category }], dropped: [], keep: [], reviewId }));
    await assert.rejects(downgrade(), /needs a category/);
    await assert.rejects(downgrade('not-a-category'), /expected one of/);
    await downgrade('correctness');
    const text = (await call('factory_review_record', {})).content[0]?.text ?? '';
    assert.match(text, /thermo-gap[\s\S]*Default placement: end queue/);
  });

  it('a downgrade category fills in only the downgraded finding that has none, and never replaces a reviewer\'s own', () => {
    const bare = { ...finding('thermo', 'high', 'bare'), category: undefined };
    const own = { ...finding('thermo', 'high', 'own'), category: 'style' as const };
    const kept = { ...finding('thermo', 'high', 'kept'), category: undefined };
    const validation = validationSchema.parse({
      downgrade: [
        { category: 'correctness', id: bare.id, reason: 'r' },
        { category: 'correctness', id: own.id, reason: 'r' },
      ],
      dropped: [],
      keep: [kept.id],
    });
    const byId = new Map(keptFindings([bare, own, kept], validation).map(item => [item.id, item]));
    assert.equal(byId.get(bare.id)?.category, 'correctness');
    assert.equal(byId.get(own.id)?.category, 'style');
    assert.equal(byId.get(kept.id)?.category, undefined);
    assert.equal(byId.get(kept.id)?.severity, 'high');
  });

  it('lists every unplaced observation with its default placement in the final green reply, and completion refuses until factory_place', async () => {
    using dir = repo();
    const { call, dialogs, full, ws } = await interactive(dir.root);
    const text = (await full([observation('naming', 'naming'), observation('gap', 'correctness')])).content[0]?.text ?? '';
    assert.match(text, /thermo-naming[\s\S]*Default placement: leave/);
    assert.match(text, /thermo-gap[\s\S]*Default placement: end queue/);
    await assert.rejects(call('factory_complete_slice', {}), /unplaced observations: thermo-naming, thermo-gap/);

    const placed = (await call('factory_place', { placements: [{ id: 'thermo-naming', placement: 'carry', to: '02' }] })).content[0]?.text ?? '';
    assert.match(placed, /thermo-naming: carry to slice 02/);
    assert.deepEqual(dialogs, ['Place 2 observations of slice 01?'], 'one confirm for the whole batch');
    const run = readRun(ws, 'demo');
    assert.deepEqual(run.observations.map(entry => [entry.id, entry.placement, entry.to]), [['thermo-naming', 'carried', '02'], ['thermo-gap', 'carried', 'end']]);
    assert.equal(run.slices[0]?.unplaced.length, 0);
    const [gap] = run.waiting;
    assert.ok(typeof gap === 'object' && gap.kind === 'observation' && gap.finding.id === 'thermo-gap' && gap.review === '01-r1', 'factory_place stored the end observation as a record');
    assert.equal(run.waiting.length, 1);
    await call('factory_complete_slice', {});
    assert.equal(readRun(ws, 'demo').slices[0]?.status, 'done');
  });

  it('refuses an id that is already placed or not unplaced, before any dialog', async () => {
    using dir = repo();
    const { call, dialogs, full } = await interactive(dir.root);
    await full([observation('naming', 'naming')]);
    await assert.rejects(call('factory_place', { placements: [{ id: 'thermo-nope', placement: 'leave' }] }), /not unplaced on slice 01/);
    await call('factory_place', { placements: [] });
    await assert.rejects(call('factory_place', { placements: [{ id: 'thermo-naming', placement: 'leave' }] }), /already left/);
    assert.equal(dialogs.length, 1);
  });

  it('a declined factory_place confirm places nothing', async () => {
    using dir = repo();
    const { call, dialogs, full, ws } = await interactive(dir.root);
    await full([observation('naming', 'naming'), observation('gap', 'correctness')]);
    const before = readRun(ws, 'demo');
    const text = (await call('factory_place', { placements: [] }, async () => false)).content[0]?.text ?? '';
    assert.match(text, /did not place the observations/);
    assert.equal(dialogs.length, 1);
    const after = readRun(ws, 'demo');
    assert.deepEqual(after.slices[0]?.unplaced, before.slices[0]?.unplaced);
    assert.equal(after.slices[0]?.unplaced.length, 2);
    assert.deepEqual(after.observations, before.observations);
    assert.equal(after.observations.length, 0);
  });

  it('factory_place refuses each malformed placement before any dialog', async () => {
    using dir = repo();
    const { call, dialogs, full } = await interactive(dir.root);
    await full([observation('naming', 'naming'), observation('gap', 'correctness')]);
    const place = (placements: unknown[]) => call('factory_place', { placements });
    await assert.rejects(place([{ id: 'thermo-gap', placement: 'leave' }, { id: 'thermo-gap', placement: 'end' }]), /placed twice/);
    await assert.rejects(place([{ id: 'thermo-gap', placement: 'leave', to: '02' }]), /"to" belongs to carry only/);
    await assert.rejects(place([{ id: 'thermo-gap', placement: 'carry' }]), /carry needs "to"/);
    await assert.rejects(place([{ id: 'thermo-gap', placement: 'carry', to: '01' }]), /Slice 01 is active; carry takes a pending slice/);
    assert.equal(dialogs.length, 0);
  });

  it('factory_place refuses an id unplaced under two reviews, and a targeted green awaiting its full review', async () => {
    using dir = repo();
    const { call, dialogs, full, ws } = await interactive(dir.root);
    await full([finding('security', 'high', 'leak'), observation('naming', 'naming', 'bug')]);
    commit(ws, 'more.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    // The targeted green keeps the same observation id under a second review; its full review is still to come.
    await full([{ ...observation('naming', 'style', 'bug'), path: 'more.txt' }]);
    await assert.rejects(call('factory_place', { placements: [] }), /was targeted: place observations after its full review/);
    await full([]);
    await assert.rejects(call('factory_place', { placements: [{ id: 'bug-naming', placement: 'leave' }] }), /unplaced under reviews[\s\S]*name it as <review>:bug-naming/);
    assert.equal(dialogs.length, 0);
  });

  it('factory_carry, factory_defer and factory_leave refuse observation ids after a targeted green, and a note alone still carries; factory_place takes them after the full review', async () => {
    using dir = repo({ deferred: { kind: 'file' } });
    const { call, full, ws } = await interactive(dir.root);
    await full([finding('security', 'high', 'leak'), observation('naming', 'naming')]);
    commit(ws, 'more.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await full([{ ...observation('extra', 'style', 'bug'), path: 'more.txt' }]);
    await assert.rejects(call('factory_leave', { observations: ['bug-extra'] }), /targeted: factory_leave takes observation ids only after its full review/);
    await assert.rejects(call('factory_carry', { observations: ['bug-extra'], to: '02' }), /factory_carry takes observation ids only after/);
    await assert.rejects(call('factory_defer', { observations: ['bug-extra'] }), /factory_defer takes observation ids only after/);
    assert.equal(readRun(ws, 'demo').observations.length, 0);
    await call('factory_carry', { note: 'build the thing', to: '02' });
    assert.equal(readRun(ws, 'demo').slices[1]?.carried.length, 1);
    await call('factory_defer', { note: 'look at this later' });
    assert.equal(readRun(ws, 'demo').deferred.length, 1);
    await full([]);
    await call('factory_place', { placements: [{ id: 'bug-extra', placement: 'leave' }] });
    assert.equal(readRun(ws, 'demo').observations[0]?.placement, 'left');
  });

  it('places the observation of a red review: it is listed with the final green review and factory_fix takes it without using the fix budget', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    const red = await full([finding('security', 'high', 'leak'), observation('naming', 'correctness')]);
    assert.match(red.content[0]?.text ?? '', /blocking/);
    assert.equal(readRun(ws, 'demo').slices[0]?.unplaced.length, 1);
    commit(ws, 'more.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    assert.doesNotMatch((await full([])).content[0]?.text ?? '', /Unplaced observations/, 'a targeted green waits for the full review');
    const final = (await full([])).content[0]?.text ?? '';
    assert.match(final, /thermo-naming[\s\S]*Review: 01-r1[\s\S]*Default placement: end queue/);
    const before = readRun(ws, 'demo').slices[0]?.fixRounds;
    const fixed = (await call('factory_fix', { observations: ['thermo-naming'], reason: 'now' })).content[0]?.text ?? '';
    assert.match(fixed, /back in fix for thermo-naming/);
    const slice0 = readRun(ws, 'demo').slices[0];
    assert.equal(slice0?.fixRounds, before);
    assert.equal(slice0?.unplaced.length, 0);
    assert.equal(readRun(ws, 'demo').observations[0]?.placement, 'fixed');
    const fixFile = readFileSync(/Fix file: (\S+)/.exec(fixed)?.[1] ?? 'missing', 'utf8');
    assert.match(fixFile, /## Observations from review 01-r1 the user chose to fix/);
    assert.doesNotMatch(fixFile, /green review 01-r1/);
  });

  it('factory_fix keeps one fix item per observation even when two reviews kept the same id', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    await full([observation('naming', 'correctness')]);
    await withRun(ws, 'demo', run => {
      const kept = run.slices[0]!.unplaced[0]!;
      run.slices[0]!.unplaced.push({ ...kept, review: 'r0', finding: { ...kept.finding, problem: 'an earlier problem', path: 'elsewhere.txt' } });
    });
    const fixed = (await call('factory_fix', { observations: ['r0:thermo-naming', '01-r1:thermo-naming'], reason: 'now' })).content[0]?.text ?? '';
    assert.match(fixed, /back in fix/);
    assert.deepEqual(readRun(ws, 'demo').slices[0]?.fixItems.map(item => item.id), ['thermo-naming', 'thermo-naming']);
  });

  it('factory_place with a fix placement writes the validator warning of the observation in its fix-file section', async () => {
    using dir = repo();
    const { call, ws } = await interactive(dir.root);
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    const warning = 'The fix drops a case decision 1 names.';
    await review(ws, reviewId, [observation('naming', 'correctness'), observation('plain', 'correctness')], undefined, undefined, { fixWarnings: [{ id: 'thermo-naming', warning }] });
    await call('factory_review_record', {});
    const text = (await call('factory_place', { placements: [{ id: 'thermo-naming', placement: 'fix' }, { id: 'thermo-plain', placement: 'fix' }] })).content[0]?.text ?? '';
    const fix = readFileSync(/Fix file: (\S+)/.exec(text)?.[1] ?? 'missing', 'utf8');
    const section = (id: string) => fix.split(/^### /m).find(part => part.includes(`] ${id}\n`)) ?? '';
    const lines = (id: string) => section(id).split('\n').filter(row => row.startsWith('- Validator warning'));
    assert.deepEqual(lines('thermo-naming'), [`- Validator warning on the suggested fix (meet the recorded decisions and acceptance criteria as written, not a narrower fix): ${warning}`]);
    assert.deepEqual(lines('thermo-plain'), []);
  });

  it('moves an observation of a red review, carried to a later slice by factory_place, on a later reslice after its own slice was split into differently titled children', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    await full([finding('security', 'high', 'leak'), observation('naming', 'correctness')]);
    commit(ws, 'more.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await full([]);
    await full([]);
    await call('factory_place', { placements: [{ id: 'thermo-naming', placement: 'carry', to: '02' }] });
    const [target] = readRun(ws, 'demo').slices.filter(item => item.id === '02');
    assert.match(renderedCarried(readRun(ws, 'demo'), target ?? assert.fail('no slice 02')).join('\n'), /From review 01-r1 of slice 01/);
    await call('factory_reslice', { slices: [slice('Part one'), slice('Part two', ['Part one'])] });
    for (const file of ['one.txt', 'two.txt']) {
      commit(ws, file);
      await withRun(ws, 'demo', run => runChecks(ws, run));
      const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
      await review(ws, reviewId, []);
      await withRun(ws, 'demo', run => recordReview(ws, run));
      await withRun(ws, 'demo', run => completeSlice(ws, run));
      await withRun(ws, 'demo', run => nextSlice(ws, run));
    }
    await call('factory_reslice', { slices: [slice('Late one'), { ...slice('Late two', ['Late one']), carried: ['01-r1:thermo-naming'] }] });
    const run = readRun(ws, 'demo');
    assert.deepEqual(run.slices.find(item => item.title === 'Late one')?.carried, []);
    assert.match(renderedCarried(run, run.slices.find(item => item.title === 'Late two') ?? assert.fail('no slice')).join('\n'), /\[observation\] thermo-naming/);
  });

  it('factory_place with a failing deferred sink keeps the placements made before the failure, leaves the rest unplaced and starts no fix round', async () => {
    using gh = fakeGh();
    using dir = repo({ deferred: { kind: 'github' } });
    const { call, full, ws } = await interactive(dir.root);
    await full([longBody(observation('first', 'naming')), longBody(observation('second', 'naming')), observation('gap', 'correctness')]);
    gh.failOn(2);
    await assert.rejects(
      call('factory_place', { placements: [{ id: 'thermo-first', placement: 'defer' }, { id: 'thermo-second', placement: 'defer' }, { id: 'thermo-gap', placement: 'fix' }] }),
      /The deferred sink failed: HTTP 502\. Placed so far:\nthermo-first: defer to the sink[\s\S]*Still unplaced: thermo-second, thermo-gap[\s\S]*No fix round started/,
    );
    const run = readRun(ws, 'demo');
    assert.deepEqual(run.observations.map(entry => [entry.id, entry.placement]), [['thermo-first', 'deferred']]);
    assert.deepEqual(run.slices[0]?.unplaced.map(entry => entry.finding.id), ['thermo-second', 'thermo-gap']);
    assert.notEqual(run.slices[0]?.phase, 'fix');
  });

  it('factory_place fix sends the slice to an observation round that costs no fix budget', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    await full([observation('gap', 'correctness')]);
    const text = (await call('factory_place', { placements: [{ id: 'thermo-gap', placement: 'fix' }] })).content[0]?.text ?? '';
    assert.match(text, /back in fix/);
    const sliceNow = readRun(ws, 'demo').slices[0];
    assert.equal(sliceNow?.phase, 'fix');
    assert.equal(sliceNow?.fixRounds, 0);
  });

  it('a misleading-doc observation defaults to fix until the slice has one placed as fixed, then to its earlier default', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    const text = (await full([observation('doc', 'misleading-doc'), observation('gap', 'correctness')])).content[0]?.text ?? '';
    assert.match(text, /thermo-doc[\s\S]*Default placement: fix in this slice/);
    assert.match(text, /thermo-gap[\s\S]*Default placement: end queue/);
    const run = readRun(ws, 'demo');
    const active = run.slices[0];
    const doc = active?.unplaced.find(entry => entry.finding.id === 'thermo-doc');
    if (active === undefined || doc === undefined) throw new Error('missing');
    assert.equal(defaultChoice(ws, run, active, doc), 'fix');
    const held = { id: 'x', key: '01-r0:x', location: 'a', placement: 'fixed' as const, problem: 'p', review: '01-r0', slice: active.id, title: 't' };
    const after = { ...run, observations: [...run.observations, held] };
    assert.equal(defaultChoice(ws, after, active, doc), 'end');
    assert.equal(defaultChoice(ws, after, { ...active, fromEndQueue: true }, doc), 'leave');
    const record = { ...active, record: true as const };
    const sink = { ...ws, config: { ...ws.config, deferred: { kind: 'github' as const } } };
    assert.equal(defaultChoice(sink, run, { ...active, fromEndQueue: true }, doc), 'fix');
    assert.equal(defaultChoice(sink, after, { ...active, fromEndQueue: true }, doc), 'defer');
    assert.equal(defaultChoice(ws, after, { ...active, fromEndQueue: true }, doc), 'leave');
    assert.equal(defaultChoice(ws, run, record, doc), 'fix');
    assert.equal(defaultChoice(ws, after, record, doc), 'leave');
    const other = { ...after, observations: [{ ...held, slice: '99' }] };
    assert.equal(defaultChoice(ws, other, active, doc), 'fix');
    const placed = (await call('factory_place', { placements: [] })).content[0]?.text ?? '';
    assert.match(placed, /back in fix\. Fix file: \S+/);
    const sliceNow = readRun(ws, 'demo').slices[0];
    assert.equal(sliceNow?.phase, 'fix');
    assert.equal(sliceNow?.fixRounds, 0);
    assert.match(readFileSync(sliceNow?.fixPath ?? 'missing', 'utf8'), /thermo-doc/);
    assert.equal(readRun(ws, 'demo').waiting.length, 1);
  });

  it('a headless completion with a misleading-doc observation ends its other observations, starts an observation-only fix round and completes after it', async () => {
    using dir = repo();
    const submitted: string[] = [];
    const { call, ws } = await headlessSubmitRun(dir.root, ['Feature'], {}, {}, async (_ws, feature) => (submitted.push(feature), '\nSPY-SUBMITTED'));
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const first = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, first.reviewId, [observation('doc', 'misleading-doc'), observation('gap', 'correctness')]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    const text = (await call('factory_complete_slice', {})).content[0]?.text ?? '';
    const fixPath = /Fix file: (\S+)/.exec(text)?.[1] ?? 'missing';
    assert.match(readFileSync(fixPath, 'utf8'), /thermo-doc/);
    const run = readRun(ws, 'demo');
    assert.equal(run.slices[0]?.status, 'active');
    assert.equal(run.slices[0]?.phase, 'fix');
    assert.equal(run.slices[0]?.fixRounds, 0);
    assert.equal(run.waiting.length, 1);
    assert.ok(!text.includes('SPY-SUBMITTED'), 'a slice back in fix opens no PRs');
    assert.deepEqual(submitted, [], 'a slice back in fix does not call submitHeadless');
    assert.deepEqual(run.events.filter(event => ['submit', 'submit-failed', 'submission-stop'].includes(event.kind) || event.detail.includes('gate submission')), [], 'a slice back in fix records no submission');
    assert.deepEqual(run.observations.map(entry => [entry.id, entry.placement]), [['thermo-gap', 'carried'], ['thermo-doc', 'fixed']]);
    commit(ws, 'doc.txt');
    await withRun(ws, 'demo', current => runChecks(ws, current));
    await review(ws, (await withRun(ws, 'demo', current => startReview(ws, current))).reviewId, []);
    await withRun(ws, 'demo', current => recordReview(ws, current));
    const done = await withRun(ws, 'demo', current => completeSlice(ws, current));
    assert.equal(done.status, 'done');
  });

  it('a missing-test observation defaults to fix once, then to the end queue, and factory_place starts the observation-only round', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    const text = (await full([observation('test', 'missing-test'), observation('doc', 'misleading-doc')])).content[0]?.text ?? '';
    assert.match(text, /thermo-test(?:(?!thermo-doc)[\s\S])*Default placement: fix in this slice/);
    const run = readRun(ws, 'demo');
    const active = run.slices[0];
    const test = active?.unplaced.find(entry => entry.finding.id === 'thermo-test');
    if (active === undefined || test === undefined) throw new Error('missing');
    const held = { id: 'x', key: '01-r0:x', location: 'a', placement: 'fixed' as const, problem: 'p', review: '01-r0', slice: active.id, title: 't' };
    const after = { ...run, observations: [...run.observations, held] };
    const sink = { ...ws, config: { ...ws.config, deferred: { kind: 'github' as const } } };
    assert.equal(defaultChoice(ws, after, active, test), 'end');
    assert.equal(defaultChoice(ws, after, { ...active, fromEndQueue: true }, test), 'leave');
    assert.equal(defaultChoice(sink, after, { ...active, fromEndQueue: true }, test), 'defer');
    await call('factory_place', { placements: [] });
    const sliceNow = readRun(ws, 'demo').slices[0];
    assert.equal(sliceNow?.phase, 'fix');
    assert.equal(sliceNow?.fixRounds, 0);
    const fix = readFileSync(sliceNow?.fixPath ?? 'missing', 'utf8');
    assert.match(fix, /thermo-test/);
    assert.deepEqual(readRun(ws, 'demo').observations.map(entry => [entry.id, entry.placement]).sort(), [['thermo-doc', 'fixed'], ['thermo-test', 'fixed']]);
    assert.match(fix, /thermo-doc/);
  });

  it('a missing-test observation of a slice that already placed one as fixed shows end queue in the reply and factory_place puts it in the end queue', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    await full([observation('doc', 'misleading-doc')]);
    await call('factory_place', { placements: [] });
    assert.equal(readRun(ws, 'demo').slices[0]?.phase, 'fix');
    commit(ws, 'more.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await full([]);
    const text = (await full([observation('test', 'missing-test', 'security')])).content[0]?.text ?? '';
    assert.match(text, /security-test[\s\S]*Default placement: end queue/);
    await call('factory_place', { placements: [] });
    const run = readRun(ws, 'demo');
    assert.equal(run.slices[0]?.phase, 'ready');
    assert.equal(run.waiting.length, 1);
    assert.equal(run.observations.find(entry => entry.id === 'security-test')?.placement, 'carried');
  });

  it('a headless completion with a missing-test observation starts the observation-only fix round and completes after it', async () => {
    using dir = repo();
    const { call, ws } = await headlessSubmitRun(dir.root, ['Feature']);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const first = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, first.reviewId, [observation('test', 'missing-test')]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    const text = (await call('factory_complete_slice', {})).content[0]?.text ?? '';
    const fixPath = /Fix file: (\S+)/.exec(text)?.[1] ?? 'missing';
    assert.match(readFileSync(fixPath, 'utf8'), /thermo-test/);
    const run = readRun(ws, 'demo');
    assert.equal(run.slices[0]?.status, 'active');
    assert.equal(run.slices[0]?.phase, 'fix');
    assert.equal(run.slices[0]?.fixRounds, 0);
    assert.deepEqual(run.observations.map(entry => [entry.id, entry.placement]), [['thermo-test', 'fixed']]);
    commit(ws, 'test.txt');
    await withRun(ws, 'demo', current => runChecks(ws, current));
    await review(ws, (await withRun(ws, 'demo', current => startReview(ws, current))).reviewId, []);
    await withRun(ws, 'demo', current => recordReview(ws, current));
    assert.equal((await withRun(ws, 'demo', current => completeSlice(ws, current))).status, 'done');
  });

  /** A headless run whose slice has used its fix budget, then a full review that is accepted unresolved: blocking findings of three categories, an open fix item and `observations`. */
  async function acceptedUnresolvedWith(root: string, observations: Finding[], extra: Finding[] = [], fixWarnings: { id: string; warning: string }[] = []) {
    const { call, ws } = await headlessSubmitRun(root, ['Feature'], {}, { deferred: { kind: 'file' } });
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await withRun(ws, 'demo', run => {
      const active = run.slices[0]!;
      active.fixRounds = active.roundLimit;
      active.fixItems.push({ id: 'bug-f1', path: 'fixes/01-f1.md', round: 1, summary: 'an earlier bug' });
    });
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    const doc = { ...observation('stale', 'misleading-doc', 'comments'), severity: 'high' as const };
    const wrong = { ...observation('wrong', 'correctness'), severity: 'high' as const };
    const bare = { ...observation('bare', 'naming'), category: undefined, severity: 'high' as const };
    await review(ws, reviewId, [doc, wrong, bare, ...extra, ...observations], undefined, [{ id: 'bug-f1', reason: 'still wrong', status: 'open' }], { fixWarnings });
    assert.equal((await withRun(ws, 'demo', run => recordReview(ws, run))).kind, 'accepted-unresolved');
    return { call, ws };
  }

  it('a headless completion of an accepted-unresolved slice joins its misleading-doc findings to the observation fix round', async () => {
    using dir = repo();
    const { call, ws } = await acceptedUnresolvedWith(dir.root, [observation('note', 'misleading-doc')]);
    const before = readRun(ws, 'demo');
    assert.deepEqual(before.deferred.map(item => [item.id, item.kind]).filter(([id]) => id === 'comments-stale'), [['comments-stale', 'unresolved']]);
    const text = (await call('factory_complete_slice', {})).content[0]?.text ?? '';
    assert.match(text, /Slice 01 is back in fix: its default placement fixes observations in this slice\. Fix file: \S+/);
    const run = readRun(ws, 'demo');
    const active = run.slices[0];
    assert.equal(active?.phase, 'fix');
    assert.equal(active?.fixRounds, before.slices[0]?.fixRounds);
    assert.equal(active?.stalled, false);
    const file = readFileSync(active?.fixPath ?? 'missing', 'utf8');
    const listed = file.slice(file.indexOf('## Fix items'), file.indexOf('\n## ', file.indexOf('## Fix items') + 1));
    assert.match(listed, /- `thermo-note`/);
    assert.match(listed, /- `comments-stale`/);
    assert.doesNotMatch(listed, /thermo-wrong|thermo-bare|bug-f1/);
    assert.match(file, /## Accepted-unresolved findings of review \S+[\s\S]*### \[high\] comments-stale/);
    assert.match(file, /### \[observation\] thermo-note/);
    assert.doesNotMatch(file, /thermo-wrong|thermo-bare|### .*bug-f1/);
    assert.deepEqual(active?.fixItems.map(item => item.id), ['thermo-note', 'comments-stale']);
    assert.deepEqual([...(active?.targeting?.domains ?? [])].sort(), ['comments', 'thermo']);
    assert.deepEqual(run.observations.map(entry => entry.id), ['thermo-note']);
    assert.deepEqual(run.deferred, before.deferred);
  });

  it('a headless slice accepted unresolved completes after the targeted green of its observation-only round, with no second full review', async () => {
    using dir = repo();
    const { call, ws } = await acceptedUnresolvedWith(dir.root, [observation('note', 'misleading-doc')]);
    await call('factory_complete_slice', {});
    assert.equal(readRun(ws, 'demo').slices[0]?.targeting?.observationOnly, true);
    commit(ws, 'fixed.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const opened = await withRun(ws, 'demo', run => startReview(ws, run));
    assert.match(readFileSync(opened.dataFile, 'utf8'), /follows the observation-only fix round/);
    await review(ws, opened.reviewId, []);
    assert.equal((await withRun(ws, 'demo', run => recordReview(ws, run))).kind, 'green');
    const started = () => readRun(ws, 'demo').events.filter(event => event.kind === 'review-start').length;
    const before = started();
    const text = (await call('factory_complete_slice', {})).content[0]?.text ?? '';
    assert.match(text, /Slice 01 is done/);
    assert.equal(readRun(ws, 'demo').slices[0]?.status, 'done');
    assert.equal(started(), before);
  });

  it('restarting a slice during its observation-only round clears the unresolved items and the targeting', async () => {
    using dir = repo();
    const { call, ws } = await acceptedUnresolvedWith(dir.root, [observation('note', 'misleading-doc')]);
    await call('factory_complete_slice', {});
    const during = readRun(ws, 'demo').slices[0];
    assert.equal(during?.targeting?.observationOnly, true);
    assert.ok((during?.unresolved ?? []).length > 0);
    await withRun(ws, 'demo', run => restartSlice(ws, run, run.slices[0]!));
    const after = readRun(ws, 'demo').slices[0];
    assert.equal(after?.unresolved, undefined);
    assert.equal(after?.targeting, undefined);
  });

  it('keeps the unresolved items its observation-only round did not fix on record after the targeted green', async () => {
    using dir = repo();
    const { call, ws } = await acceptedUnresolvedWith(dir.root, [observation('note', 'misleading-doc')]);
    const before = readRun(ws, 'demo').slices[0]?.unresolved ?? [];
    assert.equal(before.length, 4);
    await call('factory_complete_slice', {});
    commit(ws, 'fixed.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await review(ws, (await withRun(ws, 'demo', run => startReview(ws, run))).reviewId, []);
    assert.equal((await withRun(ws, 'demo', run => recordReview(ws, run))).kind, 'green');
    assert.deepEqual(
      readRun(ws, 'demo').slices[0]?.unresolved,
      before.filter(entry => !entry.startsWith('blocking finding comments-stale:')),
    );
  });

  it('keeps an accepted blocker on record when an older observation of another review fixed in the round shares its id', async () => {
    using dir = repo();
    const { call, ws } = await acceptedUnresolvedWith(dir.root, [observation('note', 'misleading-doc')]);
    await withRun(ws, 'demo', run => {
      run.slices[0]!.unplaced.push({ category: 'misleading-doc', finding: observation('wrong', 'misleading-doc'), review: 'r0', sha: 'a'.repeat(40) });
    });
    const before = readRun(ws, 'demo').slices[0]?.unresolved ?? [];
    assert.deepEqual(before.map(entry => entry.split(':')[0]), ['blocking finding thermo-wrong', 'blocking finding thermo-bare', 'blocking finding comments-stale', 'open fix item bug-f1']);
    await call('factory_complete_slice', {});
    assert.deepEqual(readRun(ws, 'demo').slices[0]?.fixItems.map(item => item.id), ['thermo-note', 'thermo-wrong', 'comments-stale'], 'the older observation is a fix item of the round');
    commit(ws, 'fixed.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await review(ws, (await withRun(ws, 'demo', run => startReview(ws, run))).reviewId, []);
    assert.equal((await withRun(ws, 'demo', run => recordReview(ws, run))).kind, 'green');
    assert.deepEqual(
      readRun(ws, 'demo').slices[0]?.unresolved,
      before.filter(entry => !entry.startsWith('blocking finding comments-stale:')),
    );
  });

  it('keeps an accepted blocker on record when it has no fix item of its own because an older observation of the round shares its id', async () => {
    using dir = repo();
    const { call, ws } = await acceptedUnresolvedWith(dir.root, []);
    await withRun(ws, 'demo', run => {
      run.slices[0]!.unplaced.push({ category: 'misleading-doc', finding: observation('stale', 'misleading-doc', 'comments'), review: 'r0', sha: 'a'.repeat(40) });
    });
    const before = readRun(ws, 'demo').slices[0]?.unresolved ?? [];
    assert.equal(before.filter(entry => entry.startsWith('blocking finding comments-stale:')).length, 1);
    await call('factory_complete_slice', {});
    commit(ws, 'fixed.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await review(ws, (await withRun(ws, 'demo', run => startReview(ws, run))).reviewId, []);
    assert.equal((await withRun(ws, 'demo', run => recordReview(ws, run))).kind, 'green');
    assert.deepEqual(readRun(ws, 'demo').slices[0]?.unresolved, before);
  });

  it('an accepted-unresolved high missing-test finding does not join the observation-only fix round', async () => {
    using dir = repo();
    const high = { ...observation('hole', 'missing-test', 'comments'), severity: 'high' as const };
    const { call, ws } = await acceptedUnresolvedWith(dir.root, [observation('note', 'missing-test')], [high]);
    await call('factory_complete_slice', {});
    const active = readRun(ws, 'demo').slices[0];
    const file = readFileSync(active?.fixPath ?? 'missing', 'utf8');
    const listed = file.slice(file.indexOf('## Fix items'), file.indexOf('\n## ', file.indexOf('## Fix items') + 1));
    assert.match(listed, /- `thermo-note`/);
    assert.doesNotMatch(listed, /comments-hole/);
    assert.deepEqual((active?.fixItems ?? []).filter(item => item.id === 'comments-hole'), []);
  });

  it('a joined accepted-unresolved finding holds the validator warning of its own validation, and one without a warning has no warning line', async () => {
    using dir = repo();
    const other = { ...observation('other', 'misleading-doc', 'comments'), severity: 'high' as const };
    const { call, ws } = await acceptedUnresolvedWith(dir.root, [observation('note', 'misleading-doc')], [other], [{ id: 'comments-stale', warning: 'too narrow a fix' }]);
    await call('factory_complete_slice', {});
    const file = readFileSync(readRun(ws, 'demo').slices[0]?.fixPath ?? 'missing', 'utf8');
    const section = (id: string) => file.split('\n### ').find(part => part.includes(`] ${id}`)) ?? 'missing';
    assert.match(section('comments-stale'), /Validator warning on the suggested fix[^\n]*too narrow a fix/);
    assert.doesNotMatch(section('comments-other'), /Validator warning on the suggested fix/);
  });

  it('a joined accepted-unresolved finding with the id of an unplaced observation of an earlier review is one fix item with both sections', async () => {
    using dir = repo();
    const { call, ws } = await acceptedUnresolvedWith(dir.root, []);
    await withRun(ws, 'demo', run => {
      const earlier = { ...observation('stale', 'misleading-doc', 'comments'), problem: 'an earlier problem elsewhere', path: 'elsewhere.txt' };
      run.slices[0]!.unplaced.push({ category: 'misleading-doc', finding: earlier, review: 'r0', sha: 'a'.repeat(40) });
    });
    await call('factory_complete_slice', {});
    const active = readRun(ws, 'demo').slices[0];
    const file = readFileSync(active?.fixPath ?? 'missing', 'utf8');
    const listed = file.slice(file.indexOf('## Fix items'), file.indexOf('\n## ', file.indexOf('## Fix items') + 1));
    assert.equal(listed.split('`comments-stale`').length - 1, 1);
    assert.deepEqual(active?.fixItems.map(item => item.id), ['comments-stale']);
    assert.match(file, /### \[observation\] comments-stale/);
    assert.match(file, /### \[high\] comments-stale/);
  });

  it('a headless completion of an accepted-unresolved slice whose observations default to no fix completes as before', async () => {
    using dir = repo();
    const { call, ws } = await acceptedUnresolvedWith(dir.root, [observation('note', 'naming')]);
    await call('factory_complete_slice', {});
    const run = readRun(ws, 'demo');
    assert.equal(run.slices[0]?.status, 'done');
    assert.equal(run.slices[0]?.fixPath, undefined);
  });

  it('a headless completion that finishes the slice calls submitHeadless once and puts its text in the reply', async () => {
    using dir = repo();
    const submitted: string[] = [];
    const { call, ws } = await headlessSubmitRun(dir.root, ['Feature'], {}, {}, async (_ws, feature) => (submitted.push(feature), '\nSPY-SUBMITTED'));
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await review(ws, (await withRun(ws, 'demo', run => startReview(ws, run))).reviewId, []);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    const text = (await call('factory_complete_slice', {})).content[0]?.text ?? '';
    assert.match(text, /Slice 01 is done on /);
    assert.match(text, /SPY-SUBMITTED/);
    assert.deepEqual(submitted, ['demo']);
  });

  it('a correctness observation of a follow-up slice built from end-queue items defaults to fix until the slice has one placed as fixed', async () => {
    using dir = repo();
    const { full, ws } = await interactive(dir.root);
    await full([observation('gap', 'correctness'), observation('test', 'naming')]);
    const run = readRun(ws, 'demo');
    const base = run.slices[0];
    const gap = base?.unplaced.find(entry => entry.finding.id === 'thermo-gap');
    const test = base?.unplaced.find(entry => entry.finding.id === 'thermo-test');
    if (base === undefined || gap === undefined || test === undefined) throw new Error('missing');
    const sink = { ...ws, config: { ...ws.config, deferred: { kind: 'github' as const } } };
    const held = { id: 'x', key: 'k', location: 'a', placement: 'fixed' as const, problem: 'p', review: '01-r0', slice: base.id, title: 't' };
    const after = { ...run, observations: [...run.observations, held] };
    const follow = { ...base, fromEndQueue: true as const };
    assert.equal(defaultChoice(ws, run, follow, gap), 'fix');
    assert.equal(defaultChoice(sink, run, follow, gap), 'fix');
    assert.equal(defaultChoice(sink, after, follow, gap), 'defer');
    assert.equal(defaultChoice(ws, after, follow, gap), 'leave');
    assert.equal(defaultChoice(ws, run, base, gap), 'end');
    assert.equal(defaultChoice(ws, run, follow, test), 'leave');
  });

  it('a headless completion of a follow-up slice with a correctness observation starts the observation-only fix round', async () => {
    using dir = repo();
    const { call, ws } = await headlessSubmitRun(dir.root, ['Feature']);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const first = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, first.reviewId, [observation('gap', 'correctness')]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    await withRun(ws, 'demo', run => addFollowUp(ws, run, slice('Follow up', [])));
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    commit(ws, 'follow.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const second = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, second.reviewId, [{ ...observation('again', 'correctness'), path: 'follow.txt' }]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    const text = (await call('factory_complete_slice', {})).content[0]?.text ?? '';
    assert.match(text, /Fix file: \S+/);
    const run = readRun(ws, 'demo');
    const active = run.slices.find(entry => entry.status === 'active');
    assert.equal(active?.phase, 'fix');
    assert.equal(active?.fixRounds, 0);
    assert.equal(run.observations.find(entry => entry.id === 'thermo-again')?.placement, 'fixed');
  });

  it('a headless completion whose observation fix round fails to start throws Invalidated, keeps the other defaults placed, leaves the slice unchanged, and the retry starts the round', async () => {
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature']);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const first = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, first.reviewId, [observation('doc', 'misleading-doc'), observation('gap', 'correctness')]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    const before = readRun(ws, 'demo').slices[0];
    const blocked = join(runDir(ws, 'demo'), 'fixes', '01-f1.md');
    mkdirSync(blocked, { recursive: true });
    await assert.rejects(withRun(ws, 'demo', run => completeSlice(ws, run)), error => error instanceof Invalidated && /Call factory_complete_slice again/.test(error.message));
    const run = readRun(ws, 'demo');
    assert.equal(run.slices[0]?.phase, before?.phase);
    assert.equal(run.slices[0]?.fixRounds, before?.fixRounds);
    assert.equal(run.slices[0]?.fixFiles, before?.fixFiles);
    assert.deepEqual(run.slices[0]?.targeting, before?.targeting);
    assert.equal(run.events.filter(event => event.kind === 'fix-after-green').length, 0);
    assert.equal(run.waiting.length, 1);
    assert.equal(run.slices[0]?.status, 'active');
    assert.deepEqual(run.observations.map(entry => [entry.id, entry.placement]), [['thermo-gap', 'carried']]);
    rmSync(blocked, { recursive: true });
    await withRun(ws, 'demo', current => completeSlice(ws, current));
    const retried = readRun(ws, 'demo');
    assert.equal(retried.slices[0]?.phase, 'fix');
    assert.match(readFileSync(retried.slices[0]?.fixPath ?? 'missing', 'utf8'), /thermo-doc/);
    assert.equal(retried.waiting.length, 1);
    assert.equal(retried.events.filter(event => event.kind === 'fix-after-green').length, 1);
  });

  it('fixAfterGreen leaves the run exactly as it was when the fix file cannot be written', async () => {
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature']);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const first = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, first.reviewId, [observation('doc', 'misleading-doc'), observation('gap', 'correctness')]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    mkdirSync(join(runDir(ws, 'demo'), 'fixes', '01-f1.md'), { recursive: true });
    const run = readRun(ws, 'demo');
    const before = structuredClone(run);
    assert.throws(() => fixAfterGreen(ws, run, { observations: ['thermo-doc', 'thermo-gap'] }, 'Chosen.'), /01-f1\.md|EISDIR/);
    assert.deepEqual(run, before);
  });

  it('stores a red review\'s carried observation with green false and the last green review\'s with green true, and renders each header', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    await full([finding('security', 'high', 'leak'), observation('gap', 'correctness')]);
    commit(ws, 'more.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await full([]);
    await full([observation('late', 'correctness')]);
    await call('factory_place', { placements: [{ id: 'thermo-gap', placement: 'carry', to: '02' }, { id: 'thermo-late', placement: 'carry', to: '02' }] });
    const run = readRun(ws, 'demo');
    const carried = run.slices[1]?.carried ?? [];
    assert.deepEqual(carried.map(item => (typeof item === 'string' ? item : [item.kind, item.review, item.green, item.kind === 'observation' ? item.finding.id : ''])), [
      ['observation', '01-r1', false, 'thermo-gap'],
      ['observation', '01-r3', true, 'thermo-late'],
    ]);
    const ticket = readFileSync(ticketPath(ws, 'demo', run.slices[1] ?? assert.fail('no slice 02')), 'utf8');
    assert.match(ticket, /### From review 01-r1 of slice 01 "Feature"\n[^]*Carried keys: `01-r1:thermo-gap`/);
    assert.match(ticket, /### From green review 01-r3 of slice 01 "Feature"\n[^]*Carried keys: `01-r3:thermo-late`/);
  });

  it('a carried red-review observation is marked as carried to the receiving slice', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    await full([finding('security', 'high', 'leak'), observation('gap', 'correctness')]);
    commit(ws, 'more.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await full([]);
    await full([]);
    await call('factory_place', { placements: [{ id: 'thermo-gap', placement: 'carry', to: '02' }] });
    const placed = readRun(ws, 'demo');
    const section = renderedCarried(placed, placed.slices[1] ?? assert.fail('no slice 02'))[0] ?? '';
    assert.match(section, /^### From review 01-r1 of slice 01/, 'a red review header is not the green one');
    assert.match(section, /Carried keys: `01-r1:thermo-gap`$/);
    await call('factory_complete_slice', {});
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    commit(ws, 'second');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { dataFile } = await withRun(ws, 'demo', run => startReview(ws, run));
    assert.match(readFileSync(dataFile, 'utf8'), /01-r1:thermo-gap` \(carried; carried to this slice: check it\)/);
  });

  it('lists a red review\'s unplaced observation as known, and a full review that raises it again adds nothing', async () => {
    using dir = repo();
    const { full, ws } = await interactive(dir.root);
    await full([finding('security', 'high', 'leak'), observation('naming', 'correctness')]);
    commit(ws, 'more.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const targeted = await withRun(ws, 'demo', run => startReview(ws, run));
    assert.match(readFileSync(targeted.dataFile, 'utf8'), /`01-r1:thermo-naming` \(unplaced\): ok:1 - naming/);
    await review(ws, targeted.reviewId, []);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    const final = (await full([{ ...observation('naming', 'correctness'), id: 'thermo-again' }])).content[0]?.text ?? '';
    assert.equal(final.match(/Default placement/g)?.length, 1, 'listed once');
    assert.deepEqual(readRun(ws, 'demo').slices[0]?.unplaced.map(entry => entry.finding.id), ['thermo-naming']);
  });

  it('dedupes a later review\'s observation at the same path:line with the same problem whatever its symbol', async () => {
    using dir = repo();
    const { full, ws } = await interactive(dir.root);
    await full([{ ...observation('naming', 'correctness'), symbol: 'the first handler' }, finding('security', 'high', 'leak')]);
    commit(ws, 'more.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const targeted = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, targeted.reviewId, []);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    await full([{ ...observation('naming', 'correctness'), id: 'thermo-again', symbol: 'a reworded handler' }]);
    assert.deepEqual(readRun(ws, 'demo').slices[0]?.unplaced.map(entry => entry.finding.id), ['thermo-naming']);
  });

  for (const sink of [false, true]) {
    it(`an interactive follow-up slice of end-queue items ${sink ? 'defers' : 'leaves'} its own end-default observation and refills no queue`, async () => {
      using dir = repo(sink ? { deferred: { kind: 'file' } } : {});
      const { call, full, ws } = await interactive(dir.root);
      await full([observation('gap', 'correctness')]);
      await call('factory_place', { placements: [] });
      await call('factory_complete_slice', {});
      await withRun(ws, 'demo', run => nextSlice(ws, run));
      commit(ws, 'second.txt');
      await withRun(ws, 'demo', run => runChecks(ws, run));
      await full([]);
      await call('factory_complete_slice', {});
      assert.equal(readRun(ws, 'demo').waiting.length, 1);
      await withRun(ws, 'demo', run => addFollowUp(ws, run, slice('Follow up', [])));
      await withRun(ws, 'demo', run => nextSlice(ws, run));
      commit(ws, 'follow.txt');
      await withRun(ws, 'demo', run => runChecks(ws, run));
      await holdFixed(ws);
      const text = (await full([{ ...observation('again', 'missing-test'), path: 'follow.txt' }])).content[0]?.text ?? '';
      assert.match(text, new RegExp(`thermo-again[\\s\\S]*Default placement: ${sink ? 'defer to the sink' : 'leave'}`));
      await call('factory_place', { placements: [] });
      const run = readRun(ws, 'demo');
      assert.equal(run.waiting.length, 0);
      assert.equal(run.observations.find(entry => entry.id === 'thermo-again')?.placement, sink ? 'deferred' : 'left');
    });
  }

  it('a headless follow-up slice never puts its own observations back into the end queue', async () => {
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature']);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const first = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, first.reviewId, [observation('gap', 'correctness')]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    assert.equal(readRun(ws, 'demo').waiting.length, 1);
    await withRun(ws, 'demo', run => addFollowUp(ws, run, slice('Follow up', [])));
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    commit(ws, 'follow.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await holdFixed(ws);
    const second = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, second.reviewId, [{ ...observation('again', 'missing-test'), path: 'follow.txt' }]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    const run = readRun(ws, 'demo');
    assert.equal(run.waiting.length, 0);
    assert.match(nextAction(run), /Run the retro/);
    assert.equal(run.observations.find(entry => entry.id === 'thermo-again')?.placement, 'left');
  });

  it('a headless follow-up slice with a sink defers its own end-default observations, not the end queue', async () => {
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature'], {}, { deferred: { kind: 'file' } });
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const first = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, first.reviewId, [observation('gap', 'correctness')]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    assert.equal(readRun(ws, 'demo').waiting.length, 1);
    await withRun(ws, 'demo', run => addFollowUp(ws, run, slice('Follow up', [])));
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    commit(ws, 'follow.txt');
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await holdFixed(ws);
    const second = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, second.reviewId, [{ ...observation('again', 'missing-test'), path: 'follow.txt' }]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    const run = readRun(ws, 'demo');
    assert.equal(run.waiting.length, 0);
    assert.match(nextAction(run), /Run the retro/);
    assert.equal(run.observations.find(entry => entry.id === 'thermo-again')?.placement, 'deferred');
  });

  it('a headless final green review reply says the defaults apply on completion and does not ask for the ask or factory_place', async () => {
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature']);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, reviewId, [observation('naming', 'naming')]);
    const caller = { ...ctx('main', 'main'), cwd: dir.root, hasUI: false, sessionManager: { getSessionId: () => 'session' } };
    const tool = load().get('factory_review_record');
    if (tool === undefined) throw new Error('no tool factory_review_record');
    const text = ((await tool.execute('id', {}, undefined, undefined, caller)) as Reply).content[0]?.text ?? '';
    assert.match(text, /factory_complete_slice places them by default/);
    assert.match(text, /Default placement/);
    assert.doesNotMatch(text, /Show the user one ask/);
    assert.doesNotMatch(text, /factory_place/);
  });

  it('a re-sliced headless follow-up slice keeps its children out of the end queue', async () => {
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature']);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const first = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, first.reviewId, [observation('gap', 'correctness')]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    await withRun(ws, 'demo', run => addFollowUp(ws, run, slice('Follow up', [])));
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    commit(ws, 'follow.txt');
    await withRun(ws, 'demo', async run => {
      const plan = planReslice(ws, run, [slice('Child one'), slice('Child two', ['Child one'])]);
      await applyReslice(ws, run, plan);
      assert.deepEqual(plan.children.map(child => child.fromEndQueue), [true, true]);
    });
    await withRun(ws, 'demo', run => runChecks(ws, run));
    await holdFixed(ws);
    const second = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, second.reviewId, [{ ...observation('again', 'missing-test'), path: 'follow.txt' }]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    assert.equal(readRun(ws, 'demo').waiting.length, 0);
  });

  it('a re-slice after a red review moves the unplaced observation to the first child', async () => {
    using dir = repo();
    const { full, ws } = await interactive(dir.root);
    await full([finding('security', 'high', 'leak'), observation('naming', 'correctness')]);
    await withRun(ws, 'demo', async run => {
      const plan = planReslice(ws, run, [slice('Child one'), slice('Child two', ['Child one'])]);
      assert.deepEqual(plan.children[0]?.unplaced.map(entry => entry.finding.id), ['thermo-naming']);
      assert.equal(plan.children[1]?.unplaced.length, 0);
    });
  });

  it('names factory_place in the next action while observations are unplaced, and factory_complete_slice after', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    await full([observation('naming', 'naming')]);
    assert.match(nextAction(readRun(ws, 'demo')), /factory_place/);
    await call('factory_place', { placements: [] });
    assert.match(nextAction(readRun(ws, 'demo')), /factory_complete_slice/);
  });

  it('a headless completion that is refused after the defaults would be filed files nothing, so the retry creates no duplicate issue', async () => {
    using gh = fakeGh();
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature'], {}, { deferred: { kind: 'github' } });
    await submitGreenWithObservation(ws);
    writeFileSync(join(ws.root, 'ok'), 'dirty\n');
    await assert.rejects(withRun(ws, 'demo', run => completeSlice(ws, run)), /Cannot complete the slice: commit or remove these changes first/);
    assert.equal(gh.calls().length, 0);
    writeFileSync(join(ws.root, 'ok'), 'x\n');
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    assert.equal(gh.calls().length, 1);
    assert.equal(readRun(ws, 'demo').slices[0]?.status, 'done');
  });

  /** Makes the ticket write of completeSlice fail, after the observations were placed. */
  const breakTicket = (ws: Workspace) => {
    const path = ticketPath(ws, 'demo', readRun(ws, 'demo').slices[0]!);
    rmSync(path, { force: true });
    mkdirSync(path);
  };

  it('an interactive completion that fails after its steps starts rolls the state back and rethrows the error', async () => {
    using dir = repo();
    const { call, full, ws } = await interactive(dir.root);
    await full([observation('naming', 'naming')]);
    await call('factory_place', { placements: [] });
    const before = readRun(ws, 'demo');
    breakTicket(ws);
    await assert.rejects(call('factory_complete_slice', {}), error => error instanceof Error && /EISDIR/.test(error.message) && !/after its default observations were placed/.test(error.message));
    const after = readRun(ws, 'demo');
    assert.equal(after.slices[0]?.status, 'active');
    assert.deepEqual(after.events, before.events, 'no slice-done event is kept');
  });

  it('a headless completion that fails after the defaults were placed keeps the placement and says so', async () => {
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature'], {}, { deferred: { kind: 'file' } });
    await submitGreenWithObservation(ws);
    breakTicket(ws);
    await assert.rejects(withRun(ws, 'demo', run => completeSlice(ws, run)), /failed after its default observations were placed/);
    const run = readRun(ws, 'demo');
    assert.equal(run.slices[0]?.status, 'active');
    assert.equal(run.slices[0]?.unplaced.length, 0);
    assert.equal(run.observations.length, 1);
    assert.equal(run.events.some(event => event.kind === 'slice-done'), false);
  });

  it('a headless completion that places nothing and then fails rolls the state back and rethrows the error', async () => {
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature']);
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, reviewId, []);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    const before = readRun(ws, 'demo');
    breakTicket(ws);
    await assert.rejects(withRun(ws, 'demo', run => completeSlice(ws, run)), error => error instanceof Error && /EISDIR/.test(error.message) && !/after its default observations were placed/.test(error.message));
    const after = readRun(ws, 'demo');
    assert.equal(after.slices[0]?.status, 'active');
    assert.deepEqual(after.events, before.events, 'no slice-done event is kept');
  });

  it('a headless Record deferred items slice leaves its correctness observation, so the run still becomes done', async () => {
    using repo = tempRepo('factory-place-', CHECKS_OK);
    const { call, ws } = await retroDoneRun(repo.root, { kind: 'file', path: 'notes/later.md' }, true);
    await call('factory_retro', { findings: [] });
    await reviewActive(ws, 'record', [observation('gap', 'correctness', 'comments')]);
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    const run = readRun(ws, 'demo');
    assert.equal(run.waiting.length, 0);
    assert.equal(run.observations.find(entry => entry.id === 'comments-gap')?.placement, 'left');
    assert.equal(run.status, 'done');
  });

  it('a headless run places the defaults with no dialog when the slice completes: end queue, and leave items to the deferred sink', async () => {
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature'], {}, { deferred: { kind: 'file' } });
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, reviewId, [observation('naming', 'naming'), observation('gap', 'correctness')]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    const run = readRun(ws, 'demo');
    assert.deepEqual(run.observations.map(entry => [entry.id, entry.placement]), [['thermo-gap', 'carried'], ['thermo-naming', 'deferred']]);
    assert.equal(run.deferred.length, 1);
    assert.equal(run.waiting.length, 1);
  });

  it('keeps the observations filed before a failing GitHub issue, and the retry files only the rest', async () => {
    using gh = fakeGh();
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature'], {}, { deferred: { kind: 'github' } });
    await withRun(ws, 'demo', run => runChecks(ws, run));
    const { reviewId } = await withRun(ws, 'demo', run => startReview(ws, run));
    await review(ws, reviewId, [longBody(observation('naming', 'naming')), longBody(observation('style', 'style'))]);
    await withRun(ws, 'demo', run => recordReview(ws, run));
    gh.failOn(2);
    await assert.rejects(withRun(ws, 'demo', run => completeSlice(ws, run)), /The deferred sink failed, so slice 01 is not complete: HTTP 502\. Items already filed/);
    const partial = readRun(ws, 'demo');
    assert.notEqual(partial.slices[0]?.status, 'done');
    assert.deepEqual(partial.observations.map(entry => [entry.id, entry.placement]), [['thermo-naming', 'deferred']]);
    assert.deepEqual(partial.slices[0]?.unplaced.map(entry => entry.finding.id), ['thermo-style']);

    gh.healed();
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    const done = readRun(ws, 'demo');
    assert.equal(done.slices[0]?.status, 'done');
    assert.deepEqual(done.observations.map(entry => [entry.id, entry.placement]), [['thermo-naming', 'deferred'], ['thermo-style', 'deferred']]);
    assert.equal(gh.calls().length, 3, 'one issue, one failure, one retry for the rest');
  });

  it('a headless run without a sink leaves the leave-by-default observations', async () => {
    using dir = repo();
    const { ws } = await headlessSubmitRun(dir.root, ['Feature']);
    await submitGreenWithObservation(ws);
    await withRun(ws, 'demo', run => completeSlice(ws, run));
    assert.deepEqual(readRun(ws, 'demo').observations.map(entry => [entry.id, entry.placement]), [['thermo-naming', 'left']]);
  });

  it('refuses an explicit defer without a sink', async () => {
    using dir = repo();
    const { call, full } = await interactive(dir.root);
    await full([observation('gap', 'correctness')]);
    await assert.rejects(call('factory_place', { placements: [{ id: 'thermo-gap', placement: 'defer' }] }), /No deferred sink/);
  });

  it('reads the carried keys line by exact key, not by substring, and reports a section without one', () => {
    const section = `### From review 01-r1 of slice 01 "Feature"\n\nx\n\n${carriedKeysLine(['01-r1:thermo-naming-long'])}`;
    assert.equal(carriesKey(section, '01-r1:thermo-naming-long'), true);
    assert.equal(carriesKey(section, '01-r1:thermo-naming'), false);
    assert.equal(carriesKey('### From green review 01-r1 of slice 01 "Feature"\n\nx', '01-r1:thermo-naming'), undefined);
  });
});
