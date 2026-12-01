/** How a finding reads in a data file, a fix file, a carried-in ticket section and a deferred item. New items carried into a slice are records (`carriedRecords`), rendered to a section when shown; a rendered string section is the legacy form. */
import { evidence, redact } from './evidence.ts';
import { itemKey } from './deferred.ts';
import { findingLocation, findingSymbol, findingTitle } from './ledger.ts';
import { carriedHeader, carriedKeysLine, noteText } from './legacy-observations.ts';
import type { CarriedItem, CarriedRecord, Decision, Finding, Run, Slice } from './run.ts';

/**
 * A finding as a markdown section under a `heading` of the given level (`##` by default). `filed` is for a deferred item: the symbol
 * comes first and the path:line is marked as the location at filing time, since the line moves as the code changes.
 */
export function renderFinding(finding: Finding, decisions: Decision[], heading = '##', filed = false) {
  const decision = finding.decision === undefined ? '' : `\n- Breaks decision ${finding.decision}: ${redact(decisions[finding.decision - 1]?.text ?? '')}`;
  const criterion = finding.criterion === undefined ? '' : `\n- Does not meet criterion: ${redact(finding.criterion)}`;
  return `${heading} [${finding.severity}] ${finding.id}\n\n${filed ? filedLocation(finding) : `- Location: ${findingLocation(finding)}`}\n- Title: ${findingTitle(finding.title)}\n- Problem: ${evidence(finding.problem, 2_000)}\n- Fix: ${evidence(finding.fix, 2_000)}\n- Fix prompt: ${evidence(finding.fix_prompt, 2_000)}${decision}${criterion}`;
}

function filedLocation(finding: Finding) {
  const symbol = finding.symbol === undefined ? '' : `- Symbol: ${findingSymbol(finding.symbol)}\n`;
  return `${symbol}- Location at filing time: ${finding.path}${finding.line === undefined ? '' : `:${finding.line}`}`;
}

/** The note text the carry dialog shows and the carried-in ticket section stores. */
export function storedNote(note: string) {
  return noteText(redact(note));
}

/** The records for `observations` of `review` (green unless it is a red review's) and an optional note, the note first: the stored form of carried items. The note is redacted. */
export function carriedRecords(review: { id: string }, slice: Pick<Slice, 'id' | 'title'>, observations: Finding[], note?: string, green = true): CarriedRecord[] {
  const base = { green, review: review.id, sliceId: slice.id, sliceTitle: slice.title };
  return [
    ...(note === undefined ? [] : [{ ...base, kind: 'note' as const, note: redact(note) }]),
    ...observations.map(finding => ({ ...base, finding, kind: 'observation' as const })),
  ];
}

/** The ticket section of a carried record, the one render: the header, the rendered observation (`####`) or the note, and a keys line with the observation's one ledger key (`(none)` for a note), which a legacy reader of the section takes its keys from. */
export function renderCarriedRecord(record: CarriedRecord, decisions: Decision[]) {
  const header = carriedHeader(record.review, { id: record.sliceId, title: record.sliceTitle }, record.green);
  return record.kind === 'note'
    ? `${header}\n\n${noteText(record.note)}\n\n${carriedKeysLine([])}`
    : `${header}\n\n${renderFinding(record.finding, decisions, '####')}\n\n${carriedKeysLine([itemKey(record.review, record.finding.id)])}`;
}

/** A carried item as ticket text: a record rendered by `renderCarriedRecord`; a legacy string section as it is. */
export function renderCarriedItem(item: CarriedItem, decisions: Decision[]) {
  // LEGACY-STATE(carried-sections): a string item is a rendered section (from a state file saved before records, or an end-queue section factory_follow_up moved in), shown verbatim.
  return typeof item === 'string' ? item : renderCarriedRecord(item, decisions);
}

/** The same items as `carriedRecords`, rendered to section strings, for the end queue (`waiting`), which stores strings. A slice's `carried` list stores records; a string there is either the legacy form or an end-queue section that factory_follow_up moved into the slice. */
export function carriedSections(run: Run, review: { id: string }, slice: Pick<Slice, 'id' | 'title'>, observations: Finding[], note?: string, green = true) {
  return carriedRecords(review, slice, observations, note, green).map(record => renderCarriedRecord(record, run.decisions));
}
