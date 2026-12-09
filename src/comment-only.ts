/** The comment-only condition of a diff, shared by the review diff rule (`diffRule` in `src/domain-skips.ts`) and the `commentOnlyChecks` check rule (`runChecks`). */
import { loadTs } from './code-form.ts';
import { git, gitBytes } from './exec.ts';

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The text of a blob, or undefined when it holds a NUL byte or is not valid UTF-8. */
function textOf(bytes: Buffer) {
  if (bytes.includes(0)) return undefined;
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

export type BlobReader = (root: string, blob: string) => Promise<Buffer>;
export const readBlob: BlobReader = (root, blob) => gitBytes(root, 'cat-file', 'blob', blob);

/**
 * The changed files of `range` with their old and new blob ids when every file is modified in place (no added,
 * deleted, renamed, copied, mode-changed or non-regular file); undefined otherwise, and for an empty diff. Reads no blob.
 */
export async function modifiedEntries(root: string, range: string) {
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
export async function textsOf(root: string, entries: { newBlob: string; oldBlob: string; path: string }[], read: BlobReader) {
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

/** Whether `path` has a .ts, .mts or .cts name, the cheap filter of the comment-only condition: no blob is read for a diff with another path. */
export const isCommentOnlyPath = (path: string) => COMMENT_ONLY_PATH.test(path);

/**
 * The comment-only condition on the text of a diff `range` whose entries are all modified in place (`modifiedEntries`):
 * every file has a .ts, .mts or .cts name, both sides of each file parse with no syntax error and print the same code
 * without comments, and no added or removed line holds a directive comment or shebang.
 */
export async function isCommentOnlyDiff(root: string, range: string, files: { after: string; before: string; path: string }[]) {
  return files.every(file => isCommentOnlyPath(file.path)) && sameCode(files) && !(await changesDirective(root, range));
}

/**
 * Whether the whole slice diff `range` meets the comment-only condition: every changed file is modified in place (no
 * added, deleted, renamed, copied, mode-changed or non-regular file) and the text of both sides meets `isCommentOnlyDiff`
 * (both sides UTF-8 text with no NUL byte). An empty diff is not comment-only. Blobs are read through `read` only when
 * every path is .ts, .mts or .cts; a failed blob read is not comment-only.
 */
export async function isCommentOnlySlice(root: string, range: string, read: BlobReader = readBlob) {
  const entries = await modifiedEntries(root, range);
  if (entries === undefined || !entries.every(entry => isCommentOnlyPath(entry.path))) return false;
  const files = await textsOf(root, entries, read);
  return files !== undefined && (await isCommentOnlyDiff(root, range, files));
}
