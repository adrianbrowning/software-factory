import { builtBy, replacesMark, type Run, type Slice } from './run.ts';

/** Numbered, so a validator can name the decision a finding conflicts with. A decision a later slice than `slice` builds is marked with that slice, and a decision `slice` itself builds ends with " Built by this slice." (after the text and the autonomous mark, before the replaces and REPLACED marks); a replaced decision and its replacer are marked, so reviewers do not ask for what a replaced decision said. */
export function renderDecisions(run: Run, slice: Slice) {
  if (run.decisions.length === 0) return 'None recorded.';
  const later = run.slices.slice(run.slices.indexOf(slice) + 1);
  return run.decisions
    .map((decision, index) => {
      const owner = later.find(item => item.ownsDecisions.includes(index + 1));
      const mark = slice.ownsDecisions.includes(index + 1)
        ? ' Built by this slice.'
        : owner === undefined
          ? ''
          : ` ${builtBy(owner, 'Built')}: this slice need not build it; report only code that contradicts it.`;
      const author = decision.author === 'autonomous' ? ' [AUTONOMOUS: made by a headless run without the user; check the code against it, it is not a waiver]' : '';
      const by = run.decisions.findIndex(item => item.supersedes?.includes(index + 1)) + 1;
      return `${index + 1}. ${decision.text}${author}${mark}${replacesMark(decision.supersedes)}${by === 0 ? '' : ` [REPLACED by decision ${by}: no longer in force; do not check the code against it or ask for what it said]`}`;
    })
    .join('\n');
}

/** True when decision `number` (1-based) is replaced by a later decision. */
function isReplaced(run: Run, number: number) {
  return run.decisions.some(item => item.supersedes?.includes(number));
}

/**
 * The acceptance lines of a slice's owned decisions: one per number in `ownsDecisions`, ascending, each ending with the
 * decision's stored text unchanged. A slice without seams, a slice with a `noTestReason` (a behavior-preserving
 * refactor), and a replaced decision get none. The testing reviewer checks each line.
 */
export function ownedDecisionLines(run: Run, slice: Slice) {
  if (slice.seams.length === 0 || slice.noTestReason !== undefined) return [];
  return [...slice.ownsDecisions]
    .sort((a, b) => a - b)
    .filter(number => !isReplaced(run, number))
    .map(number => `- [ ] Decision ${number}, built by this slice: give each case it names its own test through the seams, including each case it says a rule does not apply to (for example "does not refuse X"). The test reaches that case and asserts its outcome; a test of an exempt case goes red against the rule before the exemption is built. A case about prose is checked by review, not by a test. The decision: ${run.decisions[number - 1]?.text ?? ''}`);
}
