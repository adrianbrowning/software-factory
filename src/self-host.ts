import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as TypeScript from 'typescript';
import { codeHashes } from './code-form.ts';
import { addEvent, type Run } from './run.ts';

/** The checkout omp loaded this extension from, taken from this module's own location. */
export const LOADED_PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The directories whose code omp loads once: tools and gates in src/, agent definitions in agents/. Skills and review references are read from disk each time. */
const LOADED_DIRS = ['src', 'agents'];

/** The plugin as omp loaded it: the checkout and the bytes of each file under src/ and agents/, keyed by path relative to the root. Bytes, not hashes, because the loaded copy's compare hash is computed later, after the files on disk may have changed. */
export type LoadedPlugin = { files: Record<string, Uint8Array>; root: string };

/** The bytes of each file under src/ and agents/ of `root`, keyed by path relative to `root`: committed, checked-out and uncommitted edits alike, because it reads the files on disk. Skills are not read. */
export function readPlugin(root: string): LoadedPlugin {
  const files: Record<string, Uint8Array> = {};
  for (const dir of LOADED_DIRS) {
    let entries;
    try {
      entries = readdirSync(join(root, dir), { recursive: true, withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      files[relative(root, file).split(sep).join('/')] = readFileSync(file);
    }
  }
  return { files, root };
}

/** The plugin as it was when this module loaded, which later tool calls compare against. */
const INITIAL_LOADED_PLUGIN: LoadedPlugin = readPlugin(LOADED_PLUGIN_ROOT);
let loadedPlugin = INITIAL_LOADED_PLUGIN;
/** Test-only: replaces the loaded plugin that tool calls compare against; no argument restores the one taken at module load. */
export function setLoadedPlugin(plugin: LoadedPlugin = INITIAL_LOADED_PLUGIN) {
  loadedPlugin = plugin;
}

/** The commit sha `base` names in `root`, or undefined when it does not resolve to a commit; git never reads `base` as an option. */
function resolveCommit(root: string, base: string) {
  try {
    return execFileSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${base}^{commit}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Files changed from `base` to HEAD in `root`, or undefined when `base` does not resolve. */
function changedSince(root: string, base: string) {
  try {
    const out = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', `${base}..HEAD`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set(out.split('\0').filter(Boolean));
  } catch {
    return undefined;
  }
}

/** The bytes of `path` at commit `base`, or undefined when the file is absent there. */
function sourceAtBase(root: string, base: string, path: string) {
  try {
    return execFileSync('git', ['show', `${base}:${path}`], { cwd: root, maxBuffer: Infinity, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

const MAX_LISTED = 5;

/** The first MAX_LISTED files; beyond them 'and N more' plus a file-set id, so a change to an unlisted file still changes the text. */
function listStale(stale: string[]) {
  const head = stale.slice(0, MAX_LISTED).join(', ');
  if (stale.length <= MAX_LISTED) return head;
  return `${head} and ${stale.length - MAX_LISTED} more (file-set id ${createHash('sha256').update(stale.join('\n')).digest('hex').slice(0, 7)})`;
}

const loadTs = () => createRequire(import.meta.url)('typescript') as typeof TypeScript;

const ENTRY = 'src/index.ts';

/** The loaded files that `importer` (whose bytes are `content`) reaches, among `files`, through static imports: non-type import declarations, non-type `export ... from`, and `import('...')` with a string or no-substitution template literal, by relative specifier. Reads what the parser gives for a file with a syntax error too. */
function runtimeEdges(ts: typeof TypeScript, importer: string, content: Uint8Array, files: Record<string, Uint8Array>) {
  const edges: string[] = [];
  const add = (specifier: string) => {
    if (!specifier.startsWith('.')) return;
    const target = posix.join(posix.dirname(importer), specifier);
    if (target in files) edges.push(target);
  };
  const visit = (node: TypeScript.Node) => {
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteral(node.moduleSpecifier)) add(node.moduleSpecifier.text);
    else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) add(node.moduleSpecifier.text);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])) add(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(importer, new TextDecoder().decode(content), ts.ScriptTarget.Latest, false, ts.ScriptKind.TS));
  return edges;
}

/** The src/ files of the loaded copy that its src/index.ts reaches through static imports, itself included when held. */
function loadedGateFiles(files: Record<string, Uint8Array>) {
  const reached = new Set<string>();
  if (!(ENTRY in files)) return reached;
  const ts = loadTs();
  const queue = [ENTRY];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (reached.has(file)) continue;
    reached.add(file);
    if (!file.endsWith('.ts')) continue;
    for (const edge of runtimeEdges(ts, file, files[file]!, files)) if (edge.startsWith('src/')) queue.push(edge);
  }
  return reached;
}

/** One sentence per non-empty group of the stale files, in order: loaded gate code, loaded agent definitions, not reached through static imports. typescript loads only when a stale src/ file is to be sorted. */
function groupSentences(loaded: Record<string, Uint8Array>, stale: string[]) {
  const reached = stale.some(file => file.startsWith('src/')) ? loadedGateFiles(loaded) : new Set<string>();
  const gate = stale.filter(file => reached.has(file));
  const agents = stale.filter(file => file.startsWith('agents/'));
  const notLoaded = stale.filter(file => file.startsWith('src/') && !reached.has(file));
  return [
    gate.length > 0 ? ` Loaded gate code, which the run's later factory tool calls run as loaded: ${listStale(gate)}.` : '',
    agents.length > 0 ? ` Loaded agent definitions, which the agents the run spawns later use as loaded: ${listStale(agents)}.` : '',
    notLoaded.length > 0 ? ` Not loaded through static imports from the loaded src/index.ts (only a computed import() specifier could load them): ${listStale(notLoaded)}.` : '',
  ].join('');
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/** True when the repository root's package.json names the software-factory plugin. */
export function isPluginRepo(root: string) {
  const file = join(root, 'package.json');
  if (!existsSync(file)) return false;
  try {
    const pkg: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return typeof pkg === 'object' && pkg !== null && 'name' in pkg && pkg.name === 'software-factory';
  } catch {
    return false;
  }
}

/**
 * The warning for a run whose repository is the software-factory plugin, or undefined when there is nothing to warn about:
 * omp loaded the plugin from another checkout, or from this one while src/ or agents/ files differ from the loaded
 * content, comparing each file with the loaded content by compare hash (see codeHashes: a src/ `.ts` file that parses
 * with no syntax error and differs only in comments or indentation counts as unchanged; a `.ts` file with a syntax error
 * is compared by raw content). A file the commits from `base` to HEAD changed is compared as it was
 * at `base` (absent there counts as absent), any other file as it is on disk (every file is compared on disk when `base` is
 * undefined or does not resolve). After the comparison clauses it sorts the stale files into three groups, reading the
 * loaded copy (loaded.files): loaded gate code (src/ files that the loaded src/index.ts reaches through static imports:
 * non-type imports, including `import { type A } from`, non-type `export ... from`, and `import('...')` with a string or
 * no-substitution template literal, by relative specifier), loaded agent definitions (agents/ files), and not reached
 * through static imports (every other src/ file; only a computed import() specifier could load such a file).
 * It never refuses:
 * callers add it to a reply and a run event.
 */
export function selfHostWarning(repoRoot: string, loaded: LoadedPlugin = loadedPlugin, base?: string) {
  if (!isPluginRepo(repoRoot)) return undefined;
  if (real(repoRoot) !== real(loaded.root)) {
    return `This run's repository ${repoRoot} is the software-factory plugin, but omp loaded the plugin from ${loaded.root}. The run's gates, agents and references come from the loaded checkout, not from the code the run changes.`;
  }
  const nowFiles = readPlugin(loaded.root).files;
  const resolved = base === undefined ? undefined : resolveCommit(repoRoot, base);
  const changed = resolved === undefined ? undefined : changedSince(repoRoot, resolved);
  const own = resolved === undefined || changed === undefined ? undefined : { commit: resolved, files: changed };
  const ownLoaded = [...own?.files ?? []].filter(file => LOADED_DIRS.some(dir => file.startsWith(`${dir}/`)));
  const expectedFiles: Record<string, Uint8Array> = { ...nowFiles };
  for (const file of ownLoaded) {
    const source = sourceAtBase(repoRoot, own!.commit, file);
    if (source === undefined) delete expectedFiles[file];
    else expectedFiles[file] = source;
  }
  const toList = (files: Record<string, Uint8Array>) => Object.entries(files).map(([path, content]) => ({ path, content }));
  const expectedHashes = codeHashes(toList(expectedFiles));
  const loadedHashes = codeHashes(toList(loaded.files));
  const all = [...new Set([...Object.keys(expectedHashes), ...Object.keys(loadedHashes)])]
    .filter(file => expectedHashes[file] !== loadedHashes[file])
    .sort();
  if (all.length === 0) return undefined;
  const vsBase = own === undefined ? [] : all.filter(file => own.files.has(file));
  const vsDisk = own === undefined ? all : all.filter(file => !own.files.has(file));
  const clauses = [
    ...own !== undefined && vsBase.length > 0 ? [`loaded copy differs from the run base ${own.commit.slice(0, 7)}: ${listStale(vsBase)}`] : [],
    ...vsDisk.length > 0 ? [`loaded copy differs from the file on disk: ${listStale(vsDisk)}`] : [],
  ];
  const unresolved = base !== undefined && own === undefined ? ' The run base did not resolve, so every file was compared with the file on disk.' : '';
  return `This run's repository ${repoRoot} is the loaded software-factory plugin, and these src/ or agents/ files are stale: ${clauses.join('; ')}.${unresolved}${groupSentences(loaded.files, all)} An interactive run can start a new omp session to load them; a headless run goes on with the loaded gates and needs no action.`;
}

/** Records the self-host warning for `repoRoot` as a 'warning' run event and returns the reply line for it, or '' when there is none. The recorded text appends a sentence naming each slice not done yet, which runs with the loaded gates. De-duplication is on the warning text: a later call records nothing when an earlier 'warning' event starting with the same text already holds the slice sentence, or when no slice is left to name. An earlier matching event without a slice sentence (recorded before the plan) does not suppress one new event that holds it. */
export function recordSelfHostWarning(run: Run, repoRoot: string) {
  const warning = selfHostWarning(repoRoot, undefined, run.baseSha ?? run.baseRef);
  if (warning === undefined) return '';
  const notDone = run.slices.filter(slice => slice.status !== 'done').map(slice => `${slice.id} "${slice.title}"`);
  const earlier = run.events.filter(event => event.kind === 'warning' && event.detail.startsWith(warning));
  const SLICES = ' Slices not done yet, which run with these loaded gates:';
  if (earlier.some(event => event.detail.includes(SLICES)) || (earlier.length > 0 && notDone.length === 0)) return '';
  const detail = notDone.length === 0 ? warning : `${warning}${SLICES} ${notDone.join(', ')}.`;
  addEvent(run, 'warning', detail);
  return `\nWarning: ${detail}`;
}
