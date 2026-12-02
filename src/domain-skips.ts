/**
 * Review domains the factory skips by itself: path rules decide from the changed paths (and, for one rule, the
 * changed content), diff rules from the content of the whole slice diff.
 */
import { git, gitBytes } from './exec.ts';
import { isRecordSlice } from './deferred.ts';
import type { Domain, Slice } from './run.ts';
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

/** Whether every file of `range` is modified in place and differs only in ASCII whitespace; added, deleted, renamed, mode-changed and binary files do not count. */
async function whitespaceOnly(root: string, range: string) {
  const raw = (await git(root, 'diff', '--raw', '--no-renames', '--no-ext-diff', '-z', range)).split('\0');
  let count = 0;
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const [oldMode, newMode, oldBlob, newBlob, status] = (raw[index] ?? '').slice(1).split(' ');
    if (status !== 'M' || oldMode !== newMode || !(oldMode ?? '').startsWith('100') || oldBlob === undefined || newBlob === undefined) return false;
    const [before, after] = await Promise.all([oldBlob, newBlob].map(async blob => textOf(await gitBytes(root, 'cat-file', 'blob', blob))));
    if (before === undefined || after === undefined || before.replace(ASCII_WHITESPACE, '') !== after.replace(ASCII_WHITESPACE, '')) return false;
    count += 1;
  }
  return count > 0;
}

/** Whether diff rules judge `slice`'s review: a full review of a slice that is not a Record deferred items slice and has no pending fix item and no unresolved item. */
function diffRulesApply(slice: Slice, targeted: boolean) {
  return !targeted && !isRecordSlice(slice) && slice.fixItems.length === 0 && (slice.unresolved ?? []).length === 0;
}

/**
 * Domains the whole slice diff `range` gives nothing to review. Only the first matching diff rule applies. Whitespace-only
 * diff: on a slice with no seams the testing domain is skipped. Returns none when diff rules do not apply to `slice`
 * (see `diffRulesApply`); `targeted` says the review is targeted.
 */
export async function diffSkips(root: string, range: string, slice: Slice, targeted: boolean) {
  const skips: { domain: Domain; reason: string }[] = [];
  if (!diffRulesApply(slice, targeted)) return skips;
  if (slice.seams.length === 0 && (await whitespaceOnly(root, range))) {
    skips.push({ domain: 'testing', reason: 'whitespace-only diff: every changed file differs only in ASCII whitespace (factory diff rule)' });
  }
  return skips;
}
