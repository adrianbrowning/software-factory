import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import './git-env-guard.ts';
import { checkToolArguments, ctx, jsonEqual, load } from './extension.ts';
import { loadConfig } from '../src/config.ts';
import { readRun } from '../src/run.ts';
import { tempRepo } from './helpers.ts';

const KEYWORDS = ['anyOf', 'oneOf', 'not', 'pattern'];
// Schema keywords whose value is a map of names to schemas (names are not keywords) or plain data.
const NAME_MAPS = new Set(['properties', '$defs', 'definitions', 'patternProperties', 'dependentSchemas']);
const DATA = new Set(['enum', 'const', 'default', 'examples', 'required']);

export type Located = { tool: string; pointer: string; keyword: string };

const escape = (key: string) => key.replaceAll('~', '~0').replaceAll('/', '~1');

/** Lists each location (tool name, JSON pointer of the schema node, keyword) in each tool's advertised `parameters` that holds anyOf, oneOf, not or pattern. */
export function hostEnforcedKeywords(tools: { name: string; parameters: unknown }[]): Located[] {
  const found: Located[] = [];
  for (const { name, parameters } of tools) {
    const walk = (node: unknown, pointer: string, namesMap: boolean) => {
      if (typeof node !== 'object' || node === null) return;
      for (const [key, child] of Object.entries(node)) {
        if (!namesMap && KEYWORDS.includes(key)) found.push({ tool: name, pointer, keyword: key });
        if (!namesMap && DATA.has(key)) continue;
        walk(child, `${pointer}/${escape(key)}`, !namesMap && NAME_MAPS.has(key));
      }
    };
    walk(parameters, '', false);
  }
  return found;
}

const render = (entry: Located) => `${entry.tool} ${entry.pointer || '(root)'} ${entry.keyword}`;

/** Fails with a message naming tool, pointer and keyword of each location added to or removed from the inventory. */
function compare(actual: Located[], inventory: (Located & { reason: string })[]) {
  const have = new Set(actual.map(render));
  const want = new Set(inventory.map(render));
  const lines = [
    ...[...have].filter(line => !want.has(line)).map(line => `  not in the inventory: ${line}`),
    ...[...want].filter(line => !have.has(line)).map(line => `  in the inventory but not in the schemas: ${line}`),
  ];
  if (lines.length > 0) throw new Error(`Host-enforced schema keywords differ from the audited inventory:\n${lines.join('\n')}`);
}

const SLICE_ID = 'the id must match /^\\d{2,}$/ (sliceIdSchema); a string that fails it names no slice, and the only factory message lost is "No slice <id>. Slices: ..." for an id that could not exist';
const INVENTORY: (Located & { reason: string })[] = [
  { tool: 'factory_start', pointer: '/properties/source', keyword: 'oneOf', reason: 'union tag-selected on kind (const/enum), so omp repairs unknown keys inside the branch; execute parses with sourceInputSchema and no factory message depends on which branch fails, and `related` is advertised permissive so its own message stays reachable' },
  { tool: 'factory_decide', pointer: '/properties/decisions/items', keyword: 'anyOf', reason: 'string-or-object union with no tag; planDecisions parses it with decisionInputSchema (zod default message, no factory message), and the factory checks (slice, supersedes) run on the parsed value' },
  { tool: 'factory_decide', pointer: '/properties/decisions/items/anyOf/1/properties/slice', keyword: 'pattern', reason: SLICE_ID },
  { tool: 'factory_review_submit', pointer: '/properties/findings/items/properties/id', keyword: 'pattern', reason: 'the finding id format /^[a-z0-9-]+$/ comes from findingSchema, which submitDomain parses with zod default messages; its own id messages (domain prefix, duplicate) run only on ids that already match' },
  { tool: 'factory_review_submit', pointer: '/properties/fixItems/items', keyword: 'oneOf', reason: 'fixVerdictSchema is a discriminated union on status (tag-selected); submitDomain parses it with the same schema, and its own messages (unknown or missing id, decision number) run on the parsed verdicts' },
  { tool: 'factory_place', pointer: '/properties/placements/items/properties/to', keyword: 'pattern', reason: SLICE_ID },
  { tool: 'factory_carry', pointer: '/properties/to', keyword: 'anyOf', reason: 'slice id or "end"; planCarry accepts only those two, and for any other string its message is "No slice <to>.", which a refusal by the union replaces without losing a rule' },
  { tool: 'factory_carry', pointer: '/properties/to/anyOf/0', keyword: 'pattern', reason: SLICE_ID },
  { tool: 'factory_reopen', pointer: '/properties/slice', keyword: 'pattern', reason: SLICE_ID },
  { tool: 'factory_amend_slice', pointer: '/properties/slice', keyword: 'pattern', reason: SLICE_ID },
];

const sortKey = (entry: Located) => render(entry);

describe('hostEnforcedKeywords', () => {
  it('lists anyOf, oneOf, not and pattern with tool and pointer, nested in items and union branches, and nothing for other keywords', () => {
    const parameters = {
      type: 'object',
      properties: {
        list: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'string', minLength: 1, enum: ['a'], pattern: '^a$' } },
        pattern: { type: 'string' },
        u: { anyOf: [{ type: 'string' }, { type: 'object', properties: { x: { not: {} } } }] },
        w: { oneOf: [{ type: 'null' }] },
      },
      dependentSchemas: { pattern: { type: 'string' }, anyOf: { type: 'string' } },
      $defs: { not: { type: 'string' } },
    };
    const sorted = (list: Located[]) => list.map(sortKey).sort();
    assert.deepEqual(sorted(hostEnforcedKeywords([{ name: 't', parameters }])), sorted([
      { tool: 't', pointer: '/properties/list/items', keyword: 'pattern' },
      { tool: 't', pointer: '/properties/u', keyword: 'anyOf' },
      { tool: 't', pointer: '/properties/u/anyOf/1/properties/x', keyword: 'not' },
      { tool: 't', pointer: '/properties/w', keyword: 'oneOf' },
    ]));
  });

  it('names tool, pointer and keyword of a location added to or removed from the inventory', () => {
    const actual = hostEnforcedKeywords([...load().values()]);
    assert.throws(() => compare([...actual, { tool: 'factory_x', pointer: '/properties/a', keyword: 'not' }], INVENTORY), /not in the inventory: factory_x \/properties\/a not/);
    assert.throws(() => compare(actual.slice(1), INVENTORY), new RegExp(`in the inventory but not in the schemas: ${render(actual[0]!).replaceAll('/', '\\/')}`));
  });

  it('matches the audited inventory for every registered tool', () => { // allow-no-assertion: compare asserts by throwing on a mismatch
    compare(hostEnforcedKeywords([...load().values()]), INVENTORY);
  });
});

describe('checkToolArguments on a tag-selected union', () => {
  const parameters = z.toJSONSchema(z.strictObject({ source: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('file'), ref: z.string() }), z.strictObject({ kind: z.literal('text'), body: z.string() })]) }), { io: 'input' });

  it('compares tag values structurally: object key order is irrelevant, array order is not', () => {
    assert.equal(jsonEqual({ a: 1, b: { c: [1, 2] } }, { b: { c: [1, 2] }, a: 1 }), true);
    assert.equal(jsonEqual({ a: 1, b: 2 }, { a: 1 }), false);
    assert.equal(jsonEqual([1, 2], [2, 1]), false);
    assert.equal(jsonEqual({ a: 1 }, { b: 1 }), false);
  });

  it('deletes an unknown key in the branch whose kind matches, and leaves the caller object alone', () => {
    const args = { source: { kind: 'file', ref: 'a', extra: 1 } };
    assert.deepEqual(checkToolArguments('factory_x', parameters, args), { source: { kind: 'file', ref: 'a' } });
    assert.deepEqual(args, { source: { kind: 'file', ref: 'a', extra: 1 } });
  });

  it('factory_start accepts a file source with an unknown key (dropped) and starts a run', async () => {
    using repo = tempRepo('factory-union-', { '.omp/factory.json': JSON.stringify({ baseRef: 'main', checks: ['true'] }), 'ticket.md': '# Add the widget\n\nBuild it.\n' });
    const main = { ...ctx('main', 'main'), cwd: repo.root, hasUI: true, sessionManager: { getSessionId: () => 'session' }, ui: { confirm: async () => true, notify() {} } };
    await load().get('factory_start')!.execute('id', { feature: 'demo', source: { kind: 'file', ref: 'ticket.md', extra: 1 } }, undefined, undefined, main);
    assert.equal(readRun({ config: loadConfig(repo.root), root: repo.root }, 'demo').feature, 'demo');
  });
});
