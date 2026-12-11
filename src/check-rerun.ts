/** The rerun of a failed check: the targeted run of its failed test files, the whole-command run that decides, and the summary lines that describe them. */
import type { CheckRun } from './check-log.ts';
import { isAbsolute, relative, sep } from 'node:path';
import { evidenceLine, redact } from './evidence.ts';
import { type CommandResult, git, runShell } from './exec.ts';
import type { Workspace } from './run.ts';
import { TEST_FILE_NAME, TEST_PATH } from './test-paths.ts';

const MAX_NAMED_TESTS = 10;
/** Spec entries (`test at`, `✖ name`) and `FAIL` lines longer than this are skipped: a check can print a megabyte-long whitespace line. TAP `not ok` lines are not length-limited. */
const MAX_PARSED_LINE = 2_000;

const parsable = (line: string | undefined) => (line !== undefined && line.length <= MAX_PARSED_LINE ? line : undefined);

const outputLines = ({ stderr, stdout }: CommandResult) => `${stdout}\n${stderr}`.split(/\r?\n/);

/** The `test at <location>` lines of a node:test spec `✖ failing tests:` section that a `✖ <name> (<duration>)` line follows. */
function specFailures(lines: string[]) {
  const found: { index: number; name: string; where: string }[] = [];
  const section = lines.indexOf('✖ failing tests:');
  if (section < 0) return found;
  for (let i = section + 1; i < lines.length; i++) {
    const at = parsable(lines[i])?.match(/^test at (.+)$/);
    const name = parsable(lines[i + 1])?.match(/^✖ (.*?) \([\d.]+m?s\)\s*$/);
    // The rest of the line, trimmed: a lazy group before `\s*$` backtracks quadratically on a long run of spaces.
    const where = at?.[1]?.trim();
    if (where && name) found.push({ index: i, name: name[1] ?? '', where });
  }
  return found;
}

/** What a check's first failure reported: its failing tests (node:test spec `✖ failing tests:` entries, TAP `not ok` lines), else its last non-empty output line. */
function firstFailureNames(result: CommandResult) {
  const { lastStream, stderr, stdout } = result;
  const lines = outputLines(result);
  const names = new Set<string>();
  for (const { name, where } of specFailures(lines)) names.add(evidenceLine(`${where} ${name}`));
  for (const line of lines) {
    const tap = line.match(/^\s*not ok \d+ - (.+)$/);
    if (tap) names.add(evidenceLine(tap[1] ?? ''));
  }
  if (names.size === 0) {
    for (const stream of lastStream === 'stderr' ? (['stderr', 'stdout'] as const) : (['stdout', 'stderr'] as const)) {
      const last = (stream === 'stderr' ? stderr : stdout).split(/\r?\n/).findLast(line => line.trim() !== '');
      if (last !== undefined) return `; last ${stream} line: ${evidenceLine(last, 299)}`;
    }
    return '';
  }
  const listed = [...names].slice(0, MAX_NAMED_TESTS).join(', ');
  const rest = names.size - MAX_NAMED_TESTS;
  return `; failing tests: ${listed}${rest > 0 ? ` and ${rest} more` : ''}`;
}

/** The failed test files a run's output names, first-seen order, each once: vitest/jest `FAIL <file>` lines and node:test spec `test at <file>:<line>:<col>` entries. */
export function failedTestFiles(result: CommandResult) {
  const lines = outputLines(result);
  const found: { file: string; index: number }[] = [];
  lines.forEach((line, index) => {
    const file = parsable(line)?.match(/^\s*FAIL\s+(.+?)(?: > | \(| \[|$)/)?.[1]?.trim();
    if (file) found.push({ file, index });
  });
  for (const { index, where } of specFailures(lines)) {
    const file = where.replace(/:\d+:\d+$/, '');
    if (file !== where) found.push({ file, index });
  }
  const files = new Set(found.sort((a, b) => a.index - b.index).map(({ file }) => file));
  return [...files].filter(file => !file.startsWith('-') && !file.includes('\0'));
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** The template with every `{files}` replaced by `"$@"`, after a `set --` prefix that holds the files single-quoted: the file text appears in the command only in that prefix, each file single-quoted (data, never shell code), and never in the template text; the outer `sh -c` gets each file as one literal argument whatever quoting the template puts around `{files}` (a quoted placeholder may get wrong arguments). Limit: a template that hands its arguments to a second shell interpreter as command text (`sh -c "echo {files}"`, `sh -c {files}`, `eval {files}`) makes that interpreter parse the file text as shell code. Safe nested form: the inner shell reads the files as its own positional parameters, with `{files}` outside the inner command string: `sh -c 'cd packages/tests && vitest run "$@"' sh {files}`. */
export function targetedCommand(template: string, files: string[]) {
  return `set -- ${files.map(shellQuote).join(' ')}; ${template.replaceAll('{files}', () => '"$@"')}`;
}

/** The command template of `templates` for `command`: the entry whose key equals the command after trimming both. */
const templateFor = (templates: Record<string, string>, command: string) => Object.entries(templates).find(([key]) => key.trim() === command.trim())?.[1];

/**
 * The slice's changed paths in git diff order when it is test-only, else undefined. A slice is test-only when
 * `git diff --name-only -z --no-renames <parent>...HEAD` lists at least one path, every path matches `TEST_FILE_NAME`
 * and does not start with `-`, and no path is deleted at HEAD (with `--no-renames` a rename lists its deleted old path).
 */
export async function changedTestFiles(root: string, parentBranch: string) {
  const files = await diffPaths(root, parentBranch);
  if (files.length === 0 || files.some(file => file.startsWith('-') || !TEST_FILE_NAME.test(file))) return undefined;
  return (await diffPaths(root, parentBranch, '--diff-filter=D')).length === 0 ? files : undefined;
}

const diffPaths = async (root: string, parentBranch: string, ...options: string[]) =>
  (await git(root, 'diff', '--name-only', '-z', '--no-renames', ...options, `${parentBranch}...HEAD`)).split('\0').filter(Boolean);

/**
 * Whether the slice changes only test paths with at least one test file, the rule of the hint: `git diff --name-only -z
 * --no-renames <parent>...HEAD` lists at least one path, every path matches `TEST_PATH` and at least one path matches
 * `TEST_FILE_NAME`. A deleted or dash-leading path is no exception; a slice of only helpers or fixtures under a test
 * directory is not covered. Every slice that `changedTestFiles` returns files for passes it.
 */
export async function changesOnlyTestPaths(root: string, parentBranch: string) {
  const files = await diffPaths(root, parentBranch);
  return files.length > 0 && files.every(file => TEST_PATH.test(file)) && files.some(file => TEST_FILE_NAME.test(file));
}

/**
 * Whether the slice is prose-only: `git diff --name-only -z --no-renames <parent>...HEAD` lists at least one path, no path
 * starts with `-` or has a test file name (`TEST_FILE_NAME`), no path is deleted at HEAD (with `--no-renames` a rename lists
 * its deleted old path), and every path is a Markdown file: a file directly in the repository root whose name ends in
 * lowercase `.md`, or a lowercase `.md` file at any depth under a `proseOnlyDirs` directory (the path starts with the
 * directory and `/`). The comparison is case-sensitive, so no other subdirectory counts.
 */
export async function isProseOnlySlice(root: string, parentBranch: string, proseOnlyDirs: readonly string[] = []) {
  const files = await diffPaths(root, parentBranch);
  const isProse = (file: string) => ROOT_MARKDOWN.test(file) || proseOnlyDirs.some(dir => file.startsWith(`${dir}/`) && NESTED_MARKDOWN.test(file.slice(dir.length + 1)));
  if (files.length === 0 || files.some(file => !isProse(file) || file.startsWith('-') || TEST_FILE_NAME.test(file))) return false;
  return (await diffPaths(root, parentBranch, '--diff-filter=D')).length === 0;
}

const ROOT_MARKDOWN = /^[^/]+\.md$/;
const NESTED_MARKDOWN = /^(?:[^/]+\/)*[^/]+\.md$/;

/**
 * The first run of a check. For a check with a `testOnlyFiles` template on a test-only slice (`testFiles` is the slice's
 * `changedTestFiles`) that is the template run on those files. Else, for a check with a `proseOnlyChecks` command on a
 * prose-only slice (`proseOnly`, the slice's `isProseOnlySlice`) it is that command, run as given. Else, for a check with a
 * `commentOnlyChecks` command on a comment-only slice (`commentOnly`, the slice's `isCommentOnlySlice`) it is that command,
 * run as given. A run of any of these that exits 0 in time decides the check as passed, and any other outcome (a failure, a timeout, a start that throws) is
 * discarded and the whole command runs instead. Otherwise it is the whole command. `shell` is the runner of every command
 * (a test passes a spy).
 */
export async function runFirstCheck(ws: Workspace, command: string, testFiles: string[] | undefined, env: NodeJS.ProcessEnv, signal?: AbortSignal, shell: typeof runShell = runShell, proseOnly = false, commentOnly = false): Promise<CheckRun> {
  const { checkTimeoutMs, commentOnlyChecks, proseOnlyChecks, testOnlyFiles } = ws.config;
  const template = testFiles === undefined ? undefined : templateFor(testOnlyFiles, command);
  const proseCommand = proseOnly ? templateFor(proseOnlyChecks, command) : undefined;
  const commentCommand = commentOnly ? templateFor(commentOnlyChecks, command) : undefined;
  const narrower: { run: string; mark: (passed: boolean) => Pick<CheckRun, 'commentOnly' | 'proseOnly' | 'testOnly'> } | undefined =
    testFiles !== undefined && template !== undefined
      ? { run: targetedCommand(template, testFiles), mark: passed => ({ testOnly: { files: testFiles, passed } }) }
      : proseCommand !== undefined
        ? { run: proseCommand, mark: passed => ({ proseOnly: { command: proseCommand, passed } }) }
        : commentCommand === undefined ? undefined : { run: commentCommand, mark: passed => ({ commentOnly: { command: commentCommand, passed } }) };
  if (narrower === undefined) return { command, result: await shell(command, ws.root, checkTimeoutMs, signal, env) };
  try {
    const run = await shell(narrower.run, ws.root, checkTimeoutMs, signal, env);
    if (run.exitCode === 0 && !run.timedOut) return { command, result: run, ...narrower.mark(true) };
  } catch (error) {
    // A start that throws (for example spawn E2BIG) discards the narrower run; the whole command still decides.
    if (signal?.aborted) throw error;
  }
  signal?.throwIfAborted();
  return { command, result: await shell(command, ws.root, checkTimeoutMs, signal, env), ...narrower.mark(false) };
}

/**
 * Runs each failed check again. A check with a `rerunFiles` template whose first run names failed test files first
 * runs only those files (up to `rerunFilesTries` runs, stopping at the first pass). A targeted run that times out, or
 * whose start throws (for example spawn `E2BIG`), ends the targeted runs; any other failed targeted run, including a
 * spawn error `runShell` reports as exit 127, uses up one try. Then every failed
 * check runs once more as a whole command, and that run decides the check. Sets `first`, `result` and, when a targeted
 * run passed, `targeted` on the entry. The targeted runs' output is kept nowhere. `shell` is the runner of every
 * command (a test passes a spy); `runChecks` passes none, so it runs `runShell`.
 */
export async function rerunFailedChecks(ws: Workspace, results: CheckRun[], env: NodeJS.ProcessEnv, signal?: AbortSignal, shell: typeof runShell = runShell) {
  const { checkTimeoutMs, rerunFiles, rerunFilesTries } = ws.config;
  for (const entry of results) {
    if (entry.result.exitCode === 0 || entry.result.timedOut) continue;
    signal?.throwIfAborted();
    entry.first = entry.result;
    const template = templateFor(rerunFiles, entry.command);
    const files = template === undefined ? [] : failedTestFiles(entry.first);
    if (template !== undefined && files.length > 0) {
      const command = targetedCommand(template, files);
      for (let attempt = 1; attempt <= rerunFilesTries; attempt++) {
        signal?.throwIfAborted();
        let run: CommandResult;
        try {
          run = await shell(command, ws.root, checkTimeoutMs, signal, env);
        } catch (error) {
          // A targeted start that throws (for example spawn E2BIG) ends the targeted runs; the whole-command rerun still decides.
          if (signal?.aborted) throw error;
          break;
        }
        if (run.timedOut) break;
        if (run.exitCode === 0) {
          entry.targeted = { files, passedOn: attempt, tries: rerunFilesTries };
          break;
        }
      }
    }
    signal?.throwIfAborted();
    entry.result = await shell(entry.command, ws.root, checkTimeoutMs, signal, env);
  }
}

function describeRun(command: string, result: CommandResult) {
  if (result.timedOut) return `${command}: timed out`;
  return `${command}: ${result.exitCode === 0 ? 'passed' : `failed (exit ${result.exitCode})`} in ${result.durationMs}ms`;
}

/** At most 10 of `files` through `evidenceLine`, joined by `, `, then ` and <M> more`. */
function listFiles(files: string[]) {
  const rest = files.length - MAX_NAMED_TESTS;
  return `${files.slice(0, MAX_NAMED_TESTS).map(file => evidenceLine(file)).join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`;
}

/** The summary line of a check: its single run, or its first failed run and the rerun that decided it.
 * A check whose `testOnlyFiles` template ran says so: when that run decided the check the line ends
 * `on the changed test files only (test-only slice): <files>`, and when it failed the whole command's line ends
 * ` (after a failed test-only run of the changed test files)`. A check whose `proseOnlyChecks` command ran says so the same
 * way: ` on a prose-only slice by its proseOnlyChecks command: <command>` when it decided the check, and
 * ` (after a failed prose-only run)` after the whole command's line when it failed. A check whose `commentOnlyChecks` command ran
 * says so likewise: ` on a comment-only slice by its commentOnlyChecks command: <command>` and ` (after a failed comment-only run)`. */
export function describeCheck(entry: CheckRun) {
  const { command, commentOnly, proseOnly, result, testOnly } = entry;
  if (testOnly?.passed) return `${describeRun(command, result)} on the changed test files only (test-only slice): ${listFiles(testOnly.files)}`;
  if (proseOnly?.passed) return `${describeRun(command, result)} on a prose-only slice by its proseOnlyChecks command: ${redact(proseOnly.command)}`;
  if (commentOnly?.passed) return `${describeRun(command, result)} on a comment-only slice by its commentOnlyChecks command: ${redact(commentOnly.command)}`;
  const fallback = testOnly !== undefined ? ' (after a failed test-only run of the changed test files)' : proseOnly !== undefined ? ' (after a failed prose-only run)' : commentOnly !== undefined ? ' (after a failed comment-only run)' : '';
  return `${describeWholeCheck(entry)}${fallback}`;
}

/**
 * The hint line of a test-only slice, or '' when neither rule holds. `testFiles` is the slice's `changedTestFiles` and
 * `testPathsOnly` is `changesOnlyTestPaths`. With `testFiles` it lists, in `results` order, each check with no
 * `testOnlyFiles` template as `<command> in <N>ms` ('' when every check has one). With only `testPathsOnly`
 * (changedTestFiles rejected the slice: a helper under a test directory next to a test file, a deleted test file or a
 * path starting with `-`, so no template ran) it lists every check and says so.
 * N is the `durationMs` of the check's first whole-command run: `first` when it was rerun, else `result`, also
 * when that run timed out.
 */
export function testOnlyHint(results: CheckRun[], testFiles: string[] | undefined, testOnlyFiles: Record<string, string>, testPathsOnly = false) {
  if (testFiles === undefined && !testPathsOnly) return '';
  const listed = results
    .filter(({ command }) => testFiles === undefined || templateFor(testOnlyFiles, command) === undefined)
    .map(({ command, first, result }) => `${command} in ${(first ?? result).durationMs}ms`);
  if (listed.length === 0) return '';
  if (testFiles === undefined) {
    return `Test-only slice: these checks ran as whole commands: ${listed.join('; ')}. The slice does not meet the testOnlyFiles rule (every changed path has a test file name, none is deleted, none starts with -), so testOnlyFiles templates do not run on it (README Configure section).`;
  }
  return `Test-only slice: these checks ran as whole commands with no testOnlyFiles template: ${listed.join('; ')}. A testOnlyFiles template for a check command in .omp/factory.json runs only the changed test files of a test-only slice (README Configure section).`;
}

function describeWholeCheck({ command, first, result, targeted }: CheckRun) {
  if (first === undefined) return describeRun(command, result);
  const targetedPart = targeted === undefined ? '' : `; failed test files passed on targeted try ${targeted.passedOn} of ${targeted.tries}: ${listFiles(targeted.files)}`;
  const firstRun = `first failed (exit ${first.exitCode}) in ${first.durationMs}ms`;
  if (result.exitCode === 0 && !result.timedOut) return `${command}: passed on rerun, flaky (${firstRun}${firstFailureNames(first)}${targetedPart})`;
  return `${describeRun(command, result)} on rerun (${firstRun}${targetedPart})`;
}

function hostLine(label: string, { cpuBusyPercent, cpus, durationMs, loadEnd, loadStart }: CommandResult) {
  return `Host (${label}): 1-minute load average ${loadStart.toFixed(2)} at start, ${loadEnd.toFixed(2)} at end, ${cpus} CPUs; host CPU busy ${cpuBusyPercent}% over ${durationMs}ms wall time`;
}

/** The Host lines of a failed check: its first run (when the check ran again) and the deciding run, as evidence of a load failure. */
export function describeHost({ first, result }: CheckRun) {
  return [...(first === undefined ? [] : [hostLine('first run', first)]), hostLine('deciding run', result)].join('\n');
}

const MAX_OUTSIDE = 20;

/**
 * The `Failed test files the slice diff does not change:` list of a failed check, or '' when it is empty: the failed test
 * files (failedTestFiles) of the check's first failed run that are not in `changed`, the slice diff's file names. A
 * printed path that is absolute and lies under `root` is compared relative to `root`; any other path as printed. At most
 * 20 files are listed, then a `- and <N> more` line.
 */
export function outsideDiffFiles({ first, result }: CheckRun, changed: ReadonlySet<string>, root: string) {
  const outside = failedTestFiles(first ?? result).filter(file => {
    const rel = isAbsolute(file) ? relative(root, file) : file;
    return !changed.has(rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? file : rel);
  });
  if (outside.length === 0) return '';
  const rest = outside.length - MAX_OUTSIDE;
  return `Failed test files the slice diff does not change:\n${outside.slice(0, MAX_OUTSIDE).map(file => `- ${redact(file)}`).join('\n')}${rest > 0 ? `\n- and ${rest} more` : ''}`;
}

/** The environment error for checks whose deciding run timed out while the host was overloaded, or undefined when none did. */
export function overloadRefusal(results: CheckRun[]): Error | undefined {
  const overloaded = results.flatMap(({ command, result }) => {
    const load = Math.max(result.loadStart, result.loadEnd);
    return result.timedOut && load / result.cpus >= OVERLOAD_LOAD_PER_CPU ? [`- ${command}: 1-minute load average ${load.toFixed(2)} on ${result.cpus} CPUs`] : [];
  });
  if (overloaded.length === 0) return undefined;
  return new Error(
    `Checks timed out while the host was overloaded:\n${overloaded.join('\n')}\nThis is an environment error from host load, not a code fault. Wait until the load falls, then call factory_checks again; when the load does not fall, call factory_pause.`,
  );
}

/** A timed-out check run whose 1-minute load average per CPU, at its start or its end, reached this is treated as an environment error from host load, not as a code fault. */
const OVERLOAD_LOAD_PER_CPU = 2;
