import type { Slice } from './run.ts';

const PLAN_COVERAGE_WARNING =
  'Warning: these whatToBuild sentences share no distinctive key word with any acceptance criterion of their slice, so a behavior they name may have no criterion. ' +
  'Give each such behavior an acceptance criterion, or leave a sentence that asks for no change as it is. The warning refuses nothing.';

const STOP_WORDS = new Set([
  'that', 'with', 'from', 'when', 'into', 'each', 'this', 'only', 'must', 'should', 'does', 'have', 'then', 'than', 'also',
  'which', 'what', 'they', 'them', 'their', 'there', 'these', 'those', 'were', 'been', 'being', 'will', 'would', 'could',
]);

/** The lowercased tokens of `text` with 4 or more characters that are not stop-list words. */
export function keyWords(text: string) {
  return new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(word => word.length >= 4 && !STOP_WORDS.has(word)));
}

/** The whatToBuild sentences of one slice that have a distinctive key word (one no other sentence of it has) and none that a criterion of the slice holds. */
function uncoveredSentences({ acceptance, whatToBuild }: Pick<Slice, 'acceptance' | 'whatToBuild'>) {
  const sentences = whatToBuild.split(/(?<=[.!?])\s+/).map(text => ({ text, words: keyWords(text) }));
  const criteria = keyWords(acceptance.join('\n'));
  return sentences.filter(sentence => {
    const distinctive = [...sentence.words].filter(word => sentences.every(other => other === sentence || !other.words.has(word)));
    return distinctive.length > 0 && distinctive.every(word => !criteria.has(word));
  });
}

/**
 * The factory_plan warning for whatToBuild sentences that may name a behavior with no acceptance criterion: the warning
 * line, then one `- Slice <id> "<title>": <sentence>` line per flagged sentence in plan and sentence order, the sentence
 * as written with its whitespace runs collapsed to one space and its leading and trailing whitespace removed. Undefined
 * when no sentence is flagged. Each slice is matched against its own criteria only. It refuses nothing.
 */
export function planCoverageWarning(slices: readonly Pick<Slice, 'acceptance' | 'id' | 'title' | 'whatToBuild'>[]) {
  const lines = slices.flatMap(slice => uncoveredSentences(slice).map(sentence => `- Slice ${slice.id} "${slice.title}": ${sentence.text.replace(/\s+/g, ' ').trim()}`));
  return lines.length === 0 ? undefined : [PLAN_COVERAGE_WARNING, ...lines].join('\n');
}
