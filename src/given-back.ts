/** Fix rounds that red factory_checks runs counted and a pass on the same commit gives back. */
import type { Slice, Run } from './run.ts';
import { activeSlice, addEvent } from './run.ts';

/** Records a red checks run on `sha`: the slice's redChecks counts it, or marks it `stalled` when the round was not counted. A run on another commit starts the count over. */
export function markRedChecks(slice: Slice, sha: string, stalled: boolean) {
  const before = slice.redChecks?.sha === sha ? slice.redChecks.rounds : 0;
  slice.redChecks = stalled ? { rounds: before, sha, stalled: true } : { rounds: before + 1, sha };
}

/**
 * Called when checks pass on `sha`: when red checks runs on `sha` counted rounds, gives them back (fixRounds goes down
 * by their count, a `fix-rounds-given-back` event records it) and removes their check and tree fix items, which the
 * pass resolves. fixFiles does not go down. Returns the count given back, 0 when none.
 */
export function giveBackRounds(run: Run, slice: Slice, sha: string) {
  const rounds = slice.redChecks?.sha === sha ? slice.redChecks.rounds : 0;
  if (rounds === 0) return 0;
  slice.fixRounds = Math.max(0, slice.fixRounds - rounds);
  slice.fixItems = slice.fixItems.filter(item => !(item.round > slice.fixFiles - rounds && /^(check|tree)-f\d/.test(item.id)));
  addEvent(run, 'fix-rounds-given-back', `${rounds} on ${sha.slice(0, 12)}`, slice);
  return rounds;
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
