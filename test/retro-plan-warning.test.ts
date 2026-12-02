import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { beforeEach, describe, it } from 'node:test';
import { type Command, ctx, load } from './extension.ts';
import { loadConfig } from '../src/config.ts';
import { resetModuleState } from '../src/index.ts';
import { isRetroSource, retroPlanWarning } from '../src/retro.ts';
import { readRun, runDir } from '../src/run.ts';
import { CHECKS_OK, slice, tempRepo } from './helpers.ts';

beforeEach(() => resetModuleState());

const WARNING =
  'Warning: this run covers a factory retro issue and no slice of this plan names a test seam, so the plan may change only prose files. ' +
  'When the issue reports that an agent broke a rule its prompt already states, the plan needs a check that does not depend on the same agent obeying it ' +
  '(for example a gate in a factory_* tool or a check by a second agent such as the review validator), not only another prompt line; ' +
  'see the paragraph that starts "When the issue (for example a retro finding) reports" in skills/software-factory/SKILL.md section 2. ' +
  'The warning refuses nothing.';
const RETRO_TITLE = 'issue-859/retro: Intake rule for broken prompt rules has no gate of its own';
const PROSE = slice('Docs', [], { noTestReason: 'docs only', seams: [] });
const src = (title: string, body = 'Do it', related?: { ref: string; title: string }[]) => ({ body, kind: 'text' as const, ref: 'pasted', title, ...(related === undefined ? {} : { related }) });

describe('isRetroSource', () => {
  const cases: [string, ReturnType<typeof src>, boolean][] = [
    ['retro title', src(RETRO_TITLE), true],
    ['retro body line', src('Plain', 'x\nRetro finding (factory, coding-standards, low)\ny'), true],
    ['filed-by body', src('Plain', 'Category: agents-md. Severity: low. Filed by a software-factory retro.'), true],
    ['related retro title', src('Plain', 'x', [{ ref: '12', title: 'issue-12/retro: x' }]), true],
    ['deferred observation title', src('issue-859/01: Rename foo'), false],
    ['no run prefix', src('retro: foo'), false],
    ['not at the start', src('Fix the issue-859/retro: thing'), false],
    ['body mention', src('Plain', 'See the Retro finding (x) above'), false],
    ['plain issue', src('Plain'), false],
  ];
  for (const [name, source, expected] of cases) it(name, () => assert.equal(isRetroSource(source), expected));
});

describe('retroPlanWarning', () => {
  it('returns the full warning when every slice has no seams', () => assert.equal(retroPlanWarning(src(RETRO_TITLE), [{ seams: [] }]), WARNING));

  it('returns nothing when a slice names a seam', () => assert.equal(retroPlanWarning(src(RETRO_TITLE), [{ seams: [] }, { seams: ['cli'] }]), undefined));

  it('returns nothing for a non-retro source', () => assert.equal(retroPlanWarning(src('Plain'), [{ seams: [] }]), undefined));
});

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

describe('factory_plan retro warning', () => {
  it('puts the warning between the base line and the slice list in the dialog and before Next: in the reply', async () => {
    using repo = tempRepo('factory-retro-warn-', CHECKS_OK);
    const confirms: string[] = [];
    const call = interactive(repo.root, confirms);
    await call('factory_start', { feature: 'demo', source: src(RETRO_TITLE) });
    const reply = await call('factory_plan', { slices: [PROSE] });
    const dialog = confirms.at(-1) ?? assert.fail('no dialog');
    const base = dialog.indexOf('Slice 01 branches from');
    const warn = dialog.indexOf(WARNING);
    assert.ok(base >= 0 && warn > base, dialog);
    assert.ok(dialog.indexOf('Docs', warn) > warn, dialog);
    assert.ok(reply.includes(`${WARNING}\nNext:`), reply);
    assert.match(reply, /Plan approved/);
    assert.ok(reply.indexOf(WARNING) > reply.indexOf('Plan approved'));
  });

  it('adds no warning when a slice names a seam, even with a noTestReason, or when the source is not a retro issue', async () => {
    for (const [title, slices] of [
      [RETRO_TITLE, [PROSE, slice('Code', [], { noTestReason: 'refactor' })]],
      ['Plain', [PROSE]],
    ] as const) {
      resetModuleState();
      using repo = tempRepo('factory-retro-nowarn-', CHECKS_OK);
      const confirms: string[] = [];
      const call = interactive(repo.root, confirms);
      await call('factory_start', { feature: 'demo', source: src(title) });
      const reply = await call('factory_plan', { slices });
      assert.ok(!reply.includes('Warning:'), reply);
      const dialog = confirms.at(-1) ?? '';
      assert.ok(!dialog.includes('Warning:'), dialog);
      const list = (slices as readonly { title: string; noTestReason?: string; seams: string[] }[])
        .map((s, i) => `0${i + 1}. ${s.title}\n   blocked by: none\n   seams: ${s.seams.join('; ') || `none (${s.noTestReason})`}\n   ~500 tokens`)
        .join('\n');
      assert.match(dialog, /^Slice 01 branches from [^\n]*\.\n\n/);
      assert.equal(dialog.slice(dialog.indexOf('\n\n') + 2), list);
    }
  });

  it('leaves the rejection reply unchanged and adds no run-directory file', async () => {
    using repo = tempRepo('factory-retro-reject-', CHECKS_OK);
    const confirms: string[] = [];
    const call = interactive(repo.root, confirms);
    await call('factory_start', { feature: 'demo', source: src(RETRO_TITLE) });
    const ws = { config: loadConfig(repo.root), root: repo.root };
    const before = readdirSync(runDir(ws, 'demo')).sort();
    const reply = await call('factory_plan', { slices: [{ ...PROSE, title: 'REJECT' }] });
    assert.equal(reply, 'The user rejected the plan. Ask what to change, then call factory_plan again.');
    assert.deepEqual(readdirSync(runDir(ws, 'demo')).sort(), before);
  });

  it('a headless run replies Plan approved with the warning and records it in the gate plan (auto) event', async () => {
    using repo = tempRepo('factory-retro-headless-', { ...CHECKS_OK, 'ticket.md': `# ${RETRO_TITLE}\n\nBuild it.\n` });
    const commands = new Map<string, Command>();
    const tools = load({ commands, sent: [], sentOptions: [] });
    const main = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
    await commands.get('factory')?.handler('headless ticket.md', main);
    const reply = text(await (tools.get('factory_plan') ?? assert.fail('no tool')).execute('id', { slices: [PROSE] }, undefined, undefined, main));
    assert.match(reply, /Plan approved/);
    assert.ok(reply.includes(WARNING), reply);
    const ws = { config: loadConfig(repo.root), root: repo.root };
    const event = readRun(ws, 'ticket').events.find(item => item.kind === 'autonomous' && item.detail.startsWith('gate plan (auto)'));
    assert.ok(event?.detail.includes(WARNING));
  });
});
