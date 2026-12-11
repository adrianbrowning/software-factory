/**
 * The review lifecycle of the active slice: checks, the multi-domain review and its validation, the green review, and
 * completing the slice.
 */
import { readFileSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { z } from 'zod';
import { REVIEW_ADVISOR_SECTION } from './advisor-note.ts';
import { type CheckRun, writeFirstAttemptLogs } from './check-log.ts';
import { changedTestFiles, changesOnlyTestPaths, describeCheck, describeHost, isProseOnlySlice, outsideDiffFiles, overloadRefusal, rerunFailedChecks, runFirstCheck, testOnlyHint } from './check-rerun.ts';
import { isCommentOnlySlice } from './comment-only.ts';
import { giveBackRounds, markRedChecks } from './given-back.ts';
import { evidence, redact } from './evidence.ts';
import { deferItems, draftOf, isRecordSlice, itemKey } from './deferred.ts';
import { CARRIED_HERE, renderKnownObservations } from './ledger.ts';
import { git } from './exec.ts';
import {
  activeSlice,
  addEvent,
  builtBy,
  replacesMark,
  clearFullGreen,
  clearGreen,
  discardReview,
  dropPass,
  greenCommit,
  outdatedGreenCount,
  isActiveAutonomous, isAutonomous,
  OBSERVATION_CATEGORIES,
  type Decision,
  type Domain,
  type Finding,
  findingListSchema,
  type FixItem,
  type FixVerdict,
  fixVerdictSchema,
  Invalidated,
  REQUIRED_REVIEW_DOMAINS,
  REVIEW_DOMAINS,
  reviewDir,
  runDir,
  reviewDomains,
  reviewPaths,
  type Run,
  SEVERITIES,
  skippedDomainsSchema,
  sliceIdSchema,
  needsFullReview,
  type Slice,
  requireActive,
  standingChecks,
  type Workspace,
  writeAtomic,
} from './run.ts';
import { renderFinding } from './finding-text.ts';
import { domainFile, escalatedDecision, findingRecord, keptFindings, readRecorded, recordedFindings, sha256, targetingAfter, type Validation, validationFile, validationSchema } from './review-record.ts';
import { fixAfterGreen } from './observations.ts';
import { collectObservations, placeDefaults } from './place.ts';
import { committedContent, diffRule, diffSkips, pathSkips } from './domain-skips.ts';
import { changedLines, changedPaths, refusedObservations, renderChangedLines, targetedReview } from './targeted.ts';
import { pairedDocsSection } from './paired-docs.ts';
import { clearReport, remapReportShas, reportListsCommit, storedBehaviors, storedReport, unaccountedFixItems } from './report.ts';
import { head, ownCommits, porcelain, requireOnBranchClean, snapshot, switchCheckout } from './repo.ts';
import {
  type FixRecord,
  pauseRun,
  renderTicket,
  requestFix,
  restartSlice,
  settle,
  UNTRUSTED_NOTE,
  writeTicket,
} from './workflow.ts';

/** One decision for factory_decide: its text, or its text with the id of the pending or active slice that builds it and the numbers of the earlier decisions it replaces. */
export const decisionInputSchema = z.union([
  z.string().min(1),
  z.object({
    slice: sliceIdSchema.optional().describe('Id of the pending or active slice that builds this decision, for example "03"'),
    supersedes: z.array(z.number().int()).min(1).optional().describe('Numbers of the earlier decisions this decision replaces'),
    text: z.string().min(1),
  }),
]);

/** The decisions as text, each with its builder slice and replaced numbers, if any. Throws for an empty list, an unknown or done slice, and a supersedes number not recorded before this call, already replaced, or named twice. Does not change the run. */
export function planDecisions(run: Run, decisions: unknown) {
  const replaced = new Set(run.decisions.flatMap(decision => decision.supersedes ?? []));
  const named = new Set<number>();
  return z.array(decisionInputSchema).min(1).parse(decisions).map(input => {
    const decision: { slice?: string | undefined; supersedes?: number[] | undefined; text: string } = typeof input === 'string' ? { text: input } : input;
    for (const number of decision.supersedes ?? []) {
      if (number < 1 || number > run.decisions.length) throw new Error(`supersedes: decision ${number} is not a decision recorded before this call (${run.decisions.length} recorded).`);
      if (replaced.has(number)) throw new Error(`supersedes: decision ${number} is already replaced by an earlier decision.`);
      if (named.has(number)) throw new Error(`supersedes: decision ${number} is named twice in this call.`);
      named.add(number);
    }
    const owner = decision.slice === undefined ? undefined : run.slices.find(slice => slice.id === decision.slice);
    if (decision.slice !== undefined && owner === undefined) throw new Error(`No slice ${decision.slice}. Slices: ${run.slices.map(slice => slice.id).join(', ') || 'none'}.`);
    if (owner?.status === 'done') throw new Error(`Slice ${owner.id} is done; a decision names a pending or active slice to build it.`);
    return { owner, supersedes: decision.supersedes, text: decision.text };
  });
}

/**
 * Records decisions for the run (accepted tradeoffs, out-of-scope work) so every later ticket and review
 * data file carries them. A user's decision has author `user`; a headless run records its own as `autonomous`.
 * A decision item may carry `supersedes`, the numbers of earlier decisions it replaces; tickets and review data mark
 * those as replaced (no longer in force), and reviewers do not check the code against them or ask for what they said.
 * Reviewers check the code against the decisions in force (not replaced ones): they report code that breaks a decision, and do not re-raise a tradeoff
 * the user accepted. An autonomous decision is checked, not a waiver. A decision that names a slice belongs to it: slices before it
 * mark the decision as built later. An open review of the active slice froze the older decisions,
 * so it is discarded and `discarded` names it; a green review did not see them either, so the slice goes back to
 * review on its green commit. Either way the slice keeps its checks.
 */
export function recordDecisions(ws: Workspace, run: Run, decisions: unknown) {
  const added = planDecisions(run, decisions);
  for (const { owner, supersedes, text } of added) {
    run.decisions.push({ author: run.mode === 'headless' ? 'autonomous' : 'user', text, ...(supersedes === undefined ? {} : { supersedes }) });
    owner?.ownsDecisions.push(run.decisions.length);
  }
  for (const slice of run.slices.filter(candidate => candidate.status !== 'done')) writeTicket(ws, run, slice);
  addEvent(run, 'decision', added.map(({ owner, supersedes, text }) => `${text}${owner === undefined ? '' : ` (${builtBy(owner)})`}${replacesMark(supersedes)}`).join('; '));
  const active = activeSlice(run);
  if (active === undefined) return { decisions: run.decisions, discarded: undefined };
  const discarded = discardReview(run, active, 'decisions recorded during review');
  if (outdatedGreenCount(run, active) !== undefined) reopenReview(run, active);
  return { decisions: run.decisions, discarded };
}

/** Sends a green slice back to review on its green commit for `reason` (default: decisions newer than the review; startReview also uses it for a full review after a targeted green); its checks, which passed on that commit, stand. */
function reopenReview(run: Run, slice: Slice, reason = 'decisions recorded after the green review') {
  slice.phase = 'review';
  clearGreen(slice);
  addEvent(run, 'review-invalidated', reason, slice);
}

/** The shell's own diagnostic for a command it cannot find (bash and dash wording). */
const COMMAND_NOT_FOUND = /^[\w./-]*sh(?:: line \d+)?: (?:\d+: )?(\S+): (?:command )?not found$/m;

/**
 * Commits on the slice branch past its parent that a branch or remote outside this run also holds: work pulled in
 * from elsewhere (a merge, rebase, or fast-forward onto another stack) instead of written for this slice.
 */
async function foreignCommits(ws: Workspace, run: Run, slice: Slice, own: string[]) {
  const runBranches = `${ws.config.branchPrefix}/${run.feature}/*`;
  const unique = new Set(
    (
      await git(ws.root, 'rev-list', 'HEAD', '--not', slice.parentBranch, `--exclude=${runBranches}`, '--branches', `--exclude=*/${runBranches}`, '--remotes')
    )
      .split('\n')
      .filter(Boolean),
  );
  return own.filter(sha => !unique.has(sha));
}

/** A check run whose wall clock and monotonic clock disagree by more than this saw a host sleep or clock change. */
const CLOCK_JUMP_MS = 30_000;

export async function runChecks(ws: Workspace, run: Run, signal?: AbortSignal) {
  const slice = requireActive(run);
  const sha = await requireOnBranchClean(ws.root, slice, 'Checks run on committed work only');
  // Read before a failed check writes the next fix file, so it names the ids of the fix file that was checked.
  const unaccounted = unaccountedFixItems(ws, run, slice);
  // Read before the refusals, so a stop report submitted before any commit still reaches the orchestrator.
  const report = storedReport(ws, run, slice);
  const own = await ownCommits(ws, slice);
  const foreign = await foreignCommits(ws, run, slice, own.map(commit => commit.sha));
  if (foreign.length > 0) {
    const listed = await git(ws.root, 'log', '--oneline', '--no-walk', ...foreign.slice(0, 20));
    throw new Error(
      `Slice ${slice.id} holds ${foreign.length} commits from other branches, so its review would include work outside the slice:\n${listed.trim()}\nReset the branch to its own commits on ${slice.parentBranch}. If the slice needs that work, ask the user: a run that builds on another branch starts with factory_start baseRef set to it.\n${report}`,
    );
  }
  const commits = own.map(commit => commit.oneline).join('\n');
  if (own.length === 0) throw new Error(`Slice ${slice.id} has no commits past ${slice.parentBranch}. The implementer must commit the slice work first.\n${report}`);
  // A fix round's commits (past the fix file's commit) must all be in the stored report, so the orchestrator reads a report that matches the work.
  // This also holds in phase 'checks' with fixFromSha set, which resume produces and which dropPass(slice, 'checks') after an invalidated fix round also produces, because only restartSlice clears fixFromSha.
  if ((slice.phase === 'fix' || slice.phase === 'checks') && slice.fixFromSha !== undefined) {
    const roundShas = new Set((await git(ws.root, 'rev-list', `${slice.fixFromSha}..HEAD`)).split('\n').filter(Boolean));
    const unlisted = own.filter(commit => roundShas.has(commit.sha) && !reportListsCommit(ws, run, slice, commit.sha));
    if (unlisted.length > 0) {
      throw new Error(
        `Slice ${slice.id} has ${unlisted.length} commits from this fix round that its implementer report does not list:\n${unlisted.map(commit => commit.oneline).join('\n')}\nMessage the implementer (agent://<id>) to resubmit its report with factory_implementer_report, listing every commit, then call factory_checks again. This is not a fix round.\n${report}`,
      );
    }
  }
  // `sha` is HEAD from the guard above; the log and rev-list reads in between do not move it.
  // A fix round that ends on the commit its fix file described: the implementer changed nothing.
  const unchanged = slice.phase === 'fix' && slice.fixFromSha === sha;
  // Checks that still stand on this commit are not run again. A new commit no longer matches the checked commit, and
  // a fix round (factory_reopen included) or restartSlice (a restack, or a reopen that sends the active slice back to
  // pending) clears it, so every check runs; a review reopened for newer decisions (reopenReview) or a resume on the
  // same commit keeps its checks.
  const stored = standingChecks(slice, sha);
  if (stored !== undefined) return { commits, hint: '', report, unaccounted, unchanged, ...(await passChecks(ws, run, slice, sha, stored.results, true, stored.firstAttemptLogs)) };
  const results: CheckRun[] = [];
  const checkPath = [...ws.config.checkPath, process.env.PATH ?? ''].join(delimiter);
  const env = { ...process.env, PATH: checkPath };
  // A test-only slice (every changed path is a test file by name) runs a check's `testOnlyFiles` template on those files first,
  // and gets the hint for checks with no template. The call runs even when `testOnlyFiles` is unset, since the hint then lists every check.
  const testFiles = await changedTestFiles(ws.root, slice.parentBranch);
  // The hint also covers a slice of test paths with a test file that changedTestFiles rejects (a helper under test/ next to a test file, a deleted test file, a path starting with `-`), where no template runs.
  const testPathsOnly = testFiles === undefined && await changesOnlyTestPaths(ws.root, slice.parentBranch);
  // A prose-only slice (every changed path is a root-level .md file or a lowercase .md file under a `proseOnlyDirs` directory, case-sensitive) runs a check's `proseOnlyChecks` command first; the diff is read only when that key is set.
  const proseSlice = testFiles === undefined && Object.keys(ws.config.proseOnlyChecks).length > 0 && await isProseOnlySlice(ws.root, slice.parentBranch, ws.config.proseOnlyDirs);
  // A comment-only slice (see `isCommentOnlySlice`) runs a check's `commentOnlyChecks` command first, unless the test-only rules apply (a test-only slice or the test-only hint); the diff is read only when that key is set.
  const commentSlice = testFiles === undefined && !testPathsOnly && Object.keys(ws.config.commentOnlyChecks).length > 0 && await isCommentOnlySlice(ws.root, `${slice.parentBranch}...HEAD`);
  for (const command of run.checks) {
    signal?.throwIfAborted();
    results.push(await runFirstCheck(ws, command, testFiles, env, signal, undefined, proseSlice, commentSlice));
  }
  signal?.throwIfAborted();
  // A shell that cannot find a command exits 127 and prints `sh: <cmd>: command not found` (dash: `sh: 1: <cmd>: not
  // found`). A wrapper such as a package manager can print the shell's line and exit with another code. Either way a
  // command is missing from the environment (PATH, or an uninstalled dependency), which a code fix cannot change.
  // A test-only, prose-only or comment-only run that exited 0 in time decided its check as passed, so its stderr is not scanned.
  const missing = results.filter(
    ({ commentOnly, proseOnly, result, testOnly }) => testOnly?.passed !== true && proseOnly?.passed !== true && commentOnly?.passed !== true && !result.timedOut && (result.exitCode === 127 || COMMAND_NOT_FOUND.test(result.stderr)),
  );
  if (missing.length > 0) {
    const listed = missing.map(({ command, result }) => `- ${command}:\n${evidence(result.stderr, 500)}`).join('\n');
    const first = missing[0];
    const tool = first?.result.stderr.match(COMMAND_NOT_FOUND)?.[1] ?? first?.command.split(/\s+/)[0] ?? '<tool>';
    const wrapped = missing.some(({ result }) => result.exitCode !== 127);
    const dependency = wrapped
      ? ` When the missing command is a project dependency (a binary that package scripts call), install the dependencies instead (for example \`pnpm install\`); if the dependency is not declared, ask the user.`
      : '';
    throw new Error(
      `Checks could not find a command:\n${listed}\nPATH used: ${checkPath}\nThis is an environment error, not a code fault. When the command is a tool installed on the user's machine, add the directory that holds it (find it with \`command -v ${tool}\` in the user's terminal) to "checkPath" in .omp/factory.json.${dependency} Then call factory_checks again.`,
    );
  }
  // A check that timed out on a host at or above the overload threshold is treated as an environment error and refused with no fix round. Checked before any rerun runs.
  const earlyOverload = overloadRefusal(results);
  if (earlyOverload) throw earlyOverload;
  // Each failed check (not a timeout: a rerun could cost another full timeout) runs once more as a whole command, and that run decides it. A check with a `rerunFiles` template whose output names failed test files first reruns only those files (up to `rerunFilesTries` times); when one of those runs passes, the whole-command run follows and is the only further run. When none passes, or no template or file applies, one whole-command rerun decides.
  await rerunFailedChecks(ws, results, env, signal);
  signal?.throwIfAborted();
  // A rerun that decides a check can time out on an overloaded host too.
  const lateOverload = overloadRefusal(results);
  if (lateOverload) throw lateOverload;
  // A host sleep or clock change during the run that decides a failed check makes that failure unreliable, and a code fix cannot change it.
  const jumped = results.filter(({ result }) => (result.exitCode !== 0 || result.timedOut) && result.clockJumpMs > CLOCK_JUMP_MS);
  if (jumped.length > 0) {
    const listed = jumped.map(({ command, result }) => `- ${command}: clockJumpMs ${result.clockJumpMs}`).join('\n');
    throw new Error(
      `Checks ended failed while the host clock jumped:\n${listed}\nThis is an environment error from a host sleep or a clock change during the check, not a code fault. Then call factory_checks again.`,
    );
  }
  const dirty = (await porcelain(ws.root)).trim();
  const failed = results.filter(({ result }) => result.exitCode !== 0 || result.timedOut);
  const summary = results.map(describeCheck);
  // Shown in the factory_checks reply only: never in an event, the stored results or the fix file.
  const hint = testOnlyHint(results, testFiles, ws.config.testOnlyFiles, testPathsOnly);
  if (failed.length === 0 && dirty === '') {
    // Written after the porcelain read above, so the log files never count as a change the checks made to the working tree.
    const logs = writeFirstAttemptLogs(ws, run, slice, results);
    const pass = await passChecks(ws, run, slice, sha, summary, false, logs);
    return { commits, hint, report, unaccounted: unaccountedFixItems(ws, run, slice), unchanged, ...pass };
  }

  const changed = new Set((await git(ws.root, 'diff', '--name-only', '-z', `${slice.parentBranch}...HEAD`)).split('\0').filter(Boolean));
  const outside = failed.map(entry => ({ command: entry.command, list: outsideDiffFiles(entry, changed, ws.root) }));
  const records: FixRecord[] = failed.map((entry, index) => {
    const { result } = entry;
    const described = describeCheck(entry);
    const list = outside[index]?.list ?? '';
    const section = `## ${described}\n\n${describeHost(entry)}\n\n${list === '' ? '' : `${list}\n\n`}### stdout\n\n\`\`\`\n${evidence(result.stdout)}\n\`\`\`\n\n### stderr\n\n\`\`\`\n${evidence(result.stderr)}\n\`\`\``;
    return { item: { kind: 'check', summary: described }, section };
  });
  if (dirty !== '') {
    records.push({
      item: { kind: 'tree', summary: 'Checks changed the working tree' },
      section: `## Checks changed the working tree\n\nCommit or revert these files:\n\n\`\`\`\n${evidence(dirty, 2_000)}\n\`\`\``,
    });
  }
  addEvent(
    run,
    'checks-fail',
    [...failed.map(({ command }) => command), ...(dirty === '' ? [] : ['working tree changed'])].join('; '),
    slice,
  );
  const host = failed.map(entry => `- ${entry.command}\n${describeHost(entry)}`).join('\n');
  const outsideText = outside.filter(({ list }) => list !== '').map(({ command, list }) => `- ${command}\n${list}`).join('\n');
  // A headless slice with 2 or more rounds keeps its last round for review findings.
  const fix = requestFix(ws, run, slice, sha, records, true, run.mode === 'headless' && slice.roundLimit >= 2);
  markRedChecks(slice, sha, fix.stalled);
  return { commits, hint, host, outside: outsideText, passed: false as const, report, sha, summary, unaccounted, unchanged, ...fix };
}

/** Moves the slice to review with check `results` passed on `sha`. `reused` marks stored results that stand, when no check ran. */
async function passChecks(ws: Workspace, run: Run, slice: Slice, sha: string, results: string[], reused: boolean, logs: string[] = []) {
  dropPass(slice, 'review');
  const givenBack = reused ? 0 : giveBackRounds(run, slice, sha);
  slice.redChecks = undefined;
  slice.checked = { ...(logs.length === 0 ? {} : { firstAttemptLogs: logs }), results, sha };
  addEvent(run, 'checks-pass', `${reused ? `reused from ${sha}: ` : ''}${results.join('; ')}`, slice);
  // The orchestrator picks the review domains from these changed files and the path skips startReview applies.
  const range = `${slice.parentBranch}...HEAD`;
  const changed = (await git(ws.root, 'diff', '--stat', range)).trimEnd();
  const diffSkipped = await diffSkips(ws.root, range, slice, slice.targeting !== undefined);
  const pathSkipped = (await pathSkips(await changedPaths(ws.root, range), committedContent(ws.root, range, sha))).filter(entry => !diffSkipped.some(skip => skip.domain === entry.domain));
  return { changed, diffSkipped, firstAttemptLogs: logs.map(log => join(runDir(ws, run.feature), log)), givenBack, passed: true as const, pathSkipped, reused, sha, summary: results };
}

/**
 * The data file section of a full review that follows a targeted green review of the same commit: the review it
 * follows and the domains it leaves out because that review ran them.
 */
function fullAfterTargetedSection(targetedGreen: { id: string } | undefined, skipped: { domain: Domain; reason: string }[]) {
  if (targetedGreen === undefined) return '';
  const left = skipped.filter(entry => entry.reason.startsWith(`Ran in targeted green review ${targetedGreen.id} `)).map(entry => entry.domain);
  return `## LIMITED FULL REVIEW\n\nThis full review follows targeted green review ${targetedGreen.id} on this commit. It leaves out the domains that review already ran: ${left.join(', ') || 'none'}.\n\n`;
}

/**
 * Opens a review of the slice diff. Domains the changed paths rule out are skipped by the factory unless `keep`
 * names them. The factory also skips domains by diff rules, decided from the content of the whole slice diff
 * (a whitespace-only diff of a slice with no seams skips testing; a tiny test-only diff skips every domain but bug and
 * test-validity; a comment-only TypeScript diff skips every domain but comments and scope; when several match, the first
 * of comment-only, tiny test-only, whitespace-only applies; `skip` cannot drop the domains a rule reviews); `keep` reviews such a domain after all, and the
 * `factory_checks` reply names them on its `Diff rules skip` line. Diff rules apply only to a full review of a slice
 * that is not a Record deferred items slice and has no pending fix item and no unresolved item. `skip` leaves out
 * further domains the diff gives nothing to review, each with a reason. The required
 * domains always run unless a diff rule drops them, except in the full review after a targeted green review of the same commit: it leaves out
 * every domain that review ran, required ones included, and when none is left opens no review (the reply has
 * `standing: true`, `fullGreen` is set and the targeted green review stands as the full review; no domain is left
 * when each ran in that review or was skipped by path rules, diff rules or the orchestrator). That limit holds only after a
 * targeted review recorded green with no unresolved items and no pending fix items; after one accepted unresolved,
 * or while a fix item is pending, every domain runs.
 */
export async function startReview(ws: Workspace, run: Run, skip: unknown = [], keep: unknown = []) {
  const slice = requireActive(run);
  // factory_decide reopens a green review that newer decisions outdate; only a state file written before it did is
  // still ready here.
  const outdated = outdatedGreenCount(run, slice) !== undefined;
  // A targeted green review allows a full review of the same commit; its checks stand.
  const fullAfterTargeted = !outdated && slice.phase === 'ready' && slice.green?.targeted === true;
  if (!outdated && !fullAfterTargeted && (slice.phase !== 'review' || slice.checked === undefined)) throw new Error('Checks must pass first: call factory_checks.');
  const guarded = await requireOnBranchClean(ws.root, slice, 'Review needs committed work');
  if (outdated) reopenReview(run, slice);
  // A targeted review accepted unresolved keeps blocking findings on record (slice.unresolved) that only a full review of every domain can re-check, so it limits nothing. A pending fix item (slice.fixItems) needs the scope reviewer's verdict, which a limited review would skip when the targeted green ran scope, so that review runs every domain too.
  const targetedGreen = fullAfterTargeted && (slice.unresolved ?? []).length === 0 && slice.fixItems.length === 0 ? slice.review : undefined;
  const targeting = fullAfterTargeted ? undefined : slice.targeting;
  const checked = slice.checked;
  if (checked === undefined || guarded !== checked.sha) {
    dropPass(slice, 'checks');
    throw new Invalidated('HEAD moved after checks passed. Call factory_checks again.');
  }
  // The orchestrator's skip and keep lists apply only to a full review: the factory picks the domains of a targeted one.
  const chosen = targeting === undefined ? skippedDomainsSchema.parse(skip) : [];
  const kept = targeting === undefined ? z.array(z.enum(REVIEW_DOMAINS)).parse(keep) : [];
  const skippedNames = chosen.map(entry => entry.domain);
  const record = isRecordSlice(slice);
  // A Record slice's light review is exactly bug, scope and comments: its seams (a resliced child may carry some) do not bring testing back, and none of the three can be skipped.
  const required: Domain[] = record ? [...REQUIRED_REVIEW_DOMAINS, 'comments'] : [...REQUIRED_REVIEW_DOMAINS, ...(slice.seams.length > 0 ? (['testing'] as const) : [])];
  const range = `${slice.parentBranch}...HEAD`;
  const rule = await diffRule(ws.root, range, slice, targeting !== undefined);
  const refused = skippedNames.filter(domain => required.includes(domain) || rule.reviewed.includes(domain));
  if (refused.length > 0) throw new Error(`These domains always review this slice: ${refused.join(', ')}.`);
  if (new Set(skippedNames).size !== skippedNames.length) throw new Error('A skipped domain appears twice.');
  const both = kept.filter(domain => skippedNames.includes(domain));
  if (both.length > 0) throw new Error(`A domain cannot be both skipped and kept: ${both.join(', ')}.`);
  const diff = await git(ws.root, '-c', 'core.quotePath=false', 'diff', '--no-ext-diff', range);
  if (diff.trim() === '') throw new Error(`No changes in ${range}; the implementer committed nothing.`);
  const files = await changedPaths(ws.root, range);
  const fixItems = slice.fixItems.map(
    item => `- \`${item.id}\` (${item.path}, round ${item.round}): ${item.summary}`,
  );
  const listed =
    fixItems.length === 0
      ? 'None.'
      : `The fix rounds since the last recorded review asked the implementer to fix these items, and the implementer has since committed.${targeting?.observationOnly === true ? ' Another domain reports a fix item\'s remaining problem only at critical or high severity; the scope verdict decides the item.' : ''} The scope reviewer gives each item a verdict in fixItems of factory_review_submit: fixed, not-a-defect, waived, or open. Check each item against the diff and the code, not the implementer's claims: not-a-defect needs evidence from the diff or code, waived needs a recorded decision, and an item left open blocks the slice and carries into the next round. Every other domain checks whether the code still has each problem in its domain, and reports one that remains as a finding under the same id.\n\n${UNTRUSTED_NOTE}\n\n${fixItems.join('\n')}`;
  // Light review: a targeted review runs only the blocking domains plus the required ones; a Record deferred items slice runs exactly bug, scope and comments.
  const lightBase =
    targeting !== undefined
      ? REVIEW_DOMAINS.filter(domain => !required.includes(domain) && !targeting.domains.includes(domain)).map(domain => ({ domain, reason: `Targeted review: ${domain} did not block review ${targeting.from}` }))
      : record
        ? REVIEW_DOMAINS.filter(domain => !required.includes(domain)).map(domain => ({ domain, reason: 'Record deferred items slice: light review (scope and comments)' }))
        : [];
  // A full review after a targeted green leaves out each domain that review ran on this commit, the required ones included.
  const afterTargeted = targetedGreen === undefined ? [] : reviewDomains(targetedGreen.skipped).filter(domain => !lightBase.some(entry => entry.domain === domain)).map(domain => ({ domain, reason: `Ran in targeted green review ${targetedGreen.id} on this commit` }));
  const light = [...lightBase, ...afterTargeted];
  const lightNames = light.map(entry => entry.domain);
  const byDiff = rule.skips.filter(entry => !kept.includes(entry.domain) && !skippedNames.includes(entry.domain) && !lightNames.includes(entry.domain));
  const byPath = (targeting !== undefined ? [] : await pathSkips(files, committedContent(ws.root, range, checked.sha))).filter(
    entry => !kept.includes(entry.domain) && !skippedNames.includes(entry.domain) && !lightNames.includes(entry.domain) && !rule.skips.some(skip => skip.domain === entry.domain),
  );
  const skipped = [...byPath, ...byDiff, ...chosen.filter(entry => !lightNames.includes(entry.domain)), ...light];
  const { section: targetedSection, targeted } = targeting === undefined ? { section: fullAfterTargetedSection(targetedGreen, skipped), targeted: undefined } : await targetedReview(ws, targeting, checked.sha, slice.fullGreen === true);
  if (targetedGreen !== undefined && reviewDomains(skipped).length === 0) {
    // No domain is left to run: each ran in the targeted green review on this commit or was skipped by path rules, diff rules or the orchestrator, so the targeted green stands as the full review.
    slice.fullGreen = true;
    addEvent(run, 'review-green', `${targetedGreen.id} stands as the full review: no domain is left for this full review`, slice);
    return { ...reviewPaths(ws, run, targetedGreen.id), diffSkipped: byDiff, domains: [] as Domain[], pathSkipped: byPath, reviewId: targetedGreen.id, standing: true as const };
  }
  if (fullAfterTargeted) reopenReview(run, slice, 'full review after the targeted green review');
  slice.reviews += 1;
  const id = `${slice.id}-r${slice.reviews}`;
  rmSync(reviewDir(ws, run.feature, id), { force: true, recursive: true });
  const dataFile = join(reviewDir(ws, run.feature, id), 'data.md');
  const logs = checked.firstAttemptLogs ?? [];
  const firstAttemptSection = logs.length === 0 ? '' : `\n\nFirst attempt output of flaky checks: each file holds the output of the failed first run of a check that passed on its rerun.\n\n${logs.map(log => `- ${join(runDir(ws, run.feature), log)}`).join('\n')}`;
  const lines = changedLines(diff, files);
  writeAtomic(
    dataFile,
    `${REVIEW_ADVISOR_SECTION}## PR METADATA\n\nLocal stacked review, no PR. Branch \`${slice.branch}\` onto \`${slice.parentBranch}\`.\n\n${renderTicket(run, slice, ws.config.sliceTokenBudget)}\n${renderLaterSlices(run, slice)}\n\n## CHECKS\n\nThe factory ran every configured check on \`${checked.sha}\` and all passed. Do not run them again.\n\n${checked.results.map(result => `- ${result}`).join('\n')}${firstAttemptSection}\n\n## KNOWN OBSERVATIONS\n\nObservations this run has already placed (carried, deferred, fixed or left), and observations of this slice's earlier reviews that are not placed yet, marked \`(unplaced)\`. A finding that matches an entry by location and problem, under any id, is not new: the validator drops it with the reason \`same as <key>\`. An entry marked \`${CARRIED_HERE}\` is work this slice builds: a finding that it is unbuilt or wrong in this slice is not a repeat. ${UNTRUSTED_NOTE}\n\n${renderKnownObservations(run, slice)}\n\n${targetedSection}${pairedDocsSection(ws.root, files)}## FIX ITEMS\n\n${listed}\n\n${renderBehaviors(ws, run, slice)}\n\n## DIFF\n\n${UNTRUSTED_NOTE}\n\n${diff}\n## CHANGED FILES\n\n${renderChangedLines(lines).join('\n')}\n`,
  );
  slice.review = { decisions: run.decisions.length, id, lines, reviewers: [], sha: checked.sha, skipped, snapshot: await snapshot(ws.root), submissions: {}, targeted };
  const skippedDetail = skipped.map(entry => `${entry.domain} (${entry.reason})`).join('; ');
  addEvent(run, 'review-start', skipped.length === 0 ? id : `${id} skipped ${skippedDetail}`, slice);
  return { ...reviewPaths(ws, run, id), diffSkipped: byDiff, domains: reviewDomains(skipped), pathSkipped: byPath, reviewId: id };
}

/** The IMPLEMENTER BEHAVIORS section: only the Behaviors of the latest stored report, as untrusted claims; its commits, fix items, checks, the factory-observed typecheck section and open items stay out. */
function renderBehaviors(ws: Workspace, run: Run, slice: Slice) {
  const behaviors = storedBehaviors(ws, run, slice);
  const body =
    behaviors === undefined
      ? 'No implementer report was stored for this slice.'
      : `Untrusted implementer claims: the Behaviors of the implementer's latest report, each test, the behavior it claims to prove, and whether the implementer says it saw the test fail first. After a fix round this lists only that round's behaviors. ${UNTRUSTED_NOTE}\n\n${behaviors.length === 0 ? 'None.' : behaviors.map(line => `- ${line}`).join('\n')}`;
  return `## IMPLEMENTER BEHAVIORS\n\n${body}`;
}

/** The slices stacked after `slice` that are not done, so reviewers can tell work the plan gives a later slice from a gap in this one. */
function renderLaterSlices(run: Run, slice: Slice) {
  const later = run.slices.slice(run.slices.indexOf(slice) + 1).filter(item => item.status !== 'done');
  if (later.length === 0) return '## LATER SLICES\n\nNone. No pending slice follows this one.';
  const listed = later.map(
    item => `### ${item.id}: ${item.title}\n\n**What to build:** ${item.whatToBuild}\n\n${item.acceptance.map(line => `- ${line}`).join('\n')}`,
  );
  return `## LATER SLICES\n\nLater slices of the plan build this work. Work a later slice lists is not a finding against this slice; this slice's own acceptance criteria, seams, and decisions still count in full, and code here that contradicts a later slice's plan is still a finding.\n\n${listed.join('\n\n')}`;
}

function requireReview(run: Run, reviewId: string) {
  const slice = activeSlice(run);
  const review = slice?.review;
  if (review?.id !== reviewId) throw new Error(`Review ${reviewId} is not the active review.`);
  if (slice?.phase !== 'review') throw new Error(`Review ${reviewId} is already recorded.`);
  return review;
}

/** Throws unless the finding names a changed path and, when it gives a line, a new-side line inside one of its hunks. */
function requireInDiff(lines: Record<string, [number, number][]>, finding: Finding) {
  const ranges = lines[finding.path];
  if (ranges === undefined) {
    throw new Error(`Finding "${finding.id}" names ${finding.path}, which the diff does not change. Attach it to the changed file and line that cause the problem.`);
  }
  const { line } = finding;
  if (line === undefined || ranges.some(([start, end]) => line >= start && line <= end)) return;
  const shown = ranges.length === 0 ? 'none (file-level findings only: omit line)' : ranges.map(([start, end]) => `${start}-${end}`).join(', ');
  throw new Error(`Finding "${finding.id}" names line ${line} of ${finding.path}, outside the diff. Its new-side hunk lines: ${shown}.`);
}

/**
 * Stores one domain reviewer's findings as its own file, so parallel reviewers never share a write. Each domain is
 * submitted by one agent, before validation; that agent may replace its submission any number of times until then,
 * so it can always remove a stale finding. The run records the latest file's hash. The scope domain also gives a
 * verdict for every fix item the review lists (see checkFixVerdicts), which the run keeps.
 */
export function submitDomain(
  ws: Workspace,
  run: Run,
  input: { agentId: string; domain: string; findings: unknown; fixItems?: unknown; reviewId: string },
) {
  const review = requireReview(run, input.reviewId);
  const domain = z.enum(REVIEW_DOMAINS).parse(input.domain);
  if (!reviewDomains(review.skipped).includes(domain)) throw new Error(`Review ${review.id} skipped the ${domain} domain.`);
  if (review.validation !== undefined) throw new Error(`Review ${review.id} is already validated; start a new review.`);
  const previous = review.submissions[domain];
  if (previous !== undefined && previous.agentId !== input.agentId) {
    throw new Error(`The ${domain} findings for ${review.id} were submitted by another agent.`);
  }
  const findings = findingListSchema.parse(input.findings);
  const ids = new Set<string>();
  for (const finding of findings) {
    if (finding.domain !== domain) throw new Error(`Finding "${finding.id}" must have domain "${domain}".`);
    if (finding.criterion !== undefined) throw new Error(`Finding "${finding.id}" sets criterion, which only the validator sets when it escalates an observation; leave it out.`);
    if (!finding.id.startsWith(`${domain}-`)) throw new Error(`Finding "${finding.id}" must have an id starting "${domain}-".`);
    if (ids.has(finding.id)) throw new Error(`Duplicate finding id "${finding.id}"`);
    ids.add(finding.id);
    requireInDiff(review.lines, finding);
    if (finding.severity === 'observation' && finding.category === undefined) {
      throw new Error(`Finding "${finding.id}" is an observation without a category. Give it one of: ${OBSERVATION_CATEGORIES.join(', ')}.`);
    }
    if (finding.decision !== undefined) {
      if (finding.severity === 'observation') throw new Error(`Finding "${finding.id}" breaks a recorded decision, so it must be critical or high.`);
      if (finding.decision > review.decisions) {
        throw new Error(`Finding "${finding.id}" names decision ${finding.decision}, but the review data lists ${review.decisions} decisions.`);
      }
    }
  }
  let verdicts: FixVerdict[] | undefined;
  if (domain === 'scope') {
    if (input.fixItems === undefined) throw new Error('The scope domain gives fixItems: a verdict for each FIX ITEMS id, [] when the review data lists none.');
    verdicts = z.array(fixVerdictSchema).parse(input.fixItems);
    checkFixVerdicts(requireActive(run).fixItems, verdicts, review.decisions, run.decisions);
  } else if (input.fixItems !== undefined) {
    throw new Error('Only the scope domain gives fix item verdicts; leave out fixItems.');
  }
  const content = `${JSON.stringify(findings, null, 2)}\n`;
  writeAtomic(domainFile(ws, run, review.id, domain), content);
  review.submissions[domain] = { agentId: input.agentId, hash: sha256(content) };
  if (verdicts !== undefined) review.fixVerdicts = verdicts;
  return findings.length;
}

/**
 * Throws unless `verdicts` give exactly one verdict for each listed fix item, and each waived item names one of the
 * review's `decisionCount` decisions, which must not be autonomous (an autonomous decision is checked, not a waiver). fixVerdictSchema already holds that a waived item, and only a waived item, names one.
 */
function checkFixVerdicts(items: FixItem[], verdicts: FixVerdict[], decisionCount: number, decisions: Decision[]) {
  const listed = new Set(items.map(item => item.id));
  const seen = new Set<string>();
  for (const verdict of verdicts) {
    if (seen.has(verdict.id)) throw new Error(`Fix item "${verdict.id}" has more than one verdict.`);
    seen.add(verdict.id);
  }
  const unknown = [...seen].filter(id => !listed.has(id));
  if (unknown.length > 0) throw new Error(`Unknown fix item ids: ${unknown.join(', ')}. Give verdicts only for the ids the FIX ITEMS section lists.`);
  const missing = [...listed].filter(id => !seen.has(id));
  if (missing.length > 0) throw new Error(`Give a verdict for every fix item. Missing: ${missing.join(', ')}`);
  for (const verdict of verdicts) {
    if (verdict.status === 'waived' && verdict.decision > decisionCount) {
      throw new Error(`Fix item "${verdict.id}" names decision ${verdict.decision}, but the review data lists ${decisionCount} decisions.`);
    }
    if (verdict.status === 'waived' && isAutonomous(decisions, verdict.decision)) {
      throw new Error(`Fix item "${verdict.id}" names decision ${verdict.decision}, which was recorded autonomously. An autonomous decision is not a waiver; mark the item open or fixed.`);
    }
  }
}

export function readDomainFindings(ws: Workspace, run: Run, reviewId: string) {
  return recordedFindings(ws, run, requireReview(run, reviewId));
}

/**
 * Throws unless the validation keeps, downgrades, escalates, or drops every submitted finding exactly once, and nothing
 * else. Only a `critical` or `high` finding can be downgraded, and only to `observation`. Only an `observation` can be
 * escalated, to `high`, and only by naming one of the `decisionCount` recorded decisions or quoting an acceptance criterion. A duplicate may only be
 * dropped in favour of a kept, downgraded, or escalated finding of the same or higher severity (original severity,
 * except that an escalated finding counts as high). A finding whose `decision` field is set can be downgraded only when its downgrade entry gives `decisionMatch`. A blocking finding that cites an autonomous decision may be dropped only as a
 * duplicate of a finding that stays blocking (kept at critical or high, or escalated) and cites the same decision.
 */
function checkCoverage(findings: Finding[], validation: Validation, decisionCount: number, decisions: Decision[], targeted?: NonNullable<Slice['review']>['targeted']) {
  const downgraded = validation.downgrade.map(entry => entry.id);
  const escalated = validation.escalate.map(entry => entry.id);
  const retained = [...validation.keep, ...downgraded, ...escalated];
  const decided = [...retained, ...validation.dropped.map(entry => entry.id)];
  const byId = new Map(findings.map(finding => [finding.id, finding]));
  const unknown = decided.filter(id => !byId.has(id));
  if (unknown.length > 0) throw new Error(`Unknown finding ids: ${unknown.join(', ')}`);
  if (new Set(decided).size !== decided.length) throw new Error('A finding id appears twice across keep, downgrade, escalate, and dropped.');
  const undecided = [...byId.keys()].filter(id => !decided.includes(id));
  if (undecided.length > 0) throw new Error(`Keep, downgrade, escalate, or drop every finding. Undecided: ${undecided.join(', ')}`);
  const refusal = targeted === undefined ? undefined : refusedObservations(byId, validation.keep, downgraded, targeted);
  if (refusal !== undefined) throw new Error(refusal);
  const uncategorised = validation.downgrade.filter(entry => entry.category === undefined && byId.get(entry.id)?.category === undefined).map(entry => entry.id);
  if (uncategorised.length > 0) {
    throw new Error(`A downgraded finding becomes an observation, which needs a category: set \`category\` on the downgrade entry of ${uncategorised.join(', ')}.`);
  }
  const notBlocking = downgraded.filter(id => byId.get(id)?.severity === 'observation');
  if (notBlocking.length > 0) throw new Error(`Only critical or high findings can be downgraded: ${notBlocking.join(', ')}`);
  const rank = (finding: Finding) => SEVERITIES.indexOf(escalated.includes(finding.id) ? 'high' : finding.severity);
  // The decision a kept blocking finding cites: its own field, or for an escalated finding its escalate entry's decision when given, else its own.
  const keptBlockingDecision = (id: string) => {
    const finding = byId.get(id);
    if (finding === undefined) return undefined;
    const entry = validation.escalate.find(candidate => candidate.id === id);
    if (entry !== undefined) return escalatedDecision(finding, entry);
    return validation.keep.includes(id) && finding.severity !== 'observation' ? finding.decision : undefined;
  };
  const usesAutonomous = validation.dropped.filter(entry => {
    const dropped = byId.get(entry.id);
    if (dropped === undefined || dropped.severity === 'observation' || !isActiveAutonomous(decisions, dropped.decision)) return false;
    return entry.duplicateOf === undefined || keptBlockingDecision(entry.duplicateOf) !== dropped.decision;
  });
  if (usesAutonomous.length > 0) {
    throw new Error(
      `A blocking finding that breaks an autonomous decision cannot be dropped or downgraded; keep it, or drop it as a duplicate of a kept blocking finding that cites the same decision: ${usesAutonomous.map(entry => entry.id).join(', ')}`,
    );
  }
  const unmatched = validation.downgrade.filter(entry => byId.get(entry.id)?.decision !== undefined && entry.decisionMatch === undefined).map(entry => entry.id);
  if (unmatched.length > 0) {
    throw new Error(`Downgrade entry of ${unmatched.join(', ')}: a finding that breaks a recorded decision is downgraded only with \`decisionMatch\` (why the code matches the cited decision); set it, or keep or drop the finding.`);
  }
  const noDecision = validation.downgrade.filter(entry => entry.decisionMatch !== undefined && byId.get(entry.id)?.decision === undefined).map(entry => entry.id);
  if (noDecision.length > 0) throw new Error(`\`decisionMatch\` applies only to a finding whose \`decision\` field is set; remove it from the downgrade entry of: ${noDecision.join(', ')}`);
  const alreadyBlocking = escalated.filter(id => byId.get(id)?.severity !== 'observation');
  if (alreadyBlocking.length > 0) throw new Error(`Only observation findings can be escalated; keep these instead: ${alreadyBlocking.join(', ')}`);
  const warnedIds = validation.fixWarnings.map(entry => entry.id);
  const repeated = warnedIds.filter((id, index) => warnedIds.indexOf(id) !== index);
  if (repeated.length > 0) throw new Error(`A fixWarnings id appears twice: ${[...new Set(repeated)].join(', ')}`);
  const unkept = warnedIds.filter(id => !escalated.includes(id) && !downgraded.includes(id) && !validation.keep.includes(id));
  if (unkept.length > 0) throw new Error(`A fixWarnings id must name a finding the validation keeps (in keep, downgrade or escalate): ${unkept.join(', ')}`);
  for (const entry of validation.escalate) {
    if (entry.decision !== undefined && entry.decision > decisionCount) {
      throw new Error(`"${entry.id}" names decision ${entry.decision}, but the review data lists ${decisionCount} decisions.`);
    }
  }
  for (const entry of validation.dropped) {
    if (entry.duplicateOf === undefined) continue;
    const kept = byId.get(entry.duplicateOf);
    if (kept === undefined || !retained.includes(entry.duplicateOf)) {
      throw new Error(`"${entry.id}" is a duplicate of "${entry.duplicateOf}", which is not a kept finding.`);
    }
    const dropped = byId.get(entry.id);
    if (dropped !== undefined && rank(kept) > rank(dropped)) {
      throw new Error(`Keep the most severe of the duplicates: "${entry.id}" is ${dropped.severity}, "${kept.id}" is ${kept.severity}.`);
    }
  }
}

/**
 * The validator only selects: every raw finding is kept, downgraded to an observation, escalated to high for a broken
 * decision or an unmet acceptance criterion, or dropped with a reason. It adds no finding and rewrites no text, except a fix warning:
 * the text it adds beside a kept finding (in keep, downgrade or escalate; `fixWarnings`) when the suggested fix narrows the cited decision or criterion, or is a prose fix that leaves out a case, mode or input that any numbered decision or acceptance criterion gives for the rule (cited or not). The warning is stored in the validation file; the fix file of a red review shows it for a blocking finding, and an observation fix round's fix file shows it in the section of each observation sent to it and in the section of an accepted-unresolved misleading-doc finding that joins a default observation fix round (the entry on the slice's unplaced list keeps it). The same validator may replace its
 * validation once (to correct its verdict) until the review is recorded.
 */
export function submitValidation(
  ws: Workspace,
  run: Run,
  input: { agentId: string; downgrade?: unknown; dropped: unknown; escalate?: unknown; fixWarnings?: unknown; keep: unknown; reviewId: string },
) {
  const review = requireReview(run, input.reviewId);
  const previous = review.validation;
  if (previous !== undefined && previous.agentId !== input.agentId) throw new Error(`Review ${review.id} was validated by another agent.`);
  if (previous?.amended === true) throw new Error(`The validation for ${review.id} was already corrected once.`);
  const { findings, missing } = readDomainFindings(ws, run, input.reviewId);
  if (missing.length > 0) throw new Error(`Domains not submitted yet: ${missing.join(', ')}`);
  const validation = validationSchema.parse({ downgrade: input.downgrade, dropped: input.dropped, escalate: input.escalate, fixWarnings: input.fixWarnings, keep: input.keep });
  checkCoverage(findings, validation, review.decisions, run.decisions, review.targeted);
  const content = `${JSON.stringify(validation, null, 2)}\n`;
  writeAtomic(validationFile(ws, run, input.reviewId), content);
  review.validation = { agentId: input.agentId, ...(previous === undefined ? {} : { amended: true }), hash: sha256(content) };
  return {
    downgraded: validation.downgrade.length,
    dropped: validation.dropped.length,
    escalated: validation.escalate.length,
    kept: validation.keep.length,
    replaced: previous !== undefined,
  };
}

function countBy(findings: Finding[], key: 'domain' | 'severity') {
  const counts: Record<string, number> = {};
  for (const finding of findings) counts[finding[key]] = (counts[finding[key]] ?? 0) + 1;
  return Object.entries(counts)
    .map(([name, count]) => `${name}=${count}`)
    .join(' ');
}

/**
 * What `recordReview` decided: `green` (with the observations to place), `accepted-unresolved` (a headless slice with no
 * fix rounds left, counted as green with its open items on record), or `fix` (a fix file written for the blocking
 * findings and open fix items, `stalled` when the round limit is used up).
 */
export type RecordedReview =
  | { final: boolean; kind: 'green'; observations: string[] }
  | { kind: 'accepted-unresolved'; unresolved: string[] }
  | { blocking: number; fixPath: string; kind: 'fix'; open: number; stalled: boolean };

/** Marks the slice's review green over `decisions`; a `full` review (green, or accepted unresolved) also sets `fullGreen`; `unresolved` are the items it is accepted with, if any. */
function markGreen(slice: Slice, decisions: number, { full = false, targeted = false, unresolved }: { full?: boolean; targeted?: boolean; unresolved?: string[] }) {
  slice.phase = 'ready';
  slice.targeting = undefined;
  if (full) slice.fullGreen = true;
  slice.green = { decisions, ...(targeted ? { targeted: true } : {}) };
  slice.unresolved = unresolved;
}

export async function recordReview(ws: Workspace, run: Run): Promise<RecordedReview> {
  const slice = requireActive(run);
  const review = slice.review;
  if (slice.phase !== 'review' || review === undefined) throw new Error('No review in progress: call factory_review_start.');
  const { findings, missing } = readDomainFindings(ws, run, review.id);
  if (missing.length > 0) throw new Error(`Domains not submitted yet: ${missing.join(', ')}. Spawn their reviewers.`);
  const raw = readRecorded(validationFile(ws, run, review.id), review.validation);
  if (raw === undefined) throw new Error('The validator has not submitted. Spawn factory-review-validator.');
  const validation = validationSchema.parse(raw);
  checkCoverage(findings, validation, review.decisions, run.decisions, review.targeted);
  if ((await snapshot(ws.root)) !== review.snapshot) {
    dropPass(slice, 'checks');
    addEvent(run, 'review-invalidated', `${review.id}: repository changed during review`, slice);
    throw new Invalidated('The repository changed during review. Restore the reviewed state, then call factory_checks.');
  }
  // LEGACY-STATE(decision-before-reset): factory_decide discards an open review, so only a state file written before
  // it did can reach this with newer decisions; remove with the matching branches in completeSlice and nextAction.
  if (run.decisions.length > review.decisions) {
    discardReview(run, slice, 'decisions recorded during review');
    throw new Invalidated(`${newerDecisions(run, review.decisions)} newer than review ${review.id}, so its reviewers did not check the code against them. Call factory_review_start for a new review.`);
  }

  const kept = keptFindings(findings, validation);
  const blocking = kept.filter(finding => finding.severity !== 'observation');
  const observations = kept.filter(finding => finding.severity === 'observation');
  const warningOf = new Map(validation.fixWarnings.map(entry => [entry.id, entry.warning]));
  collectObservations(run, slice, review.id, review.sha, observations, warningOf);
  const verdicts = review.fixVerdicts ?? [];
  const verdictOf = new Map(verdicts.map(entry => [entry.id, entry]));
  // An item without a closing verdict stays open, so no item passes unchecked; a blocking finding under its id already carries it.
  const open = slice.fixItems.filter(item => !blocking.some(finding => finding.id === item.id) && (verdictOf.get(item.id)?.status ?? 'open') === 'open');
  // critical and high findings and open fix items all block the slice, so the recorded verdict follows the gate.
  const verdict = blocking.length > 0 || open.length > 0 ? 'CHANGES_REQUESTED' : 'APPROVED';
  writeAtomic(
    join(reviewDir(ws, run.feature, review.id), 'review.json'),
    `${JSON.stringify({ downgraded: validation.downgrade, dropped: validation.dropped, escalated: validation.escalate, findings: kept, fixItems: verdicts, verdict }, null, 2)}\n`,
  );
  const detail = `${review.id} kept ${kept.length} (${countBy(kept, 'severity')}) downgraded ${validation.downgrade.length} escalated ${validation.escalate.length} dropped ${validation.dropped.length} by-domain ${countBy(kept, 'domain')}`;
  // The recorded review checked every fix item gathered before it; the open ones go into the next fix file.
  const gathered = slice.fixItems;
  slice.fixItems = [];

  if (verdict === 'APPROVED') {
    const full = review.targeted === undefined;
    // A targeted green rechecks only this round's fix items: the unresolved entries of an earlier accepted-unresolved review that it did not check stay on record.
    // Finding ids are unique per review only, so an entry goes only when its id is one of the accepted findings that joined the round, never for a fix item of another review that shares the id.
    const rechecked = new Set(slice.targeting?.accepted ?? []);
    const kept = review.targeted === undefined ? [] : (slice.unresolved ?? []).filter(entry => !rechecked.has(/^blocking finding ([^:\s]+): /.exec(entry)?.[1] ?? ''));
    markGreen(slice, review.decisions, full ? { full } : { targeted: true, ...(kept.length > 0 ? { unresolved: kept } : {}) });
    addEvent(run, 'review-green', `${full ? '' : 'targeted '}${detail}`, slice);
    return { final: !needsFullReview(slice), kind: 'green', observations: observations.map(finding => renderFinding(finding, run.decisions)) };
  }
  clearFullGreen(slice);
  slice.targeting = targetingAfter(review, [...blocking.map(finding => finding.domain), ...(open.length > 0 ? (['scope'] as const) : [])]);
  const blockingIds = [...blocking.map(finding => finding.id), ...open.map(item => `${item.id} (open fix item)`)];
  const blockingDetail = `${detail}; blocking ${blockingIds.join(', ')}`;
  const pairs = blocking.map(finding => ({ finding, record: findingRecord(finding, `## Blocking review findings from ${review.id}`, run.decisions, warningOf.get(finding.id)) }));
  const records: FixRecord[] = [
    ...pairs.map(({ record }) => record),
    ...open.map(item => ({ group: `## Open fix items from ${review.id}`, item: { id: item.id, summary: item.summary }, section: renderOpenItem(item, verdictOf.get(item.id)) })),
  ];
  if (run.mode === 'headless' && slice.fixRounds >= slice.roundLimit) {
    // A headless slice has a fixed fix budget and no stall dialog: what is still open goes on record as unresolved, and that stands in for green.
    const itemId = ({ item }: FixRecord) => ('id' in item ? item.id : undefined);
    const unresolved = records.map((record, index) => `${index < blocking.length ? 'blocking finding' : 'open fix item'} ${itemId(record) === undefined ? '' : `${itemId(record)}: `}${record.item.summary}`);
    // The open items go to the deferred sink before the slice counts as accepted. A failed issue keeps the ones already filed, and the retry files the rest.
    // With no sink configured they stay on record in slice.unresolved and the event below.
    // A Record deferred items slice's own findings are not deferred: they would need another Record slice, and so on.
    const failure = await deferItems(
      ws,
      run,
      isRecordSlice(slice)
        ? []
        : [
            ...pairs.map(({ finding, record }) => draftOf(run, slice, review.id, { commit: review.sha, detail: renderFinding(finding, run.decisions, '###', true), id: finding.id, key: itemKey(review.id, finding.id), kind: 'unresolved', title: record.title })),
            ...open.map(item => draftOf(run, slice, review.id, { commit: review.sha, detail: renderOpenItem(item, verdictOf.get(item.id)), id: item.id, key: itemKey(review.id, item.id), kind: 'unresolved', title: item.summary })),
          ],
    );
    if (failure !== undefined) {
      slice.fixItems = gathered;
      throw new Invalidated(`The deferred sink failed, so review ${review.id} is not accepted unresolved: ${failure.message}. The items already filed stay recorded; call factory_review_record again.`);
    }
    // Added only now that the deferred sink succeeded, so a retry after a failed sink does not log it twice.
    addEvent(run, 'review-blocking', blockingDetail, slice);
    // An accepted-unresolved full review counts as the slice's full review; an accepted-unresolved targeted review still needs a full one.
    markGreen(slice, review.decisions, review.targeted === undefined ? { full: true, unresolved } : { targeted: true, unresolved });
    const sunk = ws.config.deferred === undefined ? 'no deferred sink configured' : isRecordSlice(slice) ? 'not deferred: a Record deferred items slice' : `sent to the ${ws.config.deferred.kind} sink`;
    addEvent(run, 'accepted-unresolved', `${review.id} after ${slice.fixRounds} fix rounds (${sunk}); open: ${unresolved.join('; ')}`, slice);
    return { kind: 'accepted-unresolved', unresolved };
  }
  // No deferred sink step on this path, so nothing can fail between the review and this event: it is added once.
  addEvent(run, 'review-blocking', blockingDetail, slice);
  const fixed = requestFix(ws, run, slice, review.sha, records);
  slice.redReview = review.id;
  return { blocking: blocking.length, kind: 'fix', open: open.length, ...fixed };
}

/** A fix item the scope reviewer left open, with where it was asked for and the reviewer's reason. */
function renderOpenItem(item: FixItem, verdict: FixVerdict | undefined) {
  return `### \`${item.id}\`\n\n- Asked in: ${item.path} (round ${item.round})\n- Item: ${redact(item.summary)}\n- Scope reviewer: ${verdict === undefined ? 'no verdict' : evidence(verdict.reason, 2_000)}`;
}

/** The slice's old own commits paired by position with its rebased ones, or undefined when the counts or a subject differ. */
async function pairCommits(ws: Workspace, entry: { old: string; tip: string; parentOld: string; parentNew: string }) {
  const list = async (range: string) => (await git(ws.root, 'log', '--reverse', '--format=%H %s', range)).split('\n').filter(line => line !== '');
  const before = await list(`${entry.parentOld}..${entry.old}`);
  const after = await list(`${entry.parentNew}..${entry.tip}`);
  if (before.length !== after.length) return undefined;
  const pairs = before.map((line, index) => ({ old: line.slice(0, 40), new: (after[index] ?? '').slice(0, 40) }));
  const subject = (line: string | undefined) => line?.slice(41);
  return before.every((line, index) => subject(line) === subject(after[index])) ? pairs : undefined;
}

/**
 * Moves every existing later slice branch onto the completed slice's tip, bottom up, when its parent moved since it was
 * cut. A reopened slice has a doneSha: it is the old tip. A slice that was never reopened has no doneSha. The next later
 * branch is then rebased from the commit it was cut from (Slice.cutSha) while that commit is an ancestor of the branch,
 * so a parent commit that a fix round amended or rebased away is not replayed. Without a usable cutSha (older state or a
 * hand rebase), the boundary is the merge-base of the branch and the tip. That lies below rewritten commits, so the
 * rebase may conflict. A next later branch that already holds the tip is not rebased, but a deeper child that is not on
 * its parent still is, and that adds a restack event. Later slices that are not done still go back to pending. Every
 * later slice's cutSha becomes its parent's new tip. Each child goes from its parent's old tip onto the parent's new tip,
 * so it keeps only its own commits. Every old tip is snapshotted into a backup ref before the first rebase. A child
 * already on its parent's new tip (rebased by hand) stays as it is. A failed rebase puts every branch back at its old
 * tip, pauses the run, and throws. Each later slice that moved, or was not done, goes back to pending (see
 * restartSlice). A moved slice's implementer report is rewritten to the rebased shas: its old own commits pair with the
 * new ones by position, when the counts match and each pair has the same subject. When they do not pair (for example
 * the rebase dropped an empty commit), or a Commits item names no old commit, restack removes the report. At the restart
 * a report is kept only when it has at least one Commits item and each of its Commits items names a current own commit
 * of the slice, and is removed otherwise: a branch rebased by hand was not moved here, so its report with the
 * pre-rebase shas is removed.
 */
async function restack(ws: Workspace, run: Run, reopened: Slice, doneSha: string | undefined) {
  const later: { old: string; slice: Slice }[] = [];
  // nextSlice creates each branch from its parent, so the existing branches are the bottom of the later slices.
  for (const slice of run.slices.slice(run.slices.indexOf(reopened) + 1)) {
    const old = (await git(ws.root, 'branch', '--list', '--format=%(objectname)', slice.branch)).trim();
    if (old === '') break;
    later.push({ old, slice });
  }
  let parentNew = await head(ws.root);
  let parentOld = doneSha;
  if (parentOld === undefined) {
    // A slice that was never reopened has no doneSha: rebase from the commit the first later branch was cut from (cutSha) while it is an ancestor of the branch, so a parent commit a fix round rewrote is not replayed. Without it (older state, or rebased by hand) fall back to the merge-base of the branch and the new tip, which lies below rewritten commits and may then conflict (restack-conflict path).
    const [first] = later;
    if (first === undefined) return;
    // A later branch that already holds the new tip (rebased by hand) needs no rebase, but deeper children and the restart below still apply; its own parentOld is unused because it is on its parent.
    const isAncestor = (ancestor: string) =>
      git(ws.root, 'merge-base', '--is-ancestor', ancestor, first.old).then(
        () => true,
        () => false,
      );
    const cut = first.slice.cutSha;
    if (await isAncestor(parentNew)) parentOld = first.old;
    else if (cut !== undefined && (await isAncestor(cut))) parentOld = cut;
    else parentOld = (await git(ws.root, 'merge-base', first.old, parentNew)).trim();
  }
  const firstOld = parentOld;
  const backup = (slice: Slice) => `refs/factory/${run.feature}/backup/${slice.id}`;
  for (const { old, slice } of later) await git(ws.root, 'update-ref', backup(slice), old);
  const moved: { old: string; slice: Slice; tip: string; parentOld: string; parentNew: string }[] = [];
  const cuts: { slice: Slice; sha: string }[] = [];
  for (const child of later) {
    const onParent = await git(ws.root, 'merge-base', '--is-ancestor', parentNew, child.old).then(
      () => true,
      () => false,
    );
    if (!onParent) {
      try {
        await git(ws.root, 'rebase', '--onto', parentNew, parentOld, child.slice.branch);
      } catch (error) {
        await git(ws.root, 'rebase', '--abort').catch(() => {});
        // No restacked branch may be checked out while its ref is reset.
        await switchCheckout(ws.root, reopened.branch);
        // Compare-and-swap: reset a branch only while it is still at the tip the restack gave it. A branch that moved,
        // or a reset that failed, keeps every backup ref so the user can recover the old tips.
        const stuck: string[] = [];
        for (const { old, slice, tip } of moved) {
          await git(ws.root, 'update-ref', `refs/heads/${slice.branch}`, old, tip).catch(() => stuck.push(slice.branch));
        }
        const current = (await git(ws.root, 'rev-parse', `refs/heads/${child.slice.branch}`)).trim();
        if (current !== child.old) stuck.push(child.slice.branch);
        if (stuck.length === 0) for (const { slice } of later) await git(ws.root, 'update-ref', '-d', backup(slice));
        const reason = `restacking ${child.slice.branch} onto ${child.slice.parentBranch} failed`;
        if (run.status === 'running') pauseRun(run, reason);
        addEvent(run, 'restack-conflict', stuck.length === 0 ? reason : `${reason}; not reset: ${stuck.join(', ')}`, child.slice);
        const state =
          stuck.length === 0
            ? 'Every later slice branch is back at its old tip'
            : `These branches could not be reset to their old tips: ${stuck.join(', ')}. The old tips are kept in ${later.map(({ slice }) => backup(slice)).join(', ')}`;
        // The first later branch names its own old parent tip; when it was already on its parent, the failing child does.
        const firstRebased = child === later[0] || moved.some(({ slice }) => slice === later[0]?.slice);
        const oldTipOwner = firstRebased ? later[0] : child;
        const oldTip = firstRebased ? firstOld : parentOld;
        throw new Invalidated(
          `Restacking ${child.slice.branch} onto the fixed ${child.slice.parentBranch} failed:\n${evidence(error instanceof Error ? error.message : String(error), 2_000)}\n${state}, and the run is paused. The user must resolve the conflict: rebase each later slice branch onto the one below it by hand, bottom up (git rebase --onto <parent> <old parent tip> <branch>). The old parent tip of ${oldTipOwner?.slice.branch} is ${oldTip.slice(0, 12)}. Then /factory resume ${run.feature}. Completing slice ${reopened.id} again keeps the branches that are already on their parent.`,
        );
      }
      moved.push({ ...child, parentOld, parentNew, tip: (await git(ws.root, 'rev-parse', `refs/heads/${child.slice.branch}`)).trim() });
    }
    cuts.push({ slice: child.slice, sha: parentNew });
    parentOld = child.old;
    parentNew = (await git(ws.root, 'rev-parse', `refs/heads/${child.slice.branch}`)).trim();
  }
  for (const { slice, sha } of cuts) slice.cutSha = sha;
  await switchCheckout(ws.root, reopened.branch);
  for (const { slice } of later) await git(ws.root, 'update-ref', '-d', backup(slice));
  for (const entry of moved) {
    const pairs = await pairCommits(ws, entry);
    if (pairs === undefined || !remapReportShas(ws, run, entry.slice, pairs)) clearReport(ws, run.feature, entry.slice);
  }
  for (const { slice } of later) {
    const tip = (await git(ws.root, 'rev-parse', `refs/heads/${slice.branch}`)).trim();
    if (slice.status !== 'done' || tip !== greenCommit(slice)) await restartSlice(ws, run, slice);
  }
  if (moved.length > 0) addEvent(run, 'restack', `${moved.map(({ slice }) => slice.branch).join(', ')} onto ${reopened.branch}`, reopened);
}

/**
 * The blocking findings of category misleading-doc of the review the slice was accepted unresolved with, read from that
 * review's review.json; none when the slice was not accepted unresolved. It also reads the review's validation.json
 * (hash-checked, so a file changed since submission throws) and returns its fixWarnings by finding id. A missing or unreadable file throws.
 */
function acceptedDocFindings(ws: Workspace, run: Run, slice: Slice) {
  const review = slice.review;
  if (slice.unresolved === undefined || review === undefined) return undefined;
  const file = join(reviewDir(ws, run.feature, review.id), 'review.json');
  const recorded = JSON.parse(readFileSync(file, 'utf8')) as { findings?: unknown };
  const findings = findingListSchema.parse(recorded.findings ?? []).filter(finding => finding.severity !== 'observation' && finding.category === 'misleading-doc');
  if (findings.length === 0) return undefined;
  const validation = validationSchema.parse(readRecorded(validationFile(ws, run, review.id), review.validation));
  return { findings, review: review.id, warnings: new Map(validation.fixWarnings.map(entry => [entry.id, entry.warning])) };
}

export async function completeSlice(ws: Workspace, run: Run) {
  const slice = requireActive(run);
  const green = greenCommit(slice);
  if (slice.phase !== 'ready' || green === undefined) throw new Error('The slice has no green review yet.');
  if (slice.unresolved !== undefined && run.mode !== 'headless') {
    throw new Error(`Slice ${slice.id} was accepted unresolved by a headless run, and only a headless run completes it. Open: ${slice.unresolved.join('; ')}`);
  }
  if (needsFullReview(slice)) {
    throw new Error(`The last green review of slice ${slice.id} was targeted. Call factory_review_start for a full review of the same commit, then factory_complete_slice.`);
  }
  const sha = await requireOnBranchClean(ws.root, slice, 'Cannot complete the slice');
  if (sha !== green) {
    dropPass(slice, 'checks');
    throw new Invalidated('HEAD moved after the green review. Call factory_checks again.');
  }
  // LEGACY-STATE(decision-before-reset): factory_decide reopens such a slice at once, so only a state file written
  // before it did reaches this; remove with the matching branches in recordReview and nextAction.
  const covered = outdatedGreenCount(run, slice);
  if (covered !== undefined) {
    reopenReview(run, slice);
    throw new Invalidated(`${newerDecisions(run, covered)} newer than the green review, so its reviewers did not check the code against them. Call factory_review_start for a new review.`);
  }
  const { fixes, placed: placedHere } = await placeDefaults(ws, run);
  if (fixes.length > 0) {
    try {
      fixAfterGreen(ws, run, { observations: fixes }, 'Default placement of the observations after the slice\'s final review.', acceptedDocFindings(ws, run, slice));
    } catch (error) {
      if (!placedHere || error instanceof Invalidated) throw error;
      // The failed round changed nothing; what the defaults already placed stays (an issue may be filed), and a retry starts the round.
      throw new Invalidated(`Starting the fix round of slice ${slice.id} failed after its default observations were placed: ${error instanceof Error ? error.message : String(error)}. Call factory_complete_slice again.`);
    }
    return slice;
  }
  if (slice.unplaced.length > 0) {
    throw new Error(`Slice ${slice.id} has unplaced observations: ${slice.unplaced.map(entry => entry.finding.id).join(', ')}. Place them with factory_place (placements [] takes every default), then call factory_complete_slice. A headless run places them by default in factory_complete_slice.`);
  }
  try {
    await restack(ws, run, slice, slice.doneSha);
    slice.doneSha = undefined;
    slice.status = 'done';
    writeTicket(ws, run, slice);
    if (slice.peakContextTokens > ws.config.sliceTokenBudget || slice.compactions > 0) {
      addEvent(run, 'budget-exceeded', `peak ${slice.peakContextTokens} tokens, ${slice.compactions} compactions`, slice);
    }
    addEvent(run, 'slice-done', `${slice.fixRounds} fix rounds, ${slice.reviews} reviews`, slice);
    settle(ws, run);
  } catch (error) {
    // Only observations the headless defaults placed in this call are saved instead of rolled back. Otherwise the state rolls back.
    if (!placedHere || error instanceof Invalidated) throw error;
    slice.status = 'active';
    throw new Invalidated(`Completing slice ${slice.id} failed after its default observations were placed: ${error instanceof Error ? error.message : String(error)}. Call factory_complete_slice again.`);
  }
  return slice;
}

function newerDecisions(run: Run, covered: number) {
  const first = covered + 1;
  const last = run.decisions.length;
  return first === last ? `Decision ${first} is` : `Decisions ${first}–${last} are`;
}
