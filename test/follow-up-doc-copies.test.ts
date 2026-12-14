import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { ctx, load } from './extension.ts';
import { loadConfig } from '../src/config.ts';
import { resetModuleState } from '../src/index.ts';
import { readRun, withRun, type Workspace } from '../src/run.ts';
import { approvePlan, nextSlice, planSlices } from '../src/workflow.ts';
import { CHECKS_OK, sh, slice, tempRepo } from './helpers.ts';

beforeEach(() => resetModuleState());

const WARNING =
  'Warning: done slices of the run changed these Markdown files with key words of this slice\'s whatToBuild, and no acceptance criterion names them, ' +
  'so a copy of the rule this slice changes may be left unchanged. Name each copy in an acceptance criterion, or say why it stays unchanged. The warning refuses nothing.';
const BUILD = 'Change the retry budget wording for reviewers.';
const followUp = (extra: Record<string, unknown> = {}) => ({ acceptance: ['The reply says it'], estimateTokens: 500, seams: ['cli'], title: 'Polish', whatToBuild: BUILD, ...extra });
const FILES = { ...CHECKS_OK, 'docs/old.md': 'The retry budget wording for reviewers.\n' };

type Reply = { content: { text: string }[] };

/** Writes and commits `files` (path → content) on the checked-out branch. */
function commitFiles(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    sh(root, 'add', path);
  }
  sh(root, 'commit', '-qm', 'work');
}

/**
 * Starts run 'demo' with one slice per entry of `changes`, each started in turn, its `files` committed and its status
 * set to `status` (default 'done'). `call` runs a tool; `asked` holds each dialog body.
 */
async function docRun(root: string, changes: { files: Record<string, string>; status?: 'active' | 'done'; title: string }[]) {
  const tools = load();
  const asked: string[] = [];
  const caller = { ...ctx('main', 'main'), cwd: root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async (_title: string, body: string) => (asked.push(body), true), notify() {} } };
  const call = async (name: string, params: unknown) => {
    const tool = tools.get(name) ?? assert.fail('no tool');
    return ((await tool.execute('id', params, undefined, undefined, caller)) as Reply).content[0]?.text ?? '';
  };
  await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
  const ws: Workspace = { config: loadConfig(root), root };
  await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, changes.map(change => slice(change.title)))));
  for (const [index, change] of changes.entries()) {
    await withRun(ws, 'demo', run => nextSlice(ws, run));
    commitFiles(root, change.files);
    if (change.status !== 'active') await withRun(ws, 'demo', run => { run.slices[index]!.status = 'done'; });
  }
  asked.length = 0;
  return { asked, call, ws };
}

const line = (path: string, id: string, title: string, words: string) => `- ${path}: slice ${id} "${title}" added lines with the key words ${words}`;

describe('factory_follow_up doc-copy warning', () => {
  it('lists a Markdown file a done slice changed with 3 key words of the whatToBuild in the dialog and the reply, and still adds the slice', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call, ws } = await docRun(repo.root, [{ files: { 'docs/rules.md': 'Each retry budget wording line stays.\n' }, title: 'Feature' }]);
    const reply = await call('factory_follow_up', followUp());
    const block = `${WARNING}\n${line('docs/rules.md', '01', 'Feature', 'budget, retry, wording')}`;
    assert.match(asked[0] ?? '', new RegExp(`^${escape(`${BUILD}\n\nAcceptance:\n- The reply says it\n\n${block}\n\nThe slice branches from `)}`));
    assert.match(reply, new RegExp(`^Slice 02 "Polish" is added on \\S+\\.\\n${escape(block)}\\nNext: `));
    assert.equal(readRun(ws, 'demo').slices.length, 2);
  });

  it('does not list a file whose added lines share only 2 key words with the whatToBuild', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call } = await docRun(repo.root, [{ files: { 'docs/rules.md': 'Each retry budget line stays.\n' }, title: 'Feature' }]);
    const reply = await call('factory_follow_up', followUp());
    for (const text of [asked[0] ?? '', reply]) assert.doesNotMatch(text, /Warning: done slices|docs\/rules\.md/);
  });

  it('does not list a file whose full path an acceptance criterion holds', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call } = await docRun(repo.root, [{ files: { 'docs/rules.md': 'Each retry budget wording line stays.\n' }, title: 'Feature' }]);
    const reply = await call('factory_follow_up', followUp({ acceptance: ['The reply says it', 'docs/rules.md says it too'] }));
    for (const text of [asked[0] ?? '', reply]) assert.doesNotMatch(text, /Warning: done slices/);
  });

  it('does not list a file whose base name alone an acceptance criterion holds', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call } = await docRun(repo.root, [{ files: { 'skills/x/SKILL.md': 'Each retry budget wording line stays.\n' }, title: 'Feature' }]);
    const reply = await call('factory_follow_up', followUp({ acceptance: ['SKILL.md says it'] }));
    for (const text of [asked[0] ?? '', reply]) assert.doesNotMatch(text, /Warning: done slices/);
  });

  it('counts a base name inside a longer name in an acceptance criterion as naming the file', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call } = await docRun(repo.root, [{ files: { 'docs/README.md': 'Each retry budget wording line stays.\n' }, title: 'Feature' }]);
    const reply = await call('factory_follow_up', followUp({ acceptance: ['XREADME.md says it'] }));
    for (const text of [asked[0] ?? '', reply]) assert.doesNotMatch(text, /Warning: done slices/);
  });

  it('does not compare key words of the follow-up\'s title and acceptance', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call } = await docRun(repo.root, [{ files: { 'docs/rules.md': 'Each retry budget wording line stays.\n' }, title: 'Feature' }]);
    const reply = await call('factory_follow_up', followUp({ acceptance: ['The reply says the wording'], title: 'Wording', whatToBuild: 'Change the retry budget for reviewers.' }));
    for (const text of [asked[0] ?? '', reply]) assert.doesNotMatch(text, /Warning: done slices/);
  });

  it('does not count the key words of the +++ file header', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call } = await docRun(repo.root, [{ files: { 'docs/retry-budget-wording.md': 'Something else entirely.\n' }, title: 'Feature' }]);
    const reply = await call('factory_follow_up', followUp());
    for (const text of [asked[0] ?? '', reply]) assert.doesNotMatch(text, /Warning: done slices/);
  });

  it('still lists the file when the user\'s git config colours diffs', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    sh(repo.root, 'config', 'color.diff', 'always');
    const { asked, call } = await docRun(repo.root, [{ files: { 'docs/rules.md': 'Each retry budget wording line stays.\n' }, title: 'Feature' }]);
    const reply = await call('factory_follow_up', followUp());
    const block = `${WARNING}\n${line('docs/rules.md', '01', 'Feature', 'budget, retry, wording')}`;
    assert.ok((asked[0] ?? '').includes(`\n\n${block}\n\nThe slice branches from `), asked[0] ?? '');
    assert.ok(reply.includes(`.\n${block}\nNext: `), reply);
  });

  it('does not list a file whose name does not end in .md', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call } = await docRun(repo.root, [{ files: { 'docs/rules.txt': 'Each retry budget wording line stays.\n', 'docs/rules.MD': 'Each retry budget wording line stays.\n' }, title: 'Feature' }]);
    const reply = await call('factory_follow_up', followUp());
    for (const text of [asked[0] ?? '', reply]) assert.doesNotMatch(text, /Warning: done slices/);
  });

  it('does not count key words that appear only on lines the slice removed', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call } = await docRun(repo.root, [{ files: { 'docs/old.md': 'Something else entirely.\n' }, title: 'Feature' }]);
    const reply = await call('factory_follow_up', followUp());
    for (const text of [asked[0] ?? '', reply]) assert.doesNotMatch(text, /Warning: done slices/);
  });

  it('does not compare a slice whose status is not done', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call, ws } = await docRun(repo.root, [
      { files: { 'docs/a.md': 'Nothing here.\n' }, title: 'Feature' },
      { files: { 'docs/rules.md': 'Each retry budget wording line stays.\n' }, status: 'active', title: 'Second' },
    ]);
    // A running run with an active slice refuses no follow-up plan, so only the status of slice 02 keeps it out.
    assert.equal(readRun(ws, 'demo').slices[1]?.status, 'active');
    const reply = await call('factory_follow_up', followUp());
    for (const text of [asked[0] ?? '', reply]) assert.doesNotMatch(text, /Warning: done slices/);
  });

  it('lists one line per (slice, file) pair, done slices in run order and each slice\'s paths in git diff order', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const { asked, call } = await docRun(repo.root, [
      { files: { 'b.md': 'Reviewers keep the retry budget.\n', 'a.md': 'The retry budget wording.\n' }, title: 'Feature' },
      { files: { 'b.md': 'Reviewers read the budget wording for each retry.\n' }, title: 'Second' },
    ]);
    const reply = await call('factory_follow_up', followUp());
    const block = [
      WARNING,
      line('a.md', '01', 'Feature', 'budget, retry, wording'),
      line('b.md', '01', 'Feature', 'budget, retry, reviewers'),
      line('b.md', '02', 'Second', 'budget, retry, reviewers, wording'),
    ].join('\n');
    assert.ok((asked[0] ?? '').includes(`\n\n${block}\n\nThe slice branches from `), asked[0] ?? '');
    assert.ok(reply.includes(`.\n${block}\nNext: `), reply);
  });

  it('keeps the whole block in the headless followUp gate event when it is longer than 2,000 characters and the free text is clipped', async () => {
    using repo = tempRepo('factory-doc-copies-', FILES);
    const files = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`docs/rule-${String(index).padStart(2, '0')}.md`, 'Each retry budget wording line stays.\n']));
    const { call, ws } = await docRun(repo.root, [{ files, title: 'Feature' }]);
    await withRun(ws, 'demo', run => { run.mode = 'headless'; });
    const reply = await call('factory_follow_up', followUp({ whatToBuild: `${BUILD} ${'Long. '.repeat(1_000)}` }));
    const block = [WARNING, ...Object.keys(files).map(path => line(path, '01', 'Feature', 'budget, retry, wording'))].join('\n');
    assert.ok(block.length > 2_000);
    assert.ok(reply.includes(`\n${block}\nNext: `), reply);
    const detail = readRun(ws, 'demo').events.find(item => item.detail.startsWith('gate followUp (auto)'))?.detail ?? assert.fail('no gate event');
    assert.ok(detail.includes(`…\n\n${block}\n\nThe slice branches from `), detail);
    assert.doesNotMatch(detail, /characters not shown/);
  });
});

/** `text` with its regex special characters escaped. */
function escape(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
