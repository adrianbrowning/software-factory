import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { type Command, ctx, load } from './extension.ts';
import { loadConfig } from '../src/config.ts';
import { resetModuleState } from '../src/index.ts';
import { planCoverageWarning } from '../src/plan-coverage.ts';
import { retroPlanWarning } from '../src/retro.ts';
import { readRun } from '../src/run.ts';
import { CHECKS_OK, slice, tempRepo } from './helpers.ts';

beforeEach(() => resetModuleState());

const COVERAGE_WARNING =
  'Warning: these whatToBuild sentences share no distinctive key word with any acceptance criterion of their slice, so a behavior they name may have no criterion. ' +
  'Give each such behavior an acceptance criterion, or leave a sentence that asks for no change as it is. The warning refuses nothing.';
const BUILD = 'The event holds the title line and the body. An empty body adds nothing after the title line.';
const proposed = (id: string, title: string, whatToBuild: string, acceptance: string[]) => ({ acceptance, id, title, whatToBuild });

describe('planCoverageWarning', () => {
  it('flags the sentence whose distinctive key words no criterion holds, and not the covered one', () => {
    assert.equal(
      planCoverageWarning([proposed('01', 'Event body', BUILD, ['The event holds the title line and the body.'])]),
      `${COVERAGE_WARNING}\n- Slice 01 "Event body": An empty body adds nothing after the title line.`,
    );
  });

  it('flags nothing when a second criterion holds a distinctive key word of that sentence', () => {
    assert.equal(planCoverageWarning([proposed('01', 'Event body', BUILD, ['The event holds the title line and the body.', 'An empty body adds no text.'])]), undefined);
  });

  it('never flags a sentence with no distinctive key word, even when no criterion holds any of its words', () => {
    const build = 'Render the widget panel on startup. Render the widget panel.';
    assert.equal(planCoverageWarning([proposed('01', 'Panel', build, ['Runs at startup'])]), undefined);
    assert.equal(planCoverageWarning([proposed('01', 'Panel', 'Render the widget panel.', ['Runs at startup'])]), `${COVERAGE_WARNING}\n- Slice 01 "Panel": Render the widget panel.`);
  });

  it('counts no short word or stop-list word as a key word, in a sentence or in a criterion', () => {
    const build = 'Render the widget panel quickly. The widget panel is now and then what they would see.';
    assert.equal(planCoverageWarning([proposed('01', 'Panel', build, ['Render quickly'])]), undefined);
    assert.equal(
      planCoverageWarning([proposed('01', 'Panel', 'Show the gizmo when it fails.', ['It is the one they would see when run.'])]),
      `${COVERAGE_WARNING}\n- Slice 01 "Panel": Show the gizmo when it fails.`,
    );
  });

  it('matches each slice against its own criteria and lists flagged lines in plan and sentence order', () => {
    const first = proposed('01', 'First', 'Parse the config file. Cache parsed values. Report errors loudly.', ['Report errors to the user']);
    const second = proposed('02', 'Second', 'Write the cache to disk. Emit metrics.', ['Parse config file and cache parsed values on disk']);
    assert.equal(
      planCoverageWarning([first, second]),
      `${COVERAGE_WARNING}\n- Slice 01 "First": Parse the config file.\n- Slice 01 "First": Cache parsed values.\n- Slice 02 "Second": Emit metrics.`,
    );
  });

  it('keeps a period inside a token in its sentence', () => {
    assert.equal(
      planCoverageWarning([proposed('01', 'Gates', 'Call gate() from src/gates.ts before saving. Log the result.', ['Log the result'])]),
      `${COVERAGE_WARNING}\n- Slice 01 "Gates": Call gate() from src/gates.ts before saving.`,
    );
  });

  it('keeps the flagged sentence as written, with its whitespace runs collapsed', () => {
    assert.equal(
      planCoverageWarning([proposed('01', 'Keys', 'Log the result. Add a basic auth loop\n  where each finding gets a stable key=value id.', ['Log the result'])]),
      `${COVERAGE_WARNING}\n- Slice 01 "Keys": Add a basic auth loop where each finding gets a stable key=value id.`,
    );
  });

  it('keeps a flagged sentence longer than 1000 characters whole', () => {
    const long = `Emit ${'metrics '.repeat(150)}now.`;
    assert.equal(planCoverageWarning([proposed('01', 'Long', `Log the result. ${long}`, ['Log the result'])]), `${COVERAGE_WARNING}\n- Slice 01 "Long": ${long}`);
  });

  it('matches key words in lowercased text', () => {
    assert.equal(planCoverageWarning([proposed('01', 'Metrics', 'Emit Metrics.', ['emit metrics'])]), undefined);
    assert.equal(planCoverageWarning([proposed('01', 'Metrics', 'Emit Metrics.', ['Log errors'])]), `${COVERAGE_WARNING}\n- Slice 01 "Metrics": Emit Metrics.`);
  });

  it('splits sentences after a question mark and an exclamation mark', () => {
    assert.equal(
      planCoverageWarning([proposed('01', 'Split', 'Retry the upload? Emit metrics!', ['Log errors'])]),
      `${COVERAGE_WARNING}\n- Slice 01 "Split": Retry the upload?\n- Slice 01 "Split": Emit metrics!`,
    );
  });

  it('counts a 4-character word as a key word', () => {
    assert.equal(planCoverageWarning([proposed('01', 'Panel', 'Show the gizmo.', ['Show it'])]), undefined);
  });

  it('takes a distinctive key word within its own slice\'s whatToBuild, not across the plan', () => {
    const first = proposed('01', 'Retry', 'Add retry logic to the fetch client.', ['Add retry logic to the fetch client']);
    const second = proposed('02', 'Report', 'Write the report file. Add retry logic to the fetch client.', ['Write the report file']);
    assert.equal(planCoverageWarning([first, second]), `${COVERAGE_WARNING}\n- Slice 02 "Report": Add retry logic to the fetch client.`);
  });
});

const FLAGGED = slice('Event body', [], { acceptance: ['The event holds the title line and the body.'], whatToBuild: BUILD });
const BLOCK = `${COVERAGE_WARNING}\n- Slice 01 "Event body": An empty body adds nothing after the title line.`;
const SUMMARY = (title: string, seams: string) => `01. ${title}\n   blocked by: none\n   seams: ${seams}\n   ~500 tokens`;
const RETRO_TITLE = 'issue-859/retro: Intake rule for broken prompt rules has no gate of its own';
const source = (title: string) => ({ body: 'Do it', kind: 'text' as const, ref: 'pasted', title });
const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]?.text ?? '';

function interactive(root: string, confirms: string[]) {
  const confirm = async (_title: string, message: string) => {
    confirms.push(message);
    return !message.includes('REJECT');
  };
  const caller = { ...ctx('main', 'main'), cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm, notify() {} } };
  const tools = load();
  return async (name: string, params: unknown) => text(await (tools.get(name) ?? assert.fail('no tool')).execute('id', params, undefined, undefined, caller));
}

/** The dialog body after its base line, and the reply after its `Plan approved. Tickets are in ...` line. */
function afterFirstLine(dialog: string, reply: string) {
  assert.match(dialog, /^Slice 01 branches from [^\n]*\.\n\n/);
  assert.match(reply, /^Plan approved\. Tickets are in \.scratch\/demo\/issues\.\n/);
  return { dialog: dialog.slice(dialog.indexOf('\n\n') + 2), reply: reply.slice(reply.indexOf('\n') + 1) };
}

describe('factory_plan coverage warning', () => {
  it('shows the block between the base line and the plan summary, and between Plan approved and Next:', async () => {
    using repo = tempRepo('factory-coverage-warn-', CHECKS_OK);
    const confirms: string[] = [];
    const call = interactive(repo.root, confirms);
    await call('factory_start', { feature: 'demo', source: source('Plain') });
    const reply = await call('factory_plan', { slices: [FLAGGED] });
    const after = afterFirstLine(confirms.at(-1) ?? '', reply);
    assert.equal(after.dialog, `${BLOCK}\n\n${SUMMARY('Event body', 'cli')}`);
    assert.ok(after.reply.startsWith(`${BLOCK}\nNext: `), after.reply);
  });

  it('puts the retro plan warning before the block for a retro source whose slices have no seams', async () => {
    using repo = tempRepo('factory-coverage-retro-', CHECKS_OK);
    const confirms: string[] = [];
    const call = interactive(repo.root, confirms);
    await call('factory_start', { feature: 'demo', source: source(RETRO_TITLE) });
    const reply = await call('factory_plan', { slices: [{ ...FLAGGED, noTestReason: 'docs only', seams: [] }] });
    const after = afterFirstLine(confirms.at(-1) ?? '', reply);
    const retro = retroPlanWarning(source(RETRO_TITLE), [{ seams: [] }]) ?? assert.fail('no retro warning');
    assert.equal(after.dialog, `${retro}\n\n${BLOCK}\n\n${SUMMARY('Event body', 'none (docs only)')}`);
    assert.ok(after.reply.startsWith(`${retro}\n${BLOCK}\nNext: `), after.reply);
  });

  it('adds nothing to the dialog or the reply when no sentence is flagged', async () => {
    using repo = tempRepo('factory-coverage-none-', CHECKS_OK);
    const confirms: string[] = [];
    const call = interactive(repo.root, confirms);
    await call('factory_start', { feature: 'demo', source: source('Plain') });
    const covered = { ...FLAGGED, acceptance: [...FLAGGED.acceptance, 'An empty body adds no text.'] };
    const reply = await call('factory_plan', { slices: [covered] });
    const dialog = confirms.at(-1) ?? '';
    assert.ok(!dialog.includes('whatToBuild sentences share no distinctive key word'), dialog);
    assert.ok(!reply.includes('whatToBuild sentences share no distinctive key word'), reply);
    const after = afterFirstLine(dialog, reply);
    assert.equal(after.dialog, SUMMARY('Event body', 'cli'));
    assert.ok(after.reply.startsWith('Next: '), after.reply);
  });

  it('leaves the rejection reply unchanged for a plan with a flagged sentence', async () => {
    using repo = tempRepo('factory-coverage-reject-', CHECKS_OK);
    const confirms: string[] = [];
    const call = interactive(repo.root, confirms);
    await call('factory_start', { feature: 'demo', source: source('Plain') });
    const reply = await call('factory_plan', { slices: [{ ...FLAGGED, title: 'REJECT' }] });
    const dialog = confirms.at(-1) ?? assert.fail('no dialog');
    assert.ok(dialog.includes(`\n\n${COVERAGE_WARNING}\n- Slice 01 "REJECT": An empty body adds nothing after the title line.\n\n`), dialog);
    assert.equal(reply, 'The user rejected the plan. Ask what to change, then call factory_plan again.');
  });

  it('a headless run replies Plan approved with the block and records it in the gate plan (auto) event', async () => {
    using repo = tempRepo('factory-coverage-headless-', { ...CHECKS_OK, 'ticket.md': '# Plain\n\nBuild it.\n' });
    const commands = new Map<string, Command>();
    const tools = load({ commands, sent: [], sentOptions: [] });
    const main = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
    await commands.get('factory')?.handler('headless ticket.md', main);
    const reply = text(await (tools.get('factory_plan') ?? assert.fail('no tool')).execute('id', { slices: [FLAGGED] }, undefined, undefined, main));
    assert.match(reply, /^Plan approved\. Tickets are in /);
    assert.ok(reply.includes(`\n${BLOCK}\nNext: `), reply);
    const ws = { config: loadConfig(repo.root), root: repo.root };
    const event = readRun(ws, 'ticket').events.find(item => item.kind === 'autonomous' && item.detail.startsWith('gate plan (auto)')) ?? assert.fail('no gate plan event');
    assert.ok(event.detail.includes(`\n${COVERAGE_WARNING}\n- Slice 01 "Event body": An empty body adds nothing after the title line.\n`), event.detail);
  });

  it('factory_follow_up and factory_reslice show no coverage warning for a flagged sentence', async () => {
    using repo = tempRepo('factory-coverage-followup-', CHECKS_OK);
    const confirms: string[] = [];
    const call = interactive(repo.root, confirms);
    await call('factory_start', { feature: 'demo', source: source('Plain') });
    await call('factory_plan', { slices: [slice('Plain')] });
    const flaggedInput = { acceptance: FLAGGED.acceptance, whatToBuild: BUILD };
    const followUp = await call('factory_follow_up', { ...flaggedInput, estimateTokens: 500, seams: ['cli'], title: 'Event body later' });
    assert.match(followUp, /^Slice 02 "Event body later" is added on /);
    const followUpDialog = confirms.at(-1) ?? '';
    assert.ok(followUpDialog.includes(BUILD), followUpDialog);
    await call('factory_next', {});
    const resliced = await call('factory_reslice', { slices: [slice('Part one', [], flaggedInput), slice('Part two', ['Part one'])] });
    assert.match(resliced, /^Now on slice 01 "Part one"/);
    const resliceDialog = confirms.at(-1) ?? '';
    assert.ok(resliceDialog.startsWith('01. Part one'), resliceDialog);
    for (const shown of [followUpDialog, followUp, resliceDialog, resliced]) assert.ok(!shown.includes('whatToBuild sentences share no distinctive key word'), shown);
  });
});

/** Runs `/factory headless ticket.md`, then factory_plan with `slices`; the reply, the gate plan (auto) event detail, and the dialog's base line built from the run's base. */
async function headlessPlan(root: string, slices: unknown[]) {
  const commands = new Map<string, Command>();
  const tools = load({ commands, sent: [], sentOptions: [] });
  const main = { ...ctx('main', 'main'), cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
  await commands.get('factory')?.handler('headless ticket.md', main);
  const reply = text(await (tools.get('factory_plan') ?? assert.fail('no tool')).execute('id', { slices }, undefined, undefined, main));
  const run = readRun({ config: loadConfig(root), root }, 'ticket');
  const event = run.events.find(item => item.kind === 'autonomous' && item.detail.startsWith('gate plan (auto)')) ?? assert.fail('no gate plan event');
  const where = `Slice 01 branches from ${run.baseRef} (${(run.baseSha ?? assert.fail('no base sha')).slice(0, 12)}); PRs target ${run.trunk}.`;
  return { detail: event.detail, reply, where };
}

/** One sentence of 100 words, `<tag>x0` to `<tag>x99` (990 characters for a 6-character tag), whose key words no other sentence or criterion holds. */
const longSentence = (tag: string) => `${Array.from({ length: 100 }, (_, k) => `${tag}x${k}`).join(' ')}.`;
const TITLE_LINE = 'gate plan (auto): Approve 1 slices for "ticket"?';

describe('factory_plan headless gate plan (auto) event limit', () => {
  it('keeps the whole coverage block and the plan summary line when the block is longer than 2,000 characters', async () => {
    using repo = tempRepo('factory-coverage-long-block-', { ...CHECKS_OK, 'ticket.md': '# Plain\n\nBuild it.\n' });
    const sentences = ['gizmoa', 'gizmob', 'gizmoc'].map(longSentence);
    const flagged = slice('Event body', [], { acceptance: ['The event holds the title line.'], whatToBuild: `The event holds the title line. ${sentences.join(' ')}` });
    const block = [COVERAGE_WARNING, ...sentences.map(sentence => `- Slice 01 "Event body": ${sentence}`)].join('\n');
    assert.ok(block.length > 2_000, String(block.length));
    const { detail, reply } = await headlessPlan(repo.root, [flagged]);
    assert.match(reply, /^Plan approved\. Tickets are in /);
    assert.ok(detail.includes(`\n${block}\n\n01. Event body\n`), detail);
  });

  it('clips the body past the redacted coverage block at 2,000 characters', async () => {
    using repo = tempRepo('factory-coverage-long-summary-', { ...CHECKS_OK, 'ticket.md': '# Plain\n\nBuild it.\n' });
    const credential = `ghp_${'a'.repeat(30)}`;
    const seam = `cli ${'seam '.repeat(500).trim()}`;
    const flagged = slice('Event body', [], {
      acceptance: ['The event holds the title line and the body.'],
      seams: [seam],
      whatToBuild: `The event holds the title line and the body. An empty body adds nothing after ${credential} line.`,
    });
    const { detail, where } = await headlessPlan(repo.root, [flagged]);
    const redactedBlock = `${COVERAGE_WARNING}\n- Slice 01 "Event body": An empty body adds nothing after <REDACTED> line.`;
    const body = `${where}\n\n${redactedBlock}\n\n${SUMMARY('Event body', seam)}`;
    const limit = 2_000 + redactedBlock.length + 2;
    assert.ok(body.length > limit, String(body.length));
    assert.equal(detail, `${TITLE_LINE}\n${body.slice(0, limit)}\n[${body.length - limit} characters not shown]`);
  });

  it('clips the body past the redacted coverage block at 2,000 characters when the retro plan warning comes before the block', async () => {
    using repo = tempRepo('factory-coverage-long-retro-', { ...CHECKS_OK, 'ticket.md': `# ${RETRO_TITLE}\n\nBuild it.\n` });
    const reason = `prose ${'only '.repeat(500).trim()}`;
    const flagged = slice('Event body', [], { acceptance: ['The event holds the title line and the body.'], noTestReason: reason, seams: [], whatToBuild: BUILD });
    const { detail, where } = await headlessPlan(repo.root, [flagged]);
    const retro = retroPlanWarning(source(RETRO_TITLE), [{ seams: [] }]) ?? assert.fail('no retro warning');
    const body = `${where}\n\n${retro}\n\n${BLOCK}\n\n${SUMMARY('Event body', `none (${reason})`)}`;
    const limit = 2_000 + BLOCK.length + 2;
    assert.ok(body.length > limit + retro.length, String(body.length));
    assert.equal(detail, `${TITLE_LINE}\n${body.slice(0, limit)}\n[${body.length - limit} characters not shown]`);
  });

  it('clips a body with no flagged sentence at 2,000 characters', async () => {
    using repo = tempRepo('factory-coverage-long-plain-', { ...CHECKS_OK, 'ticket.md': '# Plain\n\nBuild it.\n' });
    const seam = `cli ${'seam '.repeat(500).trim()}`;
    const covered = slice('Event body', [], { seams: [seam] });
    const { detail, where } = await headlessPlan(repo.root, [covered]);
    const body = `${where}\n\n${SUMMARY('Event body', seam)}`;
    assert.ok(body.length > 2_000, String(body.length));
    assert.equal(detail, `${TITLE_LINE}\n${body.slice(0, 2_000)}\n[${body.length - 2_000} characters not shown]`);
  });
});
