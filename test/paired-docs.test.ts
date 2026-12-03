import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, it } from 'node:test';
import { ctx, load } from './extension.ts';
import { loadConfig } from '../src/config.ts';
import { resetModuleState } from '../src/index.ts';
import { withRun, type Workspace } from '../src/run.ts';
import { approvePlan, nextSlice, planSlices } from '../src/workflow.ts';
import { commit, dataSection, finding, slice, tempRepo } from './helpers.ts';

beforeEach(() => resetModuleState());

type Reply = { content: { text: string }[]; details?: { dataFile?: string; domains?: string[]; reviewId?: string } };

const SKILL = 'skills/software-factory/SKILL.md';
const PLUGIN = JSON.stringify({ name: 'software-factory' });
const FACTORY = { '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: ['test -f ok'] }) };

/** The section the factory writes when the slice changes `changed` and leaves `unchanged` alone. */
const section = (changed: string, unchanged: string) =>
  `This slice's diff changes \`${changed}\` but not \`${unchanged}\`. Repository rule: a change to a factory_* tool reply or to documented behavior also updates \`${SKILL}\`, and \`README.md\` when the README describes that command or behavior, in the same slice. Scope reviewer: read the hunks of \`${changed}\` and check whether \`${unchanged}\` needed a change too.\n`;

/** A run with one slice whose commits are `commits` (path to content); `packageJson` is the repository's package.json, if any. */
async function setup(packageJson: string | undefined, commits: Record<string, string>) {
  const repo = tempRepo('factory-paired-', { ...FACTORY, ...(packageJson === undefined ? {} : { 'package.json': packageJson }) });
  const tools = load();
  const caller = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
  const call = async (name: string, params: unknown) => (await tools.get(name)!.execute('id', params, undefined, undefined, caller)) as Reply;
  await call('factory_start', { feature: 'demo', source: { body: 'Do it', kind: 'text', ref: 'pasted', title: 'Demo' } });
  const ws: Workspace = { config: loadConfig(repo.root), root: repo.root };
  await withRun(ws, 'demo', run => approvePlan(ws, run, planSlices(ws, run, [slice('Feature')])));
  await withRun(ws, 'demo', run => nextSlice(ws, run));
  commit(ws, 'ok');
  for (const [file, content] of Object.entries(commits)) {
    if (file.includes('/')) mkdirSync(join(ws.root, file.slice(0, file.lastIndexOf('/'))), { recursive: true });
    commit(ws, file, content);
  }
  await call('factory_checks', {});
  return { call, repo, ws };
}

const dataOf = async (call: Awaited<ReturnType<typeof setup>>['call']) => (await call('factory_review_start', { skip: [] })).details?.dataFile ?? assert.fail('no data file');

describe('paired docs section', () => {
  it('names README.md as changed and SKILL.md as unchanged', async () => {
    const { call, repo } = await setup(PLUGIN, { 'README.md': 'a\n' });
    using _ = repo;
    assert.equal(dataSection(await dataOf(call), 'PAIRED DOCS'), section('README.md', SKILL));
  });

  it('names SKILL.md as changed and README.md as unchanged', async () => {
    const { call, repo } = await setup(PLUGIN, { [SKILL]: 'a\n' });
    using _ = repo;
    assert.equal(dataSection(await dataOf(call), 'PAIRED DOCS'), section(SKILL, 'README.md'));
  });

  it('writes no section when both files change', async () => {
    const { call, repo } = await setup(PLUGIN, { 'README.md': 'a\n', [SKILL]: 'a\n' });
    using _ = repo;
    assert.doesNotMatch(readFileSync(await dataOf(call), 'utf8'), /## PAIRED DOCS/);
  });

  it('writes no section when neither file changes', async () => {
    const { call, repo } = await setup(PLUGIN, { 'other.md': 'a\n' });
    using _ = repo;
    assert.doesNotMatch(readFileSync(await dataOf(call), 'utf8'), /## PAIRED DOCS/);
  });

  it('writes no section in a repository with another package name', async () => {
    const { call, repo } = await setup(JSON.stringify({ name: 'other' }), { 'README.md': 'a\n' });
    using _ = repo;
    assert.doesNotMatch(readFileSync(await dataOf(call), 'utf8'), /## PAIRED DOCS/);
  });

  it('writes no section in a repository with no package.json', async () => {
    const { call, repo } = await setup(undefined, { 'README.md': 'a\n' });
    using _ = repo;
    assert.doesNotMatch(readFileSync(await dataOf(call), 'utf8'), /## PAIRED DOCS/);
  });

  it('sits after KNOWN OBSERVATIONS and directly before FIX ITEMS', async () => {
    const { call, repo } = await setup(PLUGIN, { 'README.md': 'a\n' });
    using _ = repo;
    const headings = readFileSync(await dataOf(call), 'utf8').split('\n').filter(line => line.startsWith('## '));
    const at = headings.indexOf('## PAIRED DOCS');
    assert.ok(headings.indexOf('## KNOWN OBSERVATIONS') < at);
    assert.equal(headings[at + 1], '## FIX ITEMS');
  });

  it('stays in the targeted review after a red review, when the fix round changes neither file', async () => {
    const { call, repo, ws } = await setup(PLUGIN, { 'README.md': 'a\n' });
    using _ = repo;
    const first = await call('factory_review_start', { skip: [] });
    const reviewId = first.details?.reviewId ?? assert.fail('no review');
    const blocking = finding('security', 'high', 'leak');
    const callAs = async (name: string, params: unknown, agent: 'factory-reviewer' | 'factory-review-validator') => {
      const tools = load();
      const caller = { ...ctx('sub', agent), cwd: ws.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
      return (await tools.get(name)!.execute('id', params, undefined, undefined, caller)) as Reply;
    };
    for (const domain of first.details?.domains ?? []) {
      await callAs('factory_review_submit', { domain, findings: domain === 'security' ? [blocking] : [], reviewId, ...(domain === 'scope' ? { fixItems: [] } : {}) }, 'factory-reviewer');
    }
    await callAs('factory_review_validate', { dropped: [], keep: [blocking.id], reviewId }, 'factory-review-validator');
    await call('factory_review_record', {});
    commit(ws, 'second.txt', 'a\nb\n');
    await call('factory_checks', {});
    const targeted = readFileSync(await dataOf(call), 'utf8');
    assert.match(targeted, /## TARGETED REVIEW\n/);
    const headings = targeted.split('\n').filter(line => line.startsWith('## '));
    const at = headings.indexOf('## PAIRED DOCS');
    assert.ok(at >= 0);
    assert.ok(headings.indexOf('## TARGETED REVIEW') >= 0 && headings.indexOf('## TARGETED REVIEW') < at);
    assert.equal(headings[at + 1], '## FIX ITEMS');
  });
});
