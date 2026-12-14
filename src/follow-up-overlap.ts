/**
 * What factory_follow_up reports about the done slices before the follow-up slice is added: the file-level overlap
 * between the carried items waiting on the run and the done slices they came from, because a later factory_reopen of
 * that slice can conflict when the follow-up slice restacks onto it; and the Markdown files done slices changed with key
 * words of the follow-up's whatToBuild that no acceptance criterion names, because a copy of the rule may be left unchanged.
 */
import { basename } from 'node:path';
import { git } from './exec.ts';
import { carriedItemKeys } from './legacy-observations.ts';
import { keyWords } from './plan-coverage.ts';
import type { Run, SliceInput } from './run.ts';

const DOC_COPIES_WARNING =
  'Warning: done slices of the run changed these Markdown files with key words of this slice\'s whatToBuild, and no acceptance criterion names them, ' +
  'so a copy of the rule this slice changes may be left unchanged. Name each copy in an acceptance criterion, or say why it stays unchanged. The warning refuses nothing.';

/** Whether `place` is `path`, or `path:<line>`. Line numbers are not compared. */
function isPlace(place: string, path: string) {
  return place === path || (place.startsWith(`${path}:`) && /^\d+$/.test(place.slice(path.length + 1)));
}

/** Whether a ledger location (`<place>`, or `<symbol> (<place>)`) points at `path`. */
function pointsAt(location: string, path: string) {
  if (isPlace(location, path)) return true;
  if (!location.endsWith(')')) return false;
  for (let at = location.indexOf(' ('); at !== -1; at = location.indexOf(' (', at + 1)) {
    if (isPlace(location.slice(at + 2, -1), path)) return true;
  }
  return false;
}

/**
 * The block `Overlap with done slices (file-level):` with one line per waiting carried item (a record; a string is the legacy rendered section) whose ledger observation
 * points at a file that the observation's own done slice changed in its own commits (`git diff --name-only
 * <parentBranch>..<branch>`); `''` when no item overlaps. Items without keys (notes) and keys not in the ledger never overlap.
 */
export async function followUpOverlap(root: string, run: Run) {
  const changed = new Map<string, string[]>();
  const lines: string[] = [];
  for (const item of run.waiting) {
    for (const key of carriedItemKeys(item) ?? []) {
      const entry = run.observations.find(candidate => candidate.key === key);
      const slice = run.slices.find(candidate => candidate.id === entry?.slice && candidate.status === 'done');
      if (entry === undefined || slice === undefined) continue;
      if (!changed.has(slice.id)) {
        const out = await git(root, 'diff', '--name-only', '-z', `${slice.parentBranch}..${slice.branch}`);
        changed.set(slice.id, out.split('\0').filter(Boolean));
      }
      const path = changed.get(slice.id)?.find(candidate => pointsAt(entry.location, candidate));
      if (path !== undefined) {
        lines.push(`- ${key} (${path}): slice ${slice.id} "${slice.title}" changed this file; a factory_reopen of slice ${slice.id} that changes the same lines conflicts when this slice restacks onto it.`);
      }
    }
  }
  return lines.length === 0 ? '' : `Overlap with done slices (file-level):\n${lines.join('\n')}`;
}

/** The lines a unified diff adds, without the `+` and without the file headers before the first hunk. */
function addedLines(diff: string) {
  const hunks = diff.indexOf('\n@@');
  if (hunks === -1) return [];
  return diff.slice(hunks + 1).split('\n').filter(text => text.startsWith('+')).map(text => text.slice(1));
}

/**
 * The doc-copy warning line, then one `- <path>: slice <id> "<title>" added lines with the key words <w1>, <w2>, ...`
 * line per (done slice, `.md` file) pair, done slices in run order and paths in `git diff --name-only` order, where the
 * lines the slice's own commits add to the file (`git diff <parentBranch>..<branch> -- <path>`, run with colour, external
 * diff tools, textconv drivers and pathspec magic off so the user's git config cannot change its format) share at least 3
 * distinct key words (keyWords) with `proposed.whatToBuild`, listed alphabetically, and no acceptance criterion holds the
 * path or its base name. `''` when no pair is listed. It refuses nothing.
 */
export async function followUpDocCopies(root: string, run: Run, proposed: Pick<SliceInput, 'acceptance' | 'whatToBuild'>) {
  const wanted = keyWords(proposed.whatToBuild);
  const lines: string[] = [];
  for (const slice of run.slices.filter(candidate => candidate.status === 'done')) {
    const range = `${slice.parentBranch}..${slice.branch}`;
    const paths = (await git(root, 'diff', '--name-only', '-z', range)).split('\0').filter(path => path.endsWith('.md') && !proposed.acceptance.some(criterion => criterion.includes(path) || criterion.includes(basename(path))));
    for (const path of paths) {
      const words = [...keyWords(addedLines(await git(root, '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', range, '--', path)).join('\n'))].filter(word => wanted.has(word)).sort();
      if (words.length >= 3) lines.push(`- ${path}: slice ${slice.id} "${slice.title}" added lines with the key words ${words.join(', ')}`);
    }
  }
  return lines.length === 0 ? '' : [DOC_COPIES_WARNING, ...lines].join('\n');
}
