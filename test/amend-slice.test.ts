import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { type Command, ctx, load, loadWithActiveTools } from './extension.ts';
import { loadConfig } from '../src/config.ts';
import { followUpOverlap } from '../src/follow-up-overlap.ts';
import { resetModuleState } from '../src/index.ts';
import { carriedKeysLine } from '../src/legacy-observations.ts';
import { readRun, statePath, ticketPath, withRun, type Workspace } from '../src/run.ts';
import { runChecks } from '../src/review.ts';
import { approvePlan, nextSlice, planSlices } from '../src/workflow.ts';
import { CHECKS_OK, commit, type Reply, sh, slice, tempRepo } from './helpers.ts';

beforeEach(() => resetModuleState());

const OLD_BUILD = 'Print the old greeting.';
const NEW_BUILD = 'Print the new greeting.';
const DOC_BUILD = 'Change the retry budget wording for reviewers.';
const SLICES = [slice('Feature'), slice('Later', [], { acceptance: ['Old criterion one', 'Old criterion two'], whatToBuild: OLD_BUILD })];

/**
 * Starts the interactive run 'demo' with the slices 01 "Feature" and 02 "Later" and takes slice 01, unless `start` is
 * false. `answer` is the reply to each dialog (default true); `asked` holds each dialog's title and body.
 */
async function amendRun(root: string, { answer = true, start = true }: { answer?: boolean; start?: boolean } = {}) {
  const tools = load();
  const asked: { body: string; title: string }[] = [];
  const caller = {
    ...ctx('main', 'main'),
    cwd: root,
    hasUI: true,
    sessionManager: { getSessionId: () => 'session' },
    ui: { confirm: async (title: string, body: string) => (asked.push({ body, title }), answer), notify() {} },
  };
  const call = async (name: string, params: unknown) => {
    const tool = tools.get(name) ?? assert.fail(`no tool ${name}`);
    return ((await tool.execute('id', params, undefined, undefined, caller)) as Reply).content[0]?.text ?? '';
  };
  await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
  const ws: Workspace = { config: loadConfig(root), root };
  await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, SLICES)));
  if (start) await withRun(ws, 'demo', run => nextSlice(ws, run));
  asked.length = 0;
  const later = () => readRun(ws, 'demo').slices[1] ?? assert.fail('no slice 02');
  const ticket = () => readFileSync(ticketPath(ws, 'demo', later()), 'utf8');
  return { asked, call, later, ticket, ws };
}

/** The run state file and slice 02's ticket file, as text, to show a refusal changed neither. */
function snapshotFiles(ws: Workspace, ticket: () => string) {
  return { state: readFileSync(statePath(ws, 'demo'), 'utf8'), ticket: ticket() };
}

describe('factory_amend_slice', () => {
  it('replaces the whatToBuild of a pending slice, keeps its other fields, rewrites its ticket and replies with the slice, field, ticket and Next', async () => {
    using repo = tempRepo('factory-amend-', CHECKS_OK);
    const { call, later, ticket, ws } = await amendRun(repo.root);
    const before = later();
    const reply = await call('factory_amend_slice', { slice: '02', whatToBuild: NEW_BUILD });
    const after = later();
    assert.deepEqual(after, { ...before, whatToBuild: NEW_BUILD });
    assert.match(ticket(), /\n\*\*What to build:\*\* Print the new greeting\.\n/);
    assert.doesNotMatch(ticket(), /old greeting/);
    assert.match(ticket(), /\n- \[ \] Old criterion one\n- \[ \] Old criterion two\n/);
    const path = ticketPath(ws, 'demo', after);
    assert.ok(reply.startsWith(`Slice 02 "Later" amended: whatToBuild.\nTicket updated: ${path}\nNext: `), reply);
    assert.match(reply.slice(reply.indexOf('\nNext: ')), /^\nNext: [^\n]+$/);
  });

  it('replaces the whole acceptance list and keeps the whatToBuild', async () => {
    using repo = tempRepo('factory-amend-', CHECKS_OK);
    const { call, later, ticket } = await amendRun(repo.root);
    const before = later();
    const reply = await call('factory_amend_slice', { acceptance: ['Old criterion one', 'New criterion'], slice: '02' });
    assert.deepEqual(later(), { ...before, acceptance: ['Old criterion one', 'New criterion'] });
    assert.match(ticket(), /\n## Acceptance criteria\n\n- \[ \] Old criterion one\n- \[ \] New criterion\n\n/);
    assert.doesNotMatch(ticket(), /Old criterion two/);
    assert.match(ticket(), /\n\*\*What to build:\*\* Print the old greeting\.\n/);
    assert.match(reply, /^Slice 02 "Later" amended: acceptance\.\n/);
  });

  it('given both fields, replaces both', async () => {
    using repo = tempRepo('factory-amend-', CHECKS_OK);
    const { call, later, ticket } = await amendRun(repo.root);
    const before = later();
    const reply = await call('factory_amend_slice', { acceptance: ['New criterion'], slice: '02', whatToBuild: NEW_BUILD });
    assert.deepEqual(later(), { ...before, acceptance: ['New criterion'], whatToBuild: NEW_BUILD });
    assert.doesNotMatch(ticket(), /Old criterion|old greeting/);
    assert.match(reply, /^Slice 02 "Later" amended: whatToBuild, acceptance\.\n/);
  });

  it('adds one amend event naming the slice and the changed fields', async () => {
    using repo = tempRepo('factory-amend-', CHECKS_OK);
    const { call, ws } = await amendRun(repo.root);
    const count = readRun(ws, 'demo').events.length;
    await call('factory_amend_slice', { acceptance: ['New criterion'], slice: '02', whatToBuild: NEW_BUILD });
    const events = readRun(ws, 'demo').events;
    assert.equal(events.length, count + 1);
    assert.deepEqual({ ...events.at(-1), at: undefined }, { at: undefined, detail: 'slice 02: whatToBuild, acceptance', kind: 'amend', slice: '02' });
  });

  it('shows one dialog with the new whatToBuild and acceptance list, and shows no doc-copy, overlap or coverage warning', async () => {
    using repo = tempRepo('factory-amend-', CHECKS_OK);
    const { asked, call, later, ws } = await amendRun(repo.root);
    // A Markdown file the done slice 01 changed with key words of the new whatToBuild, as factory_follow_up would warn about.
    mkdirSync(dirname(join(repo.root, 'docs/greeting.md')), { recursive: true });
    writeFileSync(join(repo.root, 'docs/greeting.md'), 'The retry budget wording for reviewers.\n');
    sh(repo.root, 'add', 'docs/greeting.md');
    sh(repo.root, 'commit', '-qm', 'docs');
    // A waiting carried item whose ledger observation of done slice 01 points at a file slice 01 changed, as factory_follow_up would report as overlap.
    const key = '01-r1:thermo-greeting';
    await withRun(ws, 'demo', run => {
      run.slices[0]!.status = 'done';
      run.observations = [{ id: 'thermo-greeting', key, location: 'docs/greeting.md:1', placement: 'carried', problem: 'p', to: 'end', review: '01-r1', slice: '01', title: 't' }];
      run.waiting = [`### From green review 01-r1 of slice 01 "Feature"\n\nobservation\n\n${carriedKeysLine([key])}`];
    });
    assert.match(await followUpOverlap(repo.root, readRun(ws, 'demo')), /^Overlap with done slices \(file-level\):\n- 01-r1:thermo-greeting \(docs\/greeting\.md\)/);
    const reply = await call('factory_amend_slice', { acceptance: ['New criterion', 'Second'], slice: '02', whatToBuild: DOC_BUILD });
    assert.deepEqual(asked, [{ body: `What to build:\n${DOC_BUILD}\n\nAcceptance:\n- New criterion\n- Second`, title: 'Amend slice 02 "Later"?' }]);
    assert.match(reply, new RegExp(`^Slice 02 "Later" amended: whatToBuild, acceptance\\.\\nTicket updated: ${ticketPath(ws, 'demo', later()).replaceAll(/[.*+?^${}()|[\]\\/]/g, '\\$&')}\\nNext: [^\\n]+$`));
    assert.doesNotMatch(reply, /Overlap with done slices/);
    assert.doesNotMatch(asked[0]?.body ?? '', /Overlap with done slices/);
  });

  it('shows only the new acceptance list when only acceptance is given', async () => {
    using repo = tempRepo('factory-amend-', CHECKS_OK);
    const { asked, call } = await amendRun(repo.root);
    await call('factory_amend_slice', { acceptance: ['New criterion'], slice: '02' });
    assert.deepEqual(asked, [{ body: 'Acceptance:\n- New criterion', title: 'Amend slice 02 "Later"?' }]);
  });

  it('changes nothing when the user declines the dialog, and says the slice was kept unchanged', async () => {
    using repo = tempRepo('factory-amend-', CHECKS_OK);
    const { asked, call, ticket, ws } = await amendRun(repo.root, { answer: false });
    const before = snapshotFiles(ws, ticket);
    const reply = await call('factory_amend_slice', { slice: '02', whatToBuild: NEW_BUILD });
    assert.equal(asked.length, 1);
    assert.equal(reply, 'The user kept slice 02 unchanged. Ask how to word the change.');
    assert.deepEqual(snapshotFiles(ws, ticket), before);
  });

  describe('refuses, changing nothing and asking nothing', () => {
    async function refused(root: string, params: Record<string, unknown>, message: string, setup?: (ws: Workspace) => Promise<void>, start = true) {
      const run = await amendRun(root, { start });
      await setup?.(run.ws);
      const before = snapshotFiles(run.ws, run.ticket);
      await assert.rejects(run.call('factory_amend_slice', params), { message });
      assert.deepEqual(snapshotFiles(run.ws, run.ticket), before);
      assert.deepEqual(run.asked, []);
      return run;
    }

    it('when neither whatToBuild nor acceptance is given; giving one then amends the slice', async () => {
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      const { call, later } = await refused(repo.root, { slice: '02' }, 'Give whatToBuild, acceptance or both to amend slice 02.');
      await call('factory_amend_slice', { slice: '02', whatToBuild: NEW_BUILD });
      assert.equal(later().whatToBuild, NEW_BUILD);
    });

    it('when acceptance is an empty list, by the tool\'s advertised schema', async () => {
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      const { later } = await refused(repo.root, { acceptance: [], slice: '02' }, 'Validation failed for tool "factory_amend_slice":\n  - acceptance: Too small: expected array to have >=1 items');
      assert.deepEqual(later().acceptance, ['Old criterion one', 'Old criterion two']);
    });

    it('when whatToBuild exceeds the schema upper bound', async () => { // allow-no-assertion: refused asserts the reply and the unchanged run
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      await refused(repo.root, { slice: '02', whatToBuild: 'x'.repeat(2001) }, 'Validation failed for tool "factory_amend_slice":\n  - whatToBuild: Too big: expected string to have <=2000 characters');
    });

    it('when whatToBuild is at the schema upper bound', async () => {
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      const { call, later } = await amendRun(repo.root);
      const atLimit = 'x'.repeat(2000);
      await call('factory_amend_slice', { slice: '02', whatToBuild: atLimit });
      assert.equal(later().whatToBuild, atLimit);
    });

    it('when an acceptance item exceeds the schema upper bound', async () => { // allow-no-assertion: refused asserts the reply and the unchanged run
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      await refused(repo.root, { acceptance: ['x'.repeat(501)], slice: '02' }, 'Validation failed for tool "factory_amend_slice":\n  - acceptance.0: Too big: expected string to have <=500 characters');
    });

    it('when an acceptance item is at the schema upper bound', async () => {
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      const { call, later } = await amendRun(repo.root);
      const atLimit = 'x'.repeat(500);
      await call('factory_amend_slice', { acceptance: [atLimit], slice: '02' });
      assert.deepEqual(later().acceptance, [atLimit]);
    });

    it('when no slice has the id', async () => { // allow-no-assertion: refused asserts the reply and the unchanged run
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      await refused(repo.root, { slice: '09', whatToBuild: NEW_BUILD }, 'No slice has id "09".');
    });

    it('when the slice is active', async () => { // allow-no-assertion: refused asserts the reply and the unchanged run
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      await refused(repo.root, { slice: '01', whatToBuild: NEW_BUILD }, 'Slice 01 is active; factory_amend_slice changes only a pending slice that has not started.');
    });

    it('when the slice is done', async () => { // allow-no-assertion: refused asserts the reply and the unchanged run
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      const markDone = (ws: Workspace) => withRun(ws, 'demo', run => { run.slices[0]!.status = 'done'; });
      await refused(repo.root, { slice: '01', whatToBuild: NEW_BUILD }, 'Slice 01 is done; factory_amend_slice changes only a pending slice that has not started.', markDone);
    });

    it('when a later pending slice\'s branch was created after the active slice was started', async () => { // allow-no-assertion: refused asserts the reply and the unchanged run
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      const create = async (ws: Workspace) => { sh(repo.root, 'branch', readRun(ws, 'demo').slices[1]!.branch); };
      await refused(repo.root, { slice: '02', whatToBuild: NEW_BUILD }, 'Slice 02 has started: its branch factory/demo/02-later exists. factory_amend_slice changes only a pending slice whose branch does not exist yet.', create);
    });

    it('when a pending slice was started by factory_next and went back to pending', async () => { // allow-no-assertion: refused asserts the reply and the unchanged run
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      const backToPending = (ws: Workspace) => withRun(ws, 'demo', run => { run.slices[0]!.status = 'pending'; });
      await refused(repo.root, { slice: '01', whatToBuild: NEW_BUILD }, 'Slice 01 has started: its branch factory/demo/01-feature exists. factory_amend_slice changes only a pending slice whose branch does not exist yet.', backToPending);
    });

    it('while the active slice\'s review is open (phase review)', async () => {
      using repo = tempRepo('factory-amend-', CHECKS_OK);
      const toReview = async (ws: Workspace) => {
        commit(ws, 'ok');
        await withRun(ws, 'demo', run => runChecks(ws, run));
        assert.equal(readRun(ws, 'demo').slices[0]?.phase, 'review');
      };
      await refused(repo.root, { slice: '02', whatToBuild: NEW_BUILD }, 'Slice 01 is in review: its review data lists the later slices\' whatToBuild and acceptance, so no slice is amended while that review is open.', toReview);
    });
  });
});

describe('factory_amend_slice activation', () => {
  it('is active once factory_start starts a run', async () => {
    using repo = tempRepo('factory-amend-', CHECKS_OK);
    const { activeTools, tools } = loadWithActiveTools({ initialActive: ['factory_start'] });
    const caller = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
    assert.ok(!activeTools().includes('factory_amend_slice'));
    await tools.get('factory_start')?.execute('id', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } }, undefined, undefined, caller);
    assert.ok(activeTools().includes('factory_amend_slice'));
  });
});

describe('factory_amend_slice in a headless run', () => {
  it('accepts an acceptance list that drops a criterion of the approved plan', async () => {
    using repo = tempRepo('factory-amend-', CHECKS_OK);
    const commands = new Map<string, Command>();
    const tools = load({ commands, sent: [] });
    const noDialog = async (title: string) => assert.fail(`dialog: ${title}`);
    const caller = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: noDialog, notify() {}, select: noDialog } };
    await commands.get('factory')?.handler('headless demo.md', caller);
    const ws: Workspace = { config: loadConfig(repo.root), root: repo.root };
    await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, SLICES)));
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    await tools.get('factory_amend_slice')?.execute('id', { acceptance: ['Old criterion one'], slice: '02' }, undefined, undefined, caller);
    assert.deepEqual(readRun(ws, 'demo').slices[1]?.acceptance, ['Old criterion one']);
  });
});
