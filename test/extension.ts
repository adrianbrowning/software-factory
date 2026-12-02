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

type LoadOptions = { activated?: string[]; commands?: Map<string, Command>; handlers?: Map<string, Handler>; initialActive?: string[] | undefined; sent?: string[]; sentOptions?: unknown[]; thinking?: () => string | undefined; checkGit?: () => string | undefined; submit?: typeof submitHeadless | undefined };

/** Registers the extension against a recording `pi` and returns its tools by name; `activated` collects what setActiveTools gets, `initialActive` replaces the default active-tool list (the registered tools without defaultInactive) before any setActiveTools, `handlers` records its event hooks, `commands` its slash commands, `sent` the messages passed to pi.sendUserMessage, `thinking` gives pi.getThinkingLevel, `submit` replaces the headless submission. */
export function load(options: LoadOptions = {}) {
  return loadWithActiveTools(options).tools;
}

/** Like load(), and also returns `activeTools`, the fake's current active tool names (initialActive, else the registered tools without defaultInactive, then each setActiveTools list). */
export function loadWithActiveTools({ activated = [], commands = new Map(), handlers = new Map(), initialActive, sent = [], sentOptions = [], thinking = () => 'off', checkGit, submit }: LoadOptions = {}) {
  const tools = new Map<string, Registered>();
  let active = initialActive;
  const pi = {
    getActiveTools: () => active ?? [...tools.values()].filter(tool => tool.defaultInactive !== true).map(tool => tool.name),
    getThinkingLevel: thinking,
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

/** Whether the object at `path` is, or sits inside, a union (anyOf/oneOf) of the JSON schema, so it is a union branch. A path the walk cannot resolve (a step through additionalProperties, $ref or allOf, where properties/items give no node), mid-path or at the last step, counts as a union branch, so the unknown key is not deleted and the check refuses the input. */
function inUnion(parameters: unknown, path: PropertyKey[]): boolean {
  let node = parameters as SchemaNode | undefined;
  for (const key of path) {
    if (!node || node.anyOf || node.oneOf) return true;
    node = typeof key === 'number' ? node.items : node.properties?.[String(key)];
  }
  return !node || Boolean(node.anyOf || node.oneOf);
}

const issuePath = (path: PropertyKey[]) => (path.length === 0 ? 'root' : path.map(String).join('.'));

/**
 * Checks tool arguments the way omp does before `execute`: validates `args` against `z.fromJSONSchema(parameters)`, deletes
 * each unknown key of a closed object (an `unrecognized_keys` issue outside a union branch of the schema) from a copy and validates once
 * more, and returns the parsed value. A refusal throws an Error that starts with `Validation failed for tool "<name>":` and
 * lists each issue with its path. The caller's `args` object is never changed. A `parameters` schema that
 * `z.fromJSONSchema` cannot convert (for example a `not` keyword other than `{ "not": {} }`) throws instead of passing.
 * omp's other repairs (type coercion, null stripping, JSON-string parsing) are not emulated.
 */
export function checkToolArguments(name: string, parameters: unknown, args: unknown): unknown {
  const schema = z.fromJSONSchema(parameters as z.core.JSONSchema.JSONSchema);
  let result = schema.safeParse(args);
  if (!result.success) {
    const unknownKeys = result.error.issues.filter((issue): issue is Extract<Issue, { code: 'unrecognized_keys' }> => issue.code === 'unrecognized_keys' && !inUnion(parameters, issue.path));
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
