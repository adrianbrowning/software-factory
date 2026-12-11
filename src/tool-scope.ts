import type { ExtensionAPI, ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { resolve } from 'node:path';
import { z } from 'zod';
import { boundRun } from './active-run.ts';
import type { IMPLEMENTER, REVIEWER, VALIDATOR } from './agents.ts';
import { loadConfig } from './config.ts';
import { git } from './exec.ts';
import type { Workspace } from './run.ts';
import { repoRoot } from './workflow.ts';

const POINTER_FILE = 'software-factory-active-run.json';

export const NO_ACTIVE_RUN = 'No active factory run. Start one with /factory <issue>, or /factory resume <feature>.';

type Caller = 'main' | typeof IMPLEMENTER | typeof REVIEWER | typeof VALIDATOR;

function callerOf(ctx: Pick<ExtensionContext, 'agent'>) {
  return ctx.agent.kind === 'main' ? 'main' : ctx.agent.name;
}

/** The repository root and its checkout's pointer file, which lives in its own git dir so each worktree binds its own run. */
export type RootEntry = { pointer: string; root: string };
const roots = new Map<string, RootEntry>();

export async function cachedRoot(cwd: string) {
  let entry = roots.get(cwd);
  if (entry === undefined) {
    const root = await repoRoot(cwd);
    entry = { pointer: resolve(root, (await git(root, 'rev-parse', '--git-dir')).trim(), POINTER_FILE), root };
    roots.set(cwd, entry);
  }
  return entry;
}

/** Test-only: clears the cached roots and pointer paths. */
export function resetRoots() {
  roots.clear();
}

/** The run the checkout at `root` is bound to, with the workspace it started or resumed with, so it never reloads factory.json. */
export const boundAt = ({ pointer, root }: RootEntry) => boundRun(pointer, root);

export type Reply = { content: { text: string; type: 'text' }[]; details: unknown };

type ToolDefinition<S extends z.ZodType, Scope> = {
  caller: Caller;
  description: string;
  essential?: boolean;
  label: string;
  name: string;
  run: (input: z.infer<S>, scope: Scope, ctx: ExtensionContext, signal: AbortSignal | undefined) => Promise<Reply>;
  schema: S;
};

const FLAGGED_UNION = '$flaggedUnion';
/** JSON Schema keywords whose value is data, not a schema: the walk never reads a node under them. */
const DATA_KEYWORDS = new Set(['const', 'default', 'enum', 'examples']);
/** JSON Schema keywords whose value maps names to schemas, so its own keys are names, not keywords. */
const NAME_MAPS = new Set(['$defs', 'definitions', 'dependentSchemas', 'patternProperties', 'properties']);

/**
 * The JSON Schema of `schema` as a tool advertises it (the plain `z.toJSONSchema`), and one line per zod union with a custom `error` that this JSON Schema renders as anyOf or oneOf, in depth-first order.
 * Each line is two spaces, the JSON pointer of the union's node ('(root)' for the root), one space and the keyword.
 */
function advertise(schema: z.ZodType) {
  const parameters = z.toJSONSchema(schema) as Record<string, unknown>;
  // A second conversion marks each union with a custom error. The mark can change how zod compacts an enclosing union or folds an intersection, so only the plain schema decides what is rendered as anyOf or oneOf: the walk follows the marked one and reads the plain node at the same place.
  const marked = z.toJSONSchema(schema, {
    override({ zodSchema, jsonSchema }) {
      const { type, error } = zodSchema._zod.def;
      // A wrapper (optional, default, ...) copies the properties of the node it wraps, the mark included; a nullable adds its own anyOf around the union, so the union is the node that carries the mark.
      if (type === 'union' && error !== undefined) jsonSchema[FLAGGED_UNION] = true;
      else if (type === 'nullable') delete jsonSchema[FLAGGED_UNION];
    },
  }) as Record<string, unknown>;
  const found = new Map<string, string>();
  const walk = (markedNode: unknown, plainNode: unknown, pointer: string, names = false) => {
    if (typeof markedNode !== 'object' || markedNode === null || typeof plainNode !== 'object' || plainNode === null) return;
    const record = markedNode as Record<string, unknown>;
    const plain = plainNode as Record<string, unknown>;
    const keyword = names ? undefined : 'anyOf' in plain ? 'anyOf' : 'oneOf' in plain ? 'oneOf' : undefined;
    if (record[FLAGGED_UNION] === true && keyword !== undefined) found.set(pointer, keyword);
    for (const [key, child] of Object.entries(record)) {
      // Under a name map a key is a property name, even one spelled like a keyword.
      if (!names && DATA_KEYWORDS.has(key)) continue;
      if (!names && key === 'allOf' && Array.isArray(child) && !('allOf' in plain)) {
        // The mark keeps zod from folding an intersection into its union, so the marked tree can hold allOf where the plain node is folded. A member that holds the union stands for the plain node itself; any other member was folded into each branch of the plain union, at the same index.
        const members = child.filter((member): member is Record<string, unknown> => typeof member === 'object' && member !== null);
        const holdsUnion = (member: Record<string, unknown>) => Array.isArray(member.anyOf) || Array.isArray(member.oneOf);
        const branches = keyword === undefined ? undefined : plain[keyword];
        for (const member of members) {
          if (holdsUnion(member) || !Array.isArray(branches)) walk(member, plain, pointer);
          else branches.forEach((branch, index) => walk(member, branch, `${pointer}/${keyword}/${index}`));
        }
      } else walk(child, plain[key], `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`, !names && NAME_MAPS.has(key));
    }
  };
  walk(marked, parameters, '');
  // Walking folded members can reach a union out of order, so the lines follow the position of each union node in the plain schema, depth-first.
  const order = new Map<string, number>();
  const position = (node: unknown, pointer: string) => {
    if (typeof node !== 'object' || node === null) return;
    order.set(pointer, order.size);
    for (const [key, child] of Object.entries(node)) position(child, `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`);
  };
  position(parameters, '');
  const lines = [...found]
    .sort(([a], [b]) => (order.get(a) ?? 0) - (order.get(b) ?? 0))
    .map(([pointer, keyword]) => `  ${pointer || '(root)'} ${keyword}`);
  return { lines, parameters };
}

/** Registers a tool that works on the bound run; what `toolRegistrar` returns as `tool`. */
export type RunTool = <S extends z.ZodType>(definition: ToolDefinition<S, { feature: string; ws: Workspace }>) => void;

export function toolRegistrar(pi: ExtensionAPI) {
  /** The tool whose call is in progress for each checkout's repository root, among the tools the main agent calls. In memory, one map per loaded extension. */
  const inProgress = new Map<string, string>();

  /** Registers a tool whose parameters are the JSON Schema of `schema`; `schema` is also the only runtime parse. `scopeOf` builds what `run` receives from the checkout's cache entry. Refuses a `schema` that holds a zod union with a custom error rendered as anyOf or oneOf, before calling `pi.registerTool`: the omp host refuses arguments that fail the advertised schema with its own message before that error can run. */
  function register<S extends z.ZodType, Scope>(
    definition: Omit<ToolDefinition<S, Scope>, 'run'>,
    scopeOf: (entry: RootEntry) => Scope,
    run: ToolDefinition<S, Scope>['run'],
  ) {
    const { lines, parameters } = advertise(definition.schema);
    if (lines.length > 0) {
      throw new Error(`${definition.name} advertises a zod union with a custom error as anyOf or oneOf, and omp refuses arguments that fail the advertised schema with its own message before that error can run. Advertise a permissive schema and let the zod parse in execute refuse the bad input (CODING_STANDARDS.md, Permissive tool parameter schemas):\n${lines.join('\n')}`);
    }
    pi.registerTool({
      defaultInactive: definition.essential !== true,
      description: definition.description,
      label: definition.label,
      loadMode: 'essential',
      name: definition.name,
      parameters,
      async execute(_id, raw, signal, _onUpdate, ctx) {
        const caller = callerOf(ctx);
        if (caller !== definition.caller) throw new Error(`Only the ${definition.caller} agent may call this tool (caller: ${caller}).`);
        const parsed = definition.schema.safeParse(raw);
        if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
        const entry = await cachedRoot(ctx.cwd);
        if (definition.caller !== 'main') return await runScoped(parsed.data, scopeOf(entry));
        const holder = inProgress.get(entry.root);
        if (holder !== undefined) {
          throw new Error(`${definition.name} was refused: ${holder} is in progress for this checkout. Wait for the ${holder} reply, then call ${definition.name} again.`);
        }
        inProgress.set(entry.root, definition.name);
        try {
          return await runScoped(parsed.data, scopeOf(entry));
        } finally {
          inProgress.delete(entry.root);
        }

        async function runScoped(input: z.infer<S>, scope: Scope) {
          try {
            return await run(input, scope, ctx, signal);
          } catch (error) {
            if (error instanceof z.ZodError) throw new Error(z.prettifyError(error), { cause: error });
            throw error;
          }
        }
      },
    });
  }

  /** A tool that works on the bound run. `scope.feature` and `scope.ws` are read from the pointer once per call; the run keeps the workspace it started with, so a mid-run factory.json edit does not move its state. */
  function tool<S extends z.ZodType>(definition: ToolDefinition<S, { feature: string; ws: Workspace }>) {
    register(
      definition,
      entry => {
        const bound = boundAt(entry);
        if (bound === undefined) throw new Error(NO_ACTIVE_RUN);
        return bound;
      },
      definition.run,
    );
  }

  /** A tool that binds the run itself: it gets the cache entry and the current factory.json instead of the workspace a bound run started with. */
  function startTool<S extends z.ZodType>(definition: ToolDefinition<S, { entry: RootEntry; ws: Workspace }>) {
    register(definition, entry => ({ entry, ws: { config: loadConfig(entry.root), root: entry.root } }), definition.run);
  }

  return { startTool, tool };
}
