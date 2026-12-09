import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import { z } from 'zod';
import './git-env-guard.ts';
import { load } from './extension.ts';
import { resetModuleState } from '../src/index.ts';
import { escalateInputSchema, validationSchema } from '../src/review-record.ts';
import { toolRegistrar } from '../src/tool-scope.ts';

beforeEach(() => resetModuleState());

const firstLine = (name: string) =>
  `${name} advertises a zod union with a custom error as anyOf or oneOf, and omp refuses arguments that fail the advertised schema with its own message before that error can run. Advertise a permissive schema and let the zod parse in execute refuse the bad input (CODING_STANDARDS.md, Permissive tool parameter schemas):`;

/** A recording fake `pi`: `registered` holds each tool that `registerTool` got. */
function fakePi() {
  const registered: { name: string; parameters: Record<string, unknown> }[] = [];
  const pi = { registerTool: (tool: { name: string; parameters: Record<string, unknown> }) => void registered.push(tool) } as unknown as ExtensionAPI;
  return { pi, registered };
}

const definition = <S extends z.ZodType>(name: string, schema: S) => ({
  caller: 'main' as const,
  description: 'd',
  label: 'l',
  name,
  run: async () => ({ content: [], details: null }),
  schema,
});

const branches = () => [z.strictObject({ a: z.string() }), z.strictObject({ b: z.string() })] as const;
const flaggedUnion = () => z.union(branches(), { error: () => 'x' });

describe('toolRegistrar refuses a zod union with a custom error rendered as anyOf or oneOf', () => {
  it('refuses validationSchema through tool, naming the escalate union, and registers nothing', () => {
    const { pi, registered } = fakePi();
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', validationSchema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/escalate/items anyOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('refuses a discriminated union with a custom error through startTool as oneOf', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ p: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('a') }), z.strictObject({ kind: z.literal('b') })], { error: () => 'x' }) });
    assert.throws(
      () => toolRegistrar(pi).startTool(definition('factory_y', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_y')}\n  /properties/p oneOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('refuses a union whose custom error is a string', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ p: z.union(branches(), { error: 'msg' }) });
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/p anyOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('lists each of two flagged unions on its own line, one in a property and one in array items', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ list: z.array(flaggedUnion()), p: flaggedUnion() });
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/list/items anyOf\n  /properties/p anyOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('lists a flagged union nested in a branch of another flagged union after it, in depth-first order', () => {
    const { pi } = fakePi();
    const inner = z.union([z.strictObject({ c: z.string() }), z.strictObject({ d: z.string() })], { error: () => 'y' });
    const schema = z.strictObject({ p: z.union([z.strictObject({ inner }), z.strictObject({ b: z.string() })], { error: () => 'x' }) });
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/p anyOf\n  /properties/p/anyOf/0/properties/inner anyOf`,
    );
  });

  it('refuses a flagged union under optional, and under nullable names the union node itself', () => {
    const { pi } = fakePi();
    const schema = z.strictObject({ n: flaggedUnion().nullable(), o: flaggedUnion().optional() });
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/n/anyOf/0 anyOf\n  /properties/o anyOf`,
    );
  });

  it('escapes ~ and / in a property name of the pointer', () => {
    const { pi } = fakePi();
    const schema = z.strictObject({ 'a/b~c': flaggedUnion() });
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/a~1b~0c anyOf`,
    );
  });

  it('names the root as (root) when the schema is itself a flagged union', () => {
    const { pi, registered } = fakePi();
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', flaggedUnion())),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  (root) anyOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('refuses a flagged union under default', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ d: flaggedUnion().default({ a: 'x' }) });
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/d anyOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('refuses a flagged union whose default value holds the marker keys, naming only the union node', () => {
    const { pi, registered } = fakePi();
    const looksFlagged = z.strictObject({ $flaggedUnion: z.boolean(), anyOf: z.array(z.string()) });
    const union = z.union([looksFlagged, z.strictObject({ b: z.string() })], { error: () => 'x' });
    const schema = z.strictObject({ p: union.default({ $flaggedUnion: true, anyOf: [] }) });
    assert.deepEqual((z.toJSONSchema(schema).properties as Record<string, Record<string, unknown>>).p!.default, { $flaggedUnion: true, anyOf: [] });
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/p anyOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('refuses a z.xor with a custom error as oneOf', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ p: z.xor(branches(), { error: () => 'x' }) });
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/p oneOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('refuses a custom-error union with a z.never branch, which renders anyOf', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ p: z.union([z.strictObject({ a: z.string() }), z.never()], { error: () => 'x' }) });
    const rendered = Object.keys(z.toJSONSchema(schema).properties?.p ?? {});
    const keyword = rendered.includes('anyOf') ? 'anyOf' : 'oneOf';
    assert.ok(rendered.includes(keyword));
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/p ${keyword}`,
    );
    assert.deepEqual(registered, []);
  });

  it('refuses a flagged union that zod distributes into the anyOf of an intersection', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ p: z.intersection(flaggedUnion(), z.strictObject({ c: z.string() })) });
    const rendered = Object.keys(z.toJSONSchema(schema).properties?.p ?? {});
    assert.ok(rendered.includes('anyOf') && !rendered.includes('allOf'));
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/p anyOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('refuses a flagged union in the object member of a distributed intersection at each folded branch', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ p: z.intersection(z.strictObject({ q: flaggedUnion() }), flaggedUnion()) });
    const rendered = z.toJSONSchema(schema).properties?.p;
    assert.deepEqual(rendered && typeof rendered === 'object' && Object.keys(rendered), ['anyOf']);
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error =>
        error instanceof Error &&
        error.message === `${firstLine('factory_x')}\n  /properties/p anyOf\n  /properties/p/anyOf/0/properties/q anyOf\n  /properties/p/anyOf/1/properties/q anyOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('refuses a flagged union in one of two intersected objects that both hold the same union property', () => {
    const { pi, registered } = fakePi();
    const plainUnion = z.union(branches());
    const schema = z.intersection(z.strictObject({ p: flaggedUnion() }), z.strictObject({ p: plainUnion }));
    const rendered = Object.keys(z.toJSONSchema(schema).properties?.p ?? {});
    assert.ok(rendered.includes('anyOf') && !rendered.includes('allOf'));
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/p anyOf`,
    );
    assert.deepEqual(registered, []);
  });
});

describe('toolRegistrar registers a definition that holds no flagged union', () => {
  it('registers a union of object branches with no custom error', () => {
    const { pi, registered } = fakePi();
    toolRegistrar(pi).tool(definition('factory_x', z.strictObject({ p: z.union(branches()) })));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
  });

  it('registers a union with a custom error that renders a type array, with no anyOf or oneOf', () => {
    const { pi, registered } = fakePi();
    toolRegistrar(pi).tool(definition('factory_x', z.strictObject({ p: z.union([z.string(), z.number()], { error: () => 'x' }) })));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
    assert.deepEqual((registered[0]!.parameters.properties as Record<string, unknown>).p, { type: ['string', 'number'] });
  });

  it('registers a flagged-looking union nested in a union that zod compacts to a type array, as the plain JSON schema renders it', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ p: z.union([z.union([z.string(), z.number()], { error: 'x' }), z.boolean()], { error: 'y' }) });
    assert.deepEqual((z.toJSONSchema(schema).properties as Record<string, unknown>).p, { type: ['string', 'number', 'boolean'] });
    toolRegistrar(pi).tool(definition('factory_x', schema));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
  });

  it('registers a property z.never with a custom error outside any union, which renders not', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ p: z.never({ error: 'x' }).optional() });
    assert.ok('not' in (z.toJSONSchema(schema).properties as Record<string, Record<string, unknown>>).p!);
    toolRegistrar(pi).tool(definition('factory_x', schema));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
  });

  it('registers a nullable object with a custom error, which is not a union although it renders anyOf', () => {
    const { pi, registered } = fakePi();
    const nullable = z.nullable(z.strictObject({ a: z.string() }));
    // zod's nullable takes no params, so the custom error goes on its definition, where a union keeps its own.
    nullable._zod.def.error = () => 'x';
    const schema = z.strictObject({ p: nullable });
    assert.ok('anyOf' in (z.toJSONSchema(schema).properties as Record<string, Record<string, unknown>>).p!);
    toolRegistrar(pi).tool(definition('factory_x', schema));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
  });

  it('registers a custom error on a refine, which is not a union', () => {
    const { pi, registered } = fakePi();
    toolRegistrar(pi).tool(definition('factory_x', z.strictObject({ p: z.string().refine(() => true, { error: 'x' }) })));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
  });

  it('registers a pattern keyword, which is not a union', () => {
    const { pi, registered } = fakePi();
    toolRegistrar(pi).tool(definition('factory_x', z.strictObject({ p: z.string().regex(/^a/) })));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
    const p = (registered[0]!.parameters.properties as Record<string, Record<string, unknown>>).p!;
    assert.equal(p.pattern, '^a');
  });

  it('registers a union-free default whose value holds the marker and anyOf keys', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({
      p: z.object({ $flaggedUnion: z.boolean(), anyOf: z.array(z.string()) }).default({ $flaggedUnion: true, anyOf: [] }),
    });
    const rendered = (z.toJSONSchema(schema).properties as Record<string, Record<string, unknown>>).p!;
    assert.deepEqual(rendered.default, { $flaggedUnion: true, anyOf: [] });
    toolRegistrar(pi).tool(definition('factory_x', schema));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
  });

  it('registers a union-free property whose examples value holds the marker and anyOf keys', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({
      p: z.object({ $flaggedUnion: z.boolean(), anyOf: z.array(z.string()) }).meta({ examples: [{ $flaggedUnion: true, anyOf: [] }] }),
    });
    const rendered = (z.toJSONSchema(schema).properties as Record<string, Record<string, unknown>>).p!;
    assert.deepEqual(rendered.examples, [{ $flaggedUnion: true, anyOf: [] }]);
    toolRegistrar(pi).tool(definition('factory_x', schema));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
  });

  it('registers a union-free property whose const or enum value holds the marker and anyOf keys', () => {
    const marker = { $flaggedUnion: true, anyOf: [] };
    const looksFlagged = () => z.object({ $flaggedUnion: z.boolean(), anyOf: z.array(z.string()) });
    const schema = z.strictObject({ c: looksFlagged().meta({ const: marker }), e: looksFlagged().meta({ enum: [marker] }) });
    const rendered = z.toJSONSchema(schema).properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(rendered.c!.const, marker);
    assert.deepEqual(rendered.e!.enum, [marker]);
    const { pi, registered } = fakePi();
    toolRegistrar(pi).tool(definition('factory_x', schema));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
  });

  it('refuses a flagged union in a property named like a data keyword', () => {
    const { pi, registered } = fakePi();
    const schema = z.strictObject({ default: flaggedUnion(), enum: flaggedUnion() });
    assert.throws(
      () => toolRegistrar(pi).tool(definition('factory_x', schema)),
      error => error instanceof Error && error.message === `${firstLine('factory_x')}\n  /properties/default anyOf\n  /properties/enum anyOf`,
    );
    assert.deepEqual(registered, []);
  });

  it('registers permissive objects with no union', () => {
    const { pi, registered } = fakePi();
    toolRegistrar(pi).startTool(definition('factory_x', z.strictObject({ escalate: z.array(escalateInputSchema) })));
    assert.deepEqual(registered.map(tool => tool.name), ['factory_x']);
  });
});

describe('load', () => {
  it('registers the tools whose advertised schemas hold a union, so the gate refused none of them', () => {
    const names = [...load().keys()];
    assert.deepEqual(['factory_carry', 'factory_decide', 'factory_review_submit', 'factory_start'].filter(name => !names.includes(name)), []);
  });
});
