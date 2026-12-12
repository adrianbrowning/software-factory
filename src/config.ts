import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, posix } from 'node:path';
import { z } from 'zod';

export const CONFIG_PATH = '.omp/factory.json';
const DEFAULT_CHECK_SCRIPTS = ['lint', 'typecheck', 'test'];
/** Script names that look like a check, offered at setup but not chosen by default. */
const CHECK_LIKE_SCRIPT = /^(build|check|e2e|format|lint|test|type-?check|types|validate|verify)(:|$)/;
const MUTATING_SCRIPT = /watch|fix|write/;
const INSTALL_COMMAND = /^(npm|pnpm|yarn|bun)\s+(ci|i|install)\b/;

/** A `proseOnlyDirs` entry: `/`-separated segments with no empty segment and no backslash. */
const PROSE_DIR = /^[^/\\]+(?:\/[^/\\]+)*$/;
const text = z.string().min(1);
const positiveInt = z.number().int().positive();

/** Roles of the agents the main session spawns; the orchestrator is the main session itself. */
export const SPAWN_MODEL_ROLES = ['implementer', 'reviewer', 'validator', 'explorer'] as const;
export type SpawnRole = (typeof SPAWN_MODEL_ROLES)[number];
/** Agent roles the factory can route to a model. */
export const MODEL_ROLES = ['orchestrator', ...SPAWN_MODEL_ROLES] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
export const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

const SUBAGENT_EFFORT_ERROR = "only models.orchestrator takes reasoningEffort; spawned agents run at the orchestrator's thinking level the run records when it starts";

/** A subagent role's model. The spawn hook chooses the model; the child pins its own thinking level to the one the run records. */
const subagentModelSchema = z
  .object({
    /** Exact `provider/id`, or an `@role` alias, resolved with omp's model selection. */
    model: text,
    reasoningEffort: z.never({ error: SUBAGENT_EFFORT_ERROR }).optional(),
    /** Patterns omp tries, in order, when `model` cannot serve the spawn. The only fallback the factory allows. */
    fallbacks: z.array(text).optional(),
  })
  .strict();

/** The orchestrator's model and effort, which the user selects at omp launch. */
const orchestratorModelSchema = subagentModelSchema.extend({ reasoningEffort: z.enum(REASONING_EFFORTS).optional() });
export type RoleModel = z.infer<typeof orchestratorModelSchema>;

/** Role to model policy. A role without an entry inherits omp's own choice. */
export const modelsSchema = z
  .object({
    orchestrator: orchestratorModelSchema.optional(),
    implementer: subagentModelSchema.optional(),
    reviewer: subagentModelSchema.optional(),
    validator: subagentModelSchema.optional(),
    explorer: subagentModelSchema.optional(),
  })
  .strict();
export type RoleModels = z.infer<typeof modelsSchema>;

/** Throws, naming the role, when a configured model or fallback does not resolve with omp's model selection. */
export function requireAvailableModels(models: RoleModels, resolve: (spec: string) => unknown) {
  for (const role of MODEL_ROLES) {
    const entry = models[role];
    if (entry === undefined) continue;
    const specs: [string, string][] = [['model', entry.model], ...(entry.fallbacks ?? []).map((fallback): [string, string] => ['fallback', fallback])];
    for (const [kind, spec] of specs) {
      if (resolve(spec) === undefined) throw new Error(`${CONFIG_PATH}: models.${role}: ${kind} "${spec}" is not available in this omp session.`);
    }
  }
}

/** Every role with its configured entry, or `inherit` when omp's own choice stands. */
export function effectiveModels(models: RoleModels) {
  return Object.fromEntries(MODEL_ROLES.map(role => [role, models[role] ?? 'inherit'])) as Record<ModelRole, RoleModel | 'inherit'>;
}

/**
 * The spawn hook's answer for a role's snapshotted entry: nothing without an entry, so omp's own choice stands; a block
 * naming the role when the model no longer resolves, rather than a switch to another model; else the model and its
 * configured fallbacks.
 */
export function routeSpawn(role: SpawnRole, entry: RoleModel | undefined, resolve: (spec: string) => unknown) {
  if (entry === undefined) return undefined;
  if (resolve(entry.model) === undefined) {
    return {
      block: true as const,
      reason: `Software factory: models.${role}: model "${entry.model}" from the run snapshot no longer resolves in this omp session, so the spawn is refused rather than switched to another model. Make the model available, or start a new run with another models.${role}.`,
    };
  }
  return { model: [entry.model, ...(entry.fallbacks ?? [])], note: `Software factory: models.${role} from the run snapshot.` };
}

/** A model as omp names it. */
type ModelRef = { id: string; provider: string };
const specOf = (model: ModelRef) => `${model.provider}/${model.id}`;
/** ` effort <level>`, or ` effort unset` when the session has no level. */
const effortText = (level: string | undefined) => ` effort ${level ?? 'unset'}`;

/** The role mapping as one line, such as `implementer provider/id (fallbacks: a, b)` per role. */
export function describeModels(models: RoleModels) {
  return MODEL_ROLES.map(role => {
    const entry = models[role];
    if (entry === undefined) return `${role} inherit`;
    const effort = entry.reasoningEffort === undefined ? '' : effortText(entry.reasoningEffort);
    const fallbacks = entry.fallbacks === undefined || entry.fallbacks.length === 0 ? '' : ` (fallbacks: ${entry.fallbacks.join(', ')})`;
    return `${role} ${entry.model}${effort}${fallbacks}`;
  }).join('; ');
}

/**
 * What the user can change when the orchestrator check fails: a new start reads factory.json, while a resumed run keeps
 * the orchestrator from its run snapshot. `clamp` is the way out when the model matches but omp clamps the effort.
 */
const ORCHESTRATOR_REMEDIES = {
  resume: {
    clamp: 'start a new run with a models.orchestrator.reasoningEffort this model supports, since this run keeps its run snapshot.',
    mismatch: 'or start a new run with another models.orchestrator: this run keeps the models.orchestrator from its run snapshot.',
  },
  start: { clamp: 'set models.orchestrator.reasoningEffort to a level this model supports.', mismatch: 'or change models.orchestrator.' },
};

/**
 * Throws, naming both selections and the launch flags, when the session model (or, with a configured effort, its
 * thinking level) differs from `models.orchestrator`. The factory never switches the session model. `when` picks
 * the remedy: a new run on `start`, or a run resumed with its snapshot.
 */
export function requireOrchestrator(
  models: RoleModels,
  session: { model: ModelRef | undefined; thinking: string | undefined },
  resolve: (spec: string) => ModelRef | undefined,
  when: keyof typeof ORCHESTRATOR_REMEDIES,
) {
  const entry = models.orchestrator;
  if (entry === undefined) return;
  const wanted = resolve(entry.model);
  const { model: live, thinking } = session;
  const wantsEffort = entry.reasoningEffort !== undefined;
  const sameModel = wanted !== undefined && live !== undefined && wanted.provider === live.provider && wanted.id === live.id;
  if (sameModel && (!wantsEffort || entry.reasoningEffort === thinking)) return;
  const remedy = ORCHESTRATOR_REMEDIES[when];
  const resolved = wanted === undefined || entry.model === specOf(wanted) ? '' : ` (${specOf(wanted)})`;
  let configured = `${entry.model}${resolved}`;
  let running = live === undefined ? 'no model' : specOf(live);
  let flags = `--model ${entry.model}`;
  if (wantsEffort) {
    configured += effortText(entry.reasoningEffort);
    running += effortText(thinking);
    flags += ` --thinking ${entry.reasoningEffort}`;
  }
  const clamp = sameModel
    ? ` The model matches but the effort does not: configured effort ${entry.reasoningEffort}; omp's effective (clamped) level is ${thinking ?? 'unset'}. omp clamps --thinking to what the model supports, so if relaunching with --thinking ${entry.reasoningEffort} does not help, ${remedy.clamp}`
    : '';
  throw new Error(
    `Software factory: models.orchestrator: configured ${configured}, but this omp session runs ${running}. The factory does not switch the session model: relaunch omp with ${flags}, ${remedy.mismatch}${clamp}`,
  );
}

const gatePolicy = z.enum(['auto', 'stop']).default('auto');
/** What a headless run does at each confirmation gate: proceed alone (auto) or pause the run (stop). Interactive runs never read it. `submission` is the exception: `stop` pauses nothing, it only keeps `submitHeadless` from opening PRs (see the README on `headless.submission`). */
const headlessSchema = z
  .object({
    amend: gatePolicy,
    carry: gatePolicy,
    checks: gatePolicy,
    decide: gatePolicy,
    fix: gatePolicy,
    followUp: gatePolicy,
    plan: gatePolicy,
    reopen: gatePolicy,
    reslice: gatePolicy,
    resume: gatePolicy,
    retro: gatePolicy,
    seams: gatePolicy,
    submission: gatePolicy,
  })
  .strict();
export type HeadlessGate = keyof z.infer<typeof headlessSchema>;

/** Where deferred items go: a file the run writes in a final slice (path inside the repository), or one GitHub issue per item. */
const deferredSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('file'),
      path: text.refine(value => !isAbsolute(value) && !value.replaceAll('\\', '/').split('/').includes('..'), 'must be a path inside the repository').default('docs/factory-deferred.md'),
    })
    .strict(),
  z.object({ kind: z.literal('github') }).strict(),
]);
export type DeferredSink = z.infer<typeof deferredSchema>;

/** A list of check commands: each trimmed, blanks dropped, repeats removed in first-seen order, and at least one left. */
export const checkListSchema = z
  .array(z.string())
  .transform(list => [...new Set(list.map(command => command.trim()).filter(command => command !== ''))])
  .pipe(z.array(z.string()).min(1, 'Choose at least one check command.'));

const configSchema = z
  .object({
    /** Ref the first slice branches from. Unset: the remote default branch from `origin/HEAD`, else `origin/main`. */
    baseRef: text.optional(),
    branchPrefix: text.default('factory'),
    /** Checks a new run starts with, in order. Unset: the first run asks the user and saves the choice in `scratchDir`. */
    checks: checkListSchema.optional(),
    /** Directories put before the omp process PATH when checks run. Each is absolute or starts with `~/`. */
    checkPath: z.array(text).default([]),
    checkTimeoutMs: positiveInt.default(10 * 60 * 1_000),
    /** Per check command, a command template with `{files}` that reruns only the failed test files of that check. */
    rerunFiles: z
      .record(z.string(), z.string())
      .superRefine((templates, ctx) => {
        for (const [key, template] of Object.entries(templates)) {
          if (!template.includes('{files}')) ctx.addIssue({ code: 'custom', message: `rerunFiles "${key}" must contain {files}`, path: [key] });
        }
      })
      .default({}),
    /** Per check command, a command template with `{files}` that runs only the changed test files of a test-only slice instead of the whole check command. */
    testOnlyFiles: z
      .record(z.string(), z.string())
      .superRefine((templates, ctx) => {
        for (const [key, template] of Object.entries(templates)) {
          if (!template.includes('{files}')) ctx.addIssue({ code: 'custom', message: `testOnlyFiles "${key}" must contain {files}`, path: [key] });
        }
      })
      .default({}),
    /**
     * Per check command, a command that runs instead of the whole check command on a prose-only slice (every changed path is a
     * `.md` file directly in the repository root, or a lowercase `.md` file at any depth under a `proseOnlyDirs` directory;
     * the comparison is case-sensitive).
     */
    proseOnlyChecks: z
      .record(z.string(), z.string())
      .superRefine((commands, ctx) => {
        for (const [key, command] of Object.entries(commands)) {
          if (command.trim() === '') ctx.addIssue({ code: 'custom', message: `proseOnlyChecks "${key}" must not be blank`, path: [key] });
        }
      })
      .default({}),
    /**
     * Repository-relative directories whose Markdown also counts as prose for a prose-only slice: a lowercase `.md` file at any
     * depth under a listed directory, next to the root-level `.md` files (case-sensitive). Default none, so no subdirectory counts.
     * List only directories whose Markdown no test reads beyond what the `proseOnlyChecks` commands run (not `skills/` or
     * `agents/` in this repository). An entry has no leading or trailing `/`, no `\`, no empty, `.` or `..` segment and does not start with `-`.
     */
    proseOnlyDirs: z
      .array(z.string())
      .superRefine((dirs, ctx) => {
        dirs.forEach((dir, index) => {
          if (!PROSE_DIR.test(dir) || dir.startsWith('-') || dir.split('/').some(segment => segment === '.' || segment === '..')) {
            ctx.addIssue({ code: 'custom', message: `proseOnlyDirs entry "${dir}" must be a relative directory path with no empty, "." or ".." segment`, path: [index] });
          }
        });
      })
      .default([]),
    /**
     * Per check command, a command that runs as given instead of the whole check command on a comment-only slice: every changed
     * file is modified in place and has a .ts, .mts or .cts name, and its code is the same on both sides apart from comments
     * (the comment-only condition of the review diff rule). A test-only slice runs its `testOnlyFiles` template instead.
     */
    commentOnlyChecks: z
      .record(z.string(), z.string())
      .superRefine((commands, ctx) => {
        for (const [key, command] of Object.entries(commands)) {
          if (command.trim() === '') ctx.addIssue({ code: 'custom', message: `commentOnlyChecks "${key}" must not be blank`, path: [key] });
        }
      })
      .default({}),
    /** Most targeted runs per failed check. */
    rerunFilesTries: positiveInt.default(3),
    /** Sink for review observations and accepted-unresolved findings the run defers. Unset: nothing can be deferred. */
    deferred: deferredSchema.optional(),
    /** Repository that receives retro findings about the factory itself. */
    factoryRepo: text.default('adrianbrowning/software-factory'),
    /** Headless gate policy, one key per gate. */
    headless: headlessSchema.prefault({}),
    /** Fix rounds a headless slice gets; a headless run never raises them. */
    headlessMaxRounds: positiveInt.default(3),
    /** Fix rounds a slice gets before it stalls for a user decision; each "continue" grants this many more. */
    maxRounds: positiveInt.default(3),
    /** Model per factory role (plus reasoning effort for the orchestrator only), snapshotted into each run at start. Unset roles inherit. */
    models: modelsSchema.default({}),
    /** Run state directory, relative to the repository root. Kept out of git via info/exclude. */
    scratchDir: text.default('.scratch'),
    /**
     * Max estimated implementer context per slice: larger estimates are rejected at plan time, and a measured
     * peak above it is flagged for the retro. Default: 40% of a 1M window.
     */
    sliceTokenBudget: positiveInt.default(400_000),
    /** Trunk branch the stack is based on when submitted. Defaults to `baseRef` without its remote (resolved with git). */
    trunk: text.optional(),
  })
  .strict();

export type FactoryConfig = z.infer<typeof configSchema>;

const manifestSchema = z.object({
  packageManager: z.string().optional(),
  scripts: z.record(z.string(), z.unknown()).optional(),
});

function packageManager(cwd: string, declared: string | undefined) {
  const name = declared?.split('@')[0];
  if (name === 'pnpm' || name === 'yarn' || name === 'bun' || name === 'npm') return name;
  if (existsSync(join(cwd, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(cwd, 'yarn.lock'))) return 'yarn';
  if (existsSync(join(cwd, 'bun.lock')) || existsSync(join(cwd, 'bun.lockb'))) return 'bun';
  return 'npm';
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${path}: invalid JSON (${error instanceof Error ? error.message : String(error)})`, { cause: error });
  }
}

function readManifest(cwd: string) {
  const path = join(cwd, 'package.json');
  if (!existsSync(path)) return undefined;
  const manifest = manifestSchema.parse(readJson(path));
  const pm = packageManager(cwd, manifest.packageManager);
  const scripts = Object.keys(manifest.scripts ?? {}).filter(name => typeof manifest.scripts?.[name] === 'string');
  return { pm, scripts };
}

/** `lint`, `typecheck`, `test` scripts from package.json, in that order, run with the repo's package manager. */
export function detectChecks(cwd: string) {
  const manifest = readManifest(cwd);
  if (manifest === undefined) return [];
  return DEFAULT_CHECK_SCRIPTS.filter(name => manifest.scripts.includes(name)).map(name => `${manifest.pm} run ${name}`);
}

/** A script line whose effect reaches later lines (control flow, directory, environment), so no line stands alone. */
const STATEFUL_LINE = /^(if|then|else|elif|fi|for|while|until|do|done|case|esac|function|cd|pushd|popd|export|source|set|unset|\.|\{|\}|\(|\))(\s|;|$)|^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Shell commands of the `run:` steps in one GitHub Actions workflow: inline values, and each line of a `|` block
 * (a `>` block folds into one command). Lines that end in `\` continue on the next line. A block with control flow,
 * a directory change, or variable setup gives no suggestions, since none of its lines runs alone.
 */
export function runCommands(yaml: string) {
  const lines = yaml.split('\n');
  const commands: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)(?:-\s+)?run:\s*(.*?)\s*$/.exec(lines[index] ?? '');
    if (match === null) continue;
    const [, indent = '', value = ''] = match;
    if (!/^[|>][-+0-9]*$/.test(value)) {
      if (value !== '' && !value.startsWith('#')) commands.push(value.replace(/^(['"])(.*)\1$/, '$2'));
      continue;
    }
    const block: string[] = [];
    while (index + 1 < lines.length) {
      const next = lines[index + 1] ?? '';
      if (next.trim() !== '' && next.length - next.trimStart().length <= indent.length) break;
      block.push(next.trim());
      index += 1;
    }
    const body = value.startsWith('>') ? [block.filter(Boolean).join(' ')] : block;
    const script: string[] = [];
    let pending = '';
    for (const line of body) {
      if (line === '' || line.startsWith('#')) continue;
      if (line.endsWith('\\')) {
        pending += `${line.slice(0, -1).trimEnd()} `;
        continue;
      }
      script.push(pending + line);
      pending = '';
    }
    if (pending !== '') script.push(pending.trimEnd());
    commands.push(...(script.some(line => STATEFUL_LINE.test(line)) ? [] : script));
  }
  return commands;
}

/** `run:` commands from the GitHub Actions workflows, without dependency installs. */
function workflowCommands(cwd: string) {
  const dir = join(cwd, '.github', 'workflows');
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter(name => /\.ya?ml$/.test(name)).sort();
  return files.flatMap(name => runCommands(readFileSync(join(dir, name), 'utf8'))).filter(command => !INSTALL_COMMAND.test(command));
}

export type CheckSuggestions = {
  /** Run unless the user removes them: the configured checks, or the lint/typecheck/test scripts. */
  chosen: string[];
  /** Other check-like package.json scripts, and CI commands that no script suggestion already covers. */
  scripts: string[];
  workflows: string[];
};

export function suggestChecks(cwd: string, config: Pick<FactoryConfig, 'checks'>): CheckSuggestions {
  const chosen = config.checks ?? detectChecks(cwd);
  const manifest = readManifest(cwd);
  const scriptCommands = (manifest?.scripts ?? [])
    .filter(name => CHECK_LIKE_SCRIPT.test(name) && !MUTATING_SCRIPT.test(name))
    .map(name => ({ command: `${manifest?.pm} run ${name}`, short: `${manifest?.pm} ${name}` }));
  const scripts = scriptCommands.map(entry => entry.command).filter(command => !chosen.includes(command));
  const covered = new Set([...chosen, ...scriptCommands.flatMap(entry => [entry.command, entry.short])]);
  const workflows = [...new Set(workflowCommands(cwd))].filter(command => !covered.has(command));
  return { chosen, scripts, workflows };
}

/** Editor text for the setup dialog: chosen checks as lines, other suggestions commented out. */
export function checksPrompt(suggestions: CheckSuggestions) {
  const section = (title: string, commands: string[]) => (commands.length === 0 ? [] : ['', `# ${title}:`, ...commands.map(command => `# ${command}`)]);
  return [
    '# One check command per line. They run in this order before each review, and every one must pass.',
    '# Lines that start with # are ignored: uncomment a suggestion to run it.',
    ...suggestions.chosen,
    ...(suggestions.chosen.length + suggestions.scripts.length + suggestions.workflows.length === 0
      ? ['# No check commands were found in package.json or .github/workflows.', '# Type the commands that lint, type-check, and test this repository, one per line.']
      : []),
    ...section('Other package.json scripts', suggestions.scripts),
    ...section('Commands from .github/workflows', suggestions.workflows),
  ].join('\n');
}

export function parseChecks(text: string) {
  return text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'));
}

function normalizeScratchDir(value: string) {
  const normalized = posix.normalize(value.replaceAll('\\', '/')).replace(/^\.\//, '').replace(/\/+$/, '');
  if (isAbsolute(normalized) || normalized === '.' || normalized.split('/').includes('..')) {
    throw new Error(`${CONFIG_PATH}: "scratchDir" must be a directory inside the repository`);
  }
  return normalized;
}

function resolveCheckPath(entries: string[]) {
  return entries.map(entry => {
    const resolved = entry.startsWith('~/') ? join(homedir(), entry.slice(2)) : entry;
    if (!isAbsolute(resolved)) throw new Error(`${CONFIG_PATH}: "checkPath" entry "${entry}" must be an absolute path or start with ~/`);
    return resolved;
  });
}

/** Validates raw config JSON and normalizes it: the shape the factory uses, whether read from factory.json or from a run's pointer file. */
export function parseConfig(raw: unknown): FactoryConfig {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`${CONFIG_PATH}: ${z.prettifyError(parsed.error)}`);
  return { ...parsed.data, checkPath: resolveCheckPath(parsed.data.checkPath), scratchDir: normalizeScratchDir(parsed.data.scratchDir) };
}

export function loadConfig(cwd: string): FactoryConfig {
  const path = join(cwd, CONFIG_PATH);
  return parseConfig(existsSync(path) ? readJson(path) : {});
}
