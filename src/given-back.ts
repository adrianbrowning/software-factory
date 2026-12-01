/** Fix rounds that red factory_checks runs counted and a pass on the same commit gives back. */
import type { Slice, Run } from './run.ts';
import { activeSlice, addEvent } from './run.ts';

/** The fix files that red checks runs on one commit wrote: counted rounds, plus each stalled one (a state saved before `files` has at most one stalled file). */
function redChecksFiles(red: Slice['redChecks']) {
  return red === undefined ? 0 : (red.files ?? red.rounds + (red.stalled ? 1 : 0));
}

/** Records a red checks run on `sha`: the slice's redChecks counts it, or marks it `stalled` when the round was not counted. A run on another commit starts the count over. */
export function markRedChecks(slice: Slice, sha: string, stalled: boolean) {
  const same = slice.redChecks?.sha === sha ? slice.redChecks : undefined;
  const before = same?.rounds ?? 0;
  const files = redChecksFiles(same) + 1;
  slice.redChecks = stalled ? { files, rounds: before, sha, stalled: true } : { files, rounds: before + 1, sha };
}

/**
 * Called when checks pass on `sha`: removes the check and tree fix items of every red checks run on `sha` (also an
 * uncounted stalled one), which the pass resolves; when those runs counted rounds, gives them back too (fixRounds goes
 * down by their count, a `fix-rounds-given-back` event records it). fixFiles does not go down. Returns the count of
 * rounds given back, 0 when none.
 */
export function giveBackRounds(run: Run, slice: Slice, sha: string) {
  const red = slice.redChecks?.sha === sha ? slice.redChecks : undefined;
  if (red === undefined) return 0;
  const files = redChecksFiles(red);
  slice.fixItems = slice.fixItems.filter(item => !(item.round > slice.fixFiles - files && /^(check|tree)-f\d/.test(item.id)));
  if (red.rounds === 0) return 0;
  slice.fixRounds = Math.max(0, slice.fixRounds - red.rounds);
  addEvent(run, 'fix-rounds-given-back', `${red.rounds} on ${sha.slice(0, 12)}`, slice);
  return red.rounds;
}

/**
 * True when every fix item of the slice's latest fix round (the items whose round equals `fixFiles`) is a check or
 * tree item, so a red factory_checks run stalled it. A headless resume reruns the checks of such a stall.
 */
export function stalledOnRedChecks(slice: Slice) {
  const latest = slice.fixItems.filter(item => item.round === slice.fixFiles);
  return latest.length > 0 && latest.every(item => /^(check|tree)-f\d/.test(item.id));
}

/**
 * For a headless run whose active slice a red factory_checks run stalled: clears the stall without raising the budget or
 * counting a round, moves the slice to `checks` on its current commit, and returns true. Otherwise changes nothing and returns false.
 */
export function rerunChecksAfterStall(run: Run) {
  const slice = activeSlice(run);
  if (run.mode !== 'headless' || slice === undefined || !slice.stalled || !stalledOnRedChecks(slice)) return false;
  slice.stalled = false;
  slice.phase = 'checks';
  run.status = 'running';
  addEvent(run, 'stall-rerun-checks', `fix budget of ${slice.roundLimit} rounds unchanged; checks run again on the current commit`, slice);
  return true;
}
