/**
 * Review domains the factory skips by itself: path rules decide from the changed paths (and, for one rule, the
 * changed content), diff rules from the content of the whole slice diff.
 */
import { loadTs } from './code-form.ts';
import { git, gitBytes } from './exec.ts';
import { isRecordSlice } from './deferred.ts';
import { REVIEW_DOMAINS, type Domain, type Slice } from './run.ts';
import { TEST_PATH } from './test-paths.ts';
import { changedPaths } from './targeted.ts';

/**
 * Domains a diff gives nothing to review, decided from its changed paths (and, for `contentMatches`, the changed
 * file's content at the reviewed commit). Each rule only fires when no changed file could hold that domain's subject.
 */
const PATH_SKIPS: { contentMatches?: { content: RegExp; paths: RegExp }; domain: Domain; matches: RegExp; reason: string }[] = [
  {
    // react-ts is kept for .jsx/.tsx paths and for TypeScript or JavaScript files that import React.
    contentMatches: {
      content: /(\bfrom\s*|\b(?:require|import)\s*\(\s*|\bimport\s*)['"]react(?:-dom)?(?:\/[^'"]*)?['"]/,
      paths: /\.[cm]?[jt]s$/,
    },
    domain: 'react-ts',
    matches: /\.[jt]sx$/,
    reason: 'no JSX or React file changed',
  },
  {
    domain: 'test-validity',
    matches: TEST_PATH,
    reason: 'no test file changed',
  },
  {
    domain: 'devops',
    matches:
      /(^|\/)(\.github|\.gitlab|\.circleci|\.buildkite|helm|k8s|kubernetes|terraform|deploy|infra)\/|(^|\/)(Dockerfile[^/]*|docker-compose[^/]*|compose\.ya?ml|Jenkinsfile|Makefile|Procfile|\.gitlab-ci\.yml|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|package-lock\.json|yarn\.lock|bun\.lockb?|\.npmrc|\.nvmrc|\.node-version|tsconfig[^/]*\.json|go\.mod|go\.sum|Cargo\.toml|Cargo\.lock|pyproject\.toml|requirements[^/]*\.txt|Gemfile(\.lock)?)$|(^|\/)[^/]*\.(tf|tfvars)$|(^|\/)(vite|vitest|webpack|rollup|esbuild|jest|babel|turbo|nx)\.config\.[^/]+$|(^|\/)(turbo|nx)\.json$/,
    reason: 'no CI, build, dependency, or deploy file changed',
  },
];

/** `contentOf` returns a changed file's content at the reviewed commit, or undefined for a deleted file. */
export async function pathSkips(files: string[], contentOf: (file: string) => Promise<string | undefined>) {
  const skips: { domain: Domain; reason: string }[] = [];
  for (const { contentMatches, domain, matches, reason } of PATH_SKIPS) {
    if (files.some(file => matches.test(file))) continue;
    if (contentMatches !== undefined) {
      const candidates = files.filter(file => contentMatches.paths.test(file));
      const contents = await Promise.all(candidates.map(contentOf));
      if (contents.some(content => content !== undefined && contentMatches.content.test(content))) continue;
    }
    skips.push({ domain, reason: `${reason} (factory path rule)` });
  }
  return skips;
}

/** Reads a changed file at `sha`; a file the range deletes has no content. */
export function committedContent(root: string, range: string, sha: string) {
  let present: Promise<Set<string>> | undefined;
  return async (file: string) => {
    present ??= changedPaths(root, range, '--diff-filter=d').then(files => new Set(files));
    return (await present).has(file) ? git(root, 'cat-file', 'blob', `${sha}:${file}`) : undefined;
  };
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ASCII_WHITESPACE = /[ \t\n\r\v\f]/g;

/** The text of a blob, or undefined when it holds a NUL byte or is not valid UTF-8. */
function textOf(bytes: Buffer) {
  if (bytes.includes(0)) return undefined;
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

type BlobReader = (root: string, blob: string) => Promise<Buffer>;
const readBlob: BlobReader = (root, blob) => gitBytes(root, 'cat-file', 'blob', blob);

/**
 * The changed files of `range` with their old and new blob ids when every file is modified in place (no added,
 * deleted, renamed, copied, mode-changed or non-regular file); undefined otherwise, and for an empty diff. Reads no blob.
 */
async function modifiedEntries(root: string, range: string) {
  const raw = (await git(root, 'diff', '--raw', '--no-renames', '--no-ext-diff', '-z', range)).split('\0');
  const entries: { newBlob: string; oldBlob: string; path: string }[] = [];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [oldMode, newMode, oldBlob, newBlob, status] = (raw[index] ?? '').slice(1).split(' ');
    if (status !== 'M' || oldMode !== newMode || !(oldMode ?? '').startsWith('100') || oldBlob === undefined || newBlob === undefined) return undefined;
    entries.push({ newBlob, oldBlob, path: raw[index + 1] ?? '' });
  }
  return entries.length === 0 ? undefined : entries;
}

/** The text of both sides of each entry; undefined when a side is binary or invalid UTF-8, or when a blob read fails. */
async function textsOf(root: string, entries: { newBlob: string; oldBlob: string; path: string }[], read: BlobReader) {
  try {
    const files: { after: string; before: string; path: string }[] = [];
    for (const { newBlob, oldBlob, path } of entries) {
      const [before, after] = await Promise.all([oldBlob, newBlob].map(async blob => textOf(await read(root, blob))));
      if (before === undefined || after === undefined) return undefined;
      files.push({ after, before, path });
    }
    return files;
  } catch {
    return undefined;
  }
}

/** Whether the whole slice diff `range` adds at most `limit` lines and removes at most `limit` lines. */
async function withinLines(root: string, range: string, limit: number) {
  let added = 0;
  let removed = 0;
  for (const line of (await git(root, 'diff', '--numstat', '--no-renames', '--no-ext-diff', range)).split('\n')) {
    if (line === '') continue;
    const [add, remove] = line.split('\t');
    added += Number(add);
    removed += Number(remove);
  }
  return added <= limit && removed <= limit;
}

/** Whether diff rules judge `slice`'s review: a full review of a slice that is not a Record deferred items slice and has no pending fix item and no unresolved item. */
function diffRulesApply(slice: Slice, targeted: boolean) {
  return !targeted && !isRecordSlice(slice) && slice.fixItems.length === 0 && (slice.unresolved ?? []).length === 0;
}

const COMMENT_ONLY_PATH = /\.[cm]?ts$/;
const DIRECTIVE = /@ts-|eslint-|\/\/\/\s*<|^\s*#!|\b(?:c8|istanbul|v8)\s+ignore\b|prettier-ignore|biome-ignore|@jsx/;

/** Whether any added or removed line of the diff `range`, without its leading + or -, is a directive comment or shebang. */
async function changesDirective(root: string, range: string) {
  let inHunk = false;
  for (const line of (await git(root, '-c', 'core.quotePath=false', 'diff', '-U0', '--text', '--no-textconv', '--no-color', '--no-renames', '--no-ext-diff', range)).split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    else if (line.startsWith('@@')) inHunk = true;
    else if (inHunk && (line.startsWith('+') || line.startsWith('-')) && DIRECTIVE.test(line.slice(1))) return true;
  }
  return false;
}

/** Whether every file differs only in comments and formatting: both sides parse cleanly and print the same code without comments. typescript is loaded here, on first use. */
function sameCode(files: { after: string; before: string; path: string }[]) {
  const ts = loadTs();
  const printer = ts.createPrinter({ removeComments: true });
  const printed = (path: string, source: string) => {
    if (ts.transpileModule(source, { fileName: 'source.ts', reportDiagnostics: true }).diagnostics?.length) return undefined;
    return printer.printFile(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false));
  };
  return files.every(({ after, before, path }) => {
    const old = printed(path, before);
    return old !== undefined && old === printed(path, after);
  });
}

/**
 * The diff rule that matches the whole slice diff `range`, if any, with the domains it skips and the domains it says
 * review the diff. Only the first matching rule applies, in this order. Comment-only diff: every changed file is a
 * modified .ts, .mts or .cts file whose code (the TypeScript printer output without comments) is the same on both sides,
 * with no syntax error and no changed directive comment; exactly comments and scope review it. Tiny test-only diff: every changed file is a modified test
 * file and the diff adds at most 2 and removes at most 2 lines; exactly bug and test-validity review it. Whitespace-only
 * diff: on a slice with no seams the testing domain is skipped. Matches no rule when diff rules do not apply to `slice`
 * (see `diffRulesApply`); `targeted` says the review is targeted. Blobs are read through `read` (default:
 * `git cat-file blob`) only when the raw entries are all modified in place and at least one rule's own cheap filter
 * passes (comment-only: every path is .ts, .mts or .cts; tiny test-only: every path is a test path and the diff is
 * within the line limit; whitespace-only: the slice has no seams); a failed blob read matches no rule.
 */
export async function diffRule(root: string, range: string, slice: Slice, targeted: boolean, read: BlobReader = readBlob) {
  const none = { reviewed: [] as Domain[], skips: [] as { domain: Domain; reason: string }[] };
  if (!diffRulesApply(slice, targeted)) return none;
  const entries = await modifiedEntries(root, range);
  if (entries === undefined) return none;
  const commentCandidate = entries.every(entry => COMMENT_ONLY_PATH.test(entry.path));
  const tinyCandidate = entries.every(entry => TEST_PATH.test(entry.path)) && (await withinLines(root, range, 2));
  const whitespaceCandidate = slice.seams.length === 0;
  if (!commentCandidate && !tinyCandidate && !whitespaceCandidate) return none;
  const files = await textsOf(root, entries, read);
  if (files === undefined) return none;
  if (commentCandidate && sameCode(files) && !(await changesDirective(root, range))) {
    const reviewed: Domain[] = ['comments', 'scope'];
    const reason = 'comment-only diff: only modified .ts, .mts or .cts files whose code is unchanged (factory diff rule)';
    return { reviewed, skips: REVIEW_DOMAINS.filter(domain => !reviewed.includes(domain)).map(domain => ({ domain, reason })) };
  }
  if (tinyCandidate) {
    const reviewed: Domain[] = ['bug', 'test-validity'];
    const reason = 'tiny test-only diff: only modified test files, at most 2 lines added and 2 removed (factory diff rule)';
    return { reviewed, skips: REVIEW_DOMAINS.filter(domain => !reviewed.includes(domain)).map(domain => ({ domain, reason })) };
  }
  if (whitespaceCandidate && files.every(file => file.before.replace(ASCII_WHITESPACE, '') === file.after.replace(ASCII_WHITESPACE, ''))) {
    return { ...none, skips: [{ domain: 'testing' as Domain, reason: 'whitespace-only diff: every changed file differs only in ASCII whitespace (factory diff rule)' }] };
  }
  return none;
}

/** The domains the matching diff rule skips (see `diffRule`). */
export async function diffSkips(root: string, range: string, slice: Slice, targeted: boolean) {
  return (await diffRule(root, range, slice, targeted)).skips;
}
