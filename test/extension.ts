import type { ExtensionAPI } from '@oh-my-pi/pi-coding-agent';
import type { submitHeadless } from '../src/headless-submit.ts';
import softwareFactory from '../src/index.ts';
import { z } from 'zod';

type Registered = {
  execute: (...args: unknown[]) => Promise<unknown>;
  defaultInactive?: boolean;
  description?: string;
  name: string;
  parameters: { properties?: Record<string, unknown>; required?: string[] };
};

export type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;

export type Command = { handler: (args: string, ctx: unknown) => Promise<void> };

type LoadOptions = { activated?: string[]; commands?: Map<string, Command>; handlers?: Map<string, Handler>; initialActive?: string[] | undefined; sent?: string[]; sentOptions?: unknown[]; thinking?: () => string | undefined; pins?: string[]; checkGit?: () => string | undefined; submit?: typeof submitHeadless | undefined };

/** Registers the extension against a recording `pi` and returns its tools by name; `activated` collects what setActiveTools gets, `initialActive` replaces the default active-tool list (the registered tools without defaultInactive) before any setActiveTools, `handlers` records its event hooks, `commands` its slash commands, `sent` the messages passed to pi.sendUserMessage, `thinking` gives pi.getThinkingLevel, `pins` collects each level passed to pi.setThinkingLevel, `submit` replaces the headless submission. */
export function load(options: LoadOptions = {}) {
  return loadWithActiveTools(options).tools;
}

/** Like load(), and also returns `activeTools`, the fake's current active tool names (initialActive, else the registered tools without defaultInactive, then each setActiveTools list). */
export function loadWithActiveTools({ activated = [], commands = new Map(), handlers = new Map(), initialActive, sent = [], sentOptions = [], thinking = () => 'off', pins = [], checkGit, submit }: LoadOptions = {}) {
  const tools = new Map<string, Registered>();
  let active = initialActive;
  const pi = {
    getActiveTools: () => active ?? [...tools.values()].filter(tool => tool.defaultInactive !== true).map(tool => tool.name),
    getThinkingLevel: thinking,
    setThinkingLevel(level: string) {
      pins.push(level);
    },
    sendUserMessage(message: string, options?: unknown) {
      sentOptions.push(options);
      sent.push(message);
    },
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    registerCommand(name: string, command: Command) {
      commands.set(name, command);
    },
    registerTool(tool: Registered) {
      const execute = tool.execute;
      tools.set(tool.name, { ...tool, execute: async (id, args, ...rest) => execute(id, checkToolArguments(tool.name, tool.parameters, args), ...rest) });
    },
    setActiveTools: async (names: string[]) => {
      active = names;
      activated.push(...names);
    },
    setLabel() {},
  };
  softwareFactory(pi as unknown as ExtensionAPI, checkGit, submit);
  return { tools, activeTools: pi.getActiveTools };
}

export type TestContext = { agent: { depth: number; id: string; kind: 'main' | 'sub'; name: string }; cwd: string; hasUI: boolean };

export const ctx = (kind: 'main' | 'sub', name: string): TestContext => ({ agent: { depth: 1, id: `${name}-1`, kind, name }, cwd: process.cwd(), hasUI: false });

type Issue = z.core.$ZodIssue;

type SchemaNode = { anyOf?: unknown; oneOf?: unknown; properties?: Record<string, SchemaNode>; items?: SchemaNode };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** Structural JSON equality as omp's areJsonValuesEqual: arrays in order, objects by members regardless of key order. */
export function jsonEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, index) => jsonEqual(item, b[index]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && jsonEqual(a[key], b[key]));
  }
  return a === b;
}

/** omp's isTagSelectedBranch: the branch holds at least one const/enum property, the value holds each such property, and each equals the const or is in the enum. */
function isTagSelected(branch: unknown, value: unknown): boolean {
  if (!isRecord(branch) || !isRecord(value) || !isRecord(branch.properties)) return false;
  let matched = false;
  for (const [key, prop] of Object.entries(branch.properties)) {
    if (!isRecord(prop)) continue;
    const hasConst = Object.hasOwn(prop, 'const');
    const values = Array.isArray(prop.enum) ? prop.enum : undefined;
    if (!hasConst && !values) continue;
    if (!Object.hasOwn(value, key)) return false;
    const same = (expected: unknown) => jsonEqual(expected, value[key]);
    if (hasConst ? !same(prop.const) : !values?.some(same)) return false;
    matched = true;
  }
  return matched;
}

const branchesOf = (node: SchemaNode) => (Array.isArray(node.anyOf ?? node.oneOf) ? ((node.anyOf ?? node.oneOf) as unknown[]) : []);

/** The index of the one branch of the union `node` that omp's tag rule selects for `value`, or undefined when none or several are selected. */
function selectedBranch(node: SchemaNode, value: unknown): number | undefined {
  const indexes = branchesOf(node).flatMap((branch, index) => (isTagSelected(branch, value) ? [index] : []));
  return indexes.length === 1 ? indexes[0] : undefined;
}

/** Walks `path` through properties/items from the root schema, going into the uniquely tag-selected branch at each union node (the last node too, unless `stopAtUnion`). Undefined when a node cannot be resolved or a union has no unique tag-selected branch (an untagged or ambiguous union branch, or a step through additionalProperties, $ref or allOf). */
function locate(parameters: unknown, args: unknown, path: PropertyKey[], stopAtUnion = false): { node: SchemaNode; value: unknown } | undefined {
  let node = parameters as SchemaNode | undefined;
  let value = args;
  for (let step = 0; step <= path.length; step++) {
    if (!node) return undefined;
    if (node.anyOf || node.oneOf) {
      if (stopAtUnion && step === path.length) return { node, value };
      const index = selectedBranch(node, value);
      if (index === undefined) return undefined;
      node = branchesOf(node)[index] as SchemaNode;
    }
    const key = path[step];
    if (key === undefined) return { node, value };
    node = typeof key === 'number' ? node.items : node.properties?.[String(key)];
    value = isRecord(value) ? value[String(key)] : undefined;
  }
  return undefined;
}

type UnknownKeys = { keys: string[]; path: PropertyKey[] };

/** The unknown keys omp would delete: those of `unrecognized_keys` issues whose object sits outside any union or inside a uniquely tag-selected branch, found also in the per-branch errors of an `invalid_union` issue (the selected branch's errors only). */
function repairable(parameters: unknown, args: unknown, issues: Issue[], base: PropertyKey[] = []): UnknownKeys[] {
  return issues.flatMap(issue => {
    const path = [...base, ...issue.path];
    if (issue.code === 'unrecognized_keys') return locate(parameters, args, path) ? [{ keys: issue.keys, path }] : [];
    if (issue.code !== 'invalid_union') return [];
    const union = locate(parameters, args, path, true);
    const index = union && selectedBranch(union.node, union.value);
    return index === undefined ? [] : repairable(parameters, args, issue.errors[index] ?? [], path);
  });
}

const issuePath = (path: PropertyKey[]) => (path.length === 0 ? 'root' : path.map(String).join('.'));

/**
 * Checks tool arguments the way omp does before `execute`: validates `args` against `z.fromJSONSchema(parameters)`, deletes
 * each unknown key of a closed object (an `unrecognized_keys` issue) from a copy and validates once more, and returns the
 * parsed value. An unknown key in a union branch (anyOf/oneOf) is repaired only when omp's tag rule selects that branch
 * uniquely (the branch has const/enum properties and the value matches all of them and no other branch); one in an untagged
 * or ambiguous union branch, or under a schema node the walk cannot resolve, is not repaired and the input is refused.
 * A refusal throws an Error that starts with `Validation failed for tool "<name>":` and
 * lists each issue with its path. The caller's `args` object is never changed. A `parameters` schema that
 * `z.fromJSONSchema` cannot convert (for example a `not` keyword other than `{ "not": {} }`) throws instead of passing.
 * omp's other repairs (type coercion, null stripping, JSON-string parsing) are not emulated.
 */
export function checkToolArguments(name: string, parameters: unknown, args: unknown): unknown {
  const schema = z.fromJSONSchema(parameters as z.core.JSONSchema.JSONSchema);
  let result = schema.safeParse(args);
  if (!result.success) {
    const unknownKeys = repairable(parameters, args, result.error.issues);
    if (unknownKeys.length > 0) {
      const copy = structuredClone(args);
      for (const issue of unknownKeys) {
        let target: unknown = copy;
        for (const key of issue.path) target = (target as Record<PropertyKey, unknown> | undefined)?.[key];
        if (target && typeof target === 'object') for (const key of issue.keys) delete (target as Record<string, unknown>)[key];
      }
      result = schema.safeParse(copy);
    }
  }
  if (result.success) return result.data;
  const lines = result.error.issues.map(issue => `  - ${issuePath(issue.path)}: ${issue.message}`);
  throw new Error(`Validation failed for tool "${name}":\n${lines.join('\n')}`);
}
