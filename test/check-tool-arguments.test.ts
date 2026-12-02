import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import './git-env-guard.ts';
import { checkToolArguments, load } from './extension.ts';

const entry = z.union([z.strictObject({ decision: z.string() }), z.strictObject({ criterion: z.string() })]);
const parameters = z.toJSONSchema(z.strictObject({ name: z.string(), escalate: z.array(entry), items: z.array(z.strictObject({ id: z.string() })) }), { io: 'input' });
const valid = { name: 'a', escalate: [{ decision: 'x' }], items: [{ id: '1' }] };

describe('checkToolArguments', () => {
  it('refuses an escalate entry with neither field or with both fields, naming the escalate path', () => {
    for (const bad of [{}, { decision: 'x', criterion: 'y' }]) {
      assert.throws(() => checkToolArguments('factory_x', parameters, { ...valid, escalate: [bad] }), (error: Error) => /^Validation failed for tool "factory_x":\n/.test(error.message) && error.message.includes('escalate.0'));
    }
  });

  it('returns the parsed value for valid input and names a missing required field', () => {
    assert.deepEqual(checkToolArguments('factory_x', parameters, valid), valid);
    assert.throws(() => checkToolArguments('factory_x', parameters, { escalate: [], items: [] }), (error: Error) => error.message.startsWith('Validation failed for tool "factory_x":') && error.message.includes('name'));
  });

  it('deletes unknown keys at the root and inside an array item, and leaves the caller object alone', () => {
    const args = { ...valid, extra: 1, items: [{ id: '1', more: 2 }] };
    assert.deepEqual(checkToolArguments('factory_x', parameters, args), valid);
    assert.deepEqual(args, { ...valid, extra: 1, items: [{ id: '1', more: 2 }] });
  });

  it('does not delete an unknown key inside a union branch', () => {
    assert.throws(() => checkToolArguments('factory_x', parameters, { ...valid, escalate: [{ decision: 'x', criterion: 'y' }] }), (error: Error) => error.message.startsWith('Validation failed for tool "factory_x":'));
    assert.throws(() => checkToolArguments('factory_x', parameters, { ...valid, escalate: [{ decision: 'x', extra: 1 }] }), (error: Error) => error.message.startsWith('Validation failed for tool "factory_x":'));
  });

  it('throws for a parameters schema with a not keyword other than { not: {} }', () => {
    assert.throws(() => checkToolArguments('factory_x', { type: 'object', properties: { a: { not: { type: 'string' } } } }, {}), /not is not supported/);
    assert.deepEqual(checkToolArguments('factory_x', { type: 'object', properties: { a: { not: {} } } }, {}), {});
  });

  it('does not delete an unknown key in a strict object reached through additionalProperties, one or two levels deep', () => {
    const strict = z.strictObject({ id: z.string() });
    const one = z.toJSONSchema(z.strictObject({ rec: z.record(z.string(), strict) }), { io: 'input' });
    const two = z.toJSONSchema(z.strictObject({ rec: z.record(z.string(), z.record(z.string(), strict)) }), { io: 'input' });
    assert.throws(() => checkToolArguments('factory_x', one, { rec: { a: { id: '1', extra: 1 } } }), (error: Error) => error.message.startsWith('Validation failed for tool "factory_x":'));
    assert.throws(() => checkToolArguments('factory_x', two, { rec: { a: { b: { id: '1', extra: 1 } } } }), (error: Error) => error.message.startsWith('Validation failed for tool "factory_x":'));
  });

  it('rejects a registered tool call with refused arguments instead of throwing', async () => {
    const execute = load().get('factory_leave')?.execute;
    assert.ok(execute);
    let returned: unknown;
    assert.doesNotThrow(() => { returned = execute('id', { observations: [] }, undefined, undefined, undefined); });
    assert.ok(returned instanceof Promise);
    await assert.rejects(returned, (error: Error) => error.message.startsWith('Validation failed for tool "factory_leave":'));
  });
});
