import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { REVIEWER, VALIDATOR } from './agents.ts';
import { deferItems, describeSink, itemKey, requireSink } from './deferred.ts';
import { evidenceLine } from './evidence.ts';
import { confirmInteractive, gate } from './gates.ts';
import { findingTitle, placeObservations } from './ledger.ts';
import { defaultChoice, describeChoice, describePlan, placeObservationBatch, placementSchema, planPlace } from './place.ts';
import { addBugToRedFix, carryObservations, fixAfterGreen, leaveObservations, planCarry, planDefer, planFix, planLeave, planRedFix } from './observations.ts';
import { head } from './repo.ts';
import { renderFinding, storedNote } from './finding-text.ts';
import { completeSlice, recordReview, startReview, submitDomain, submitValidation } from './review.ts';
import { escalateDescription, escalateInputSchema, validationSchema } from './review-record.ts';
import { activeSlice, sliceIdSchema, addEvent, findingSchema, fixVerdictSchema, readRun, REQUIRED_REVIEW_DOMAINS, REVIEW_DOMAINS, runDir, skippedDomainsSchema, ticketPath, withRun, type Run, type Slice, type Workspace, writeAtomic } from './run.ts';
import { submitHeadless } from './headless-submit.ts';
import type { RunTool } from './tool-scope.ts';
import { nextAction } from './workflow.ts';
import { decideStall, emptySchema, reply, STALL_DESCRIPTION } from './tool-replies.ts';
import { recordSelfHostWarning } from './self-host.ts';
import { z } from 'zod';

/** Writes the exact text a dialog shows to a file under the run directory; returns the dialog's last line naming it. */
function confirmedTextLine(ws: Workspace, feature: string, name: string, label: string, text: string) {
  const digest = createHash('sha256').update(text).digest('hex').slice(0, 12);
  const path = join(runDir(ws, feature), 'confirmed', `${name}-${digest}.md`);
  writeAtomic(path, text);
  return `Full ${label} (${text.split('\n').length} lines, ${text.length} characters): ${path}`;
}

const reviewStartSchema = z.object({
  keep: z
    .array(z.enum(REVIEW_DOMAINS))
    .optional()
    .describe('Domains to review although the factory path rules skip them (react-ts, test-validity, devops), for a changed file the rules miss'),
  skip: skippedDomainsSchema.describe(
    'Required choice: further domains this diff gives nothing to review (for example performance for a diff with no runtime hot path), each with a reason. The factory already skips react-ts, test-validity, and devops when no changed path could hold their subject. An empty list adds no skips.',
  ),
});
const submitSchema = z.object({
  domain: z.enum(REVIEW_DOMAINS),
  findings: z.array(findingSchema),
  fixItems: z
    .array(fixVerdictSchema)
    .optional()
    .describe(
      'Scope domain only, and required for it: one verdict per id the FIX ITEMS section lists ([] when it lists none). fixed, not-a-defect (evidence from the diff or code), waived (with the recorded decision number), or open (blocks the slice and carries into the next round)',
    ),
  reviewId: z.string().min(1),
});
/** The tool advertises the plain escalate item; `submitValidation` parses the entries with `validationSchema`, which refuses neither-or-both with the finding id. */
const validateSchema = validationSchema.extend({ escalate: z.array(escalateInputSchema).default([]).describe(escalateDescription), reviewId: z.string().min(1) });
const fixSchema = z.object({
  bug: z
    .string()
    .optional()
    .describe('A bug the user found in the active slice after its green review, or a bug no reviewer submitted (for example one an advisor found) to add to a red review\'s fix file before the fix implementer commits, in full, for the fix file. Give it, observations, or both (a red review\'s fix file takes only a bug)'),
  observations: z
    .array(z.string().min(1))
    .optional()
    .describe('Ids of unplaced observations of any review of the active slice, red ones too, that the user chose to fix in this slice, for example "thermo-naming" (or "<review>:<id>" when two reviews kept the same id)'),
  reason: z.string().min(1).describe('Why the user wants them fixed before the slice is done, for the fix file'),
});
const carrySchema = z.object({
  note: z
    .string()
    .optional()
    .describe('Work the user wants built in a later slice, in full, for its ticket. Give it, observations, or both'),
  observations: z
    .array(z.string().min(1))
    .optional()
    .describe('Ids of observations from the active slice\'s green review, that the user chose to carry, for example "thermo-naming". Refused until the slice\'s last green review is a full one; a note alone is not'),
  to: z
    .union([sliceIdSchema, z.literal('end')])
    .describe('Id of the pending slice whose ticket takes the work, for example "03"; or "end": the work waits on the run for the next factory_follow_up slice'),
});
const placeSchema = z.object({
  placements: z
    .array(placementSchema)
    .describe('The exceptions: a placement for each observation the user wants placed other than by default. Every unplaced observation not listed gets its default; [] accepts all defaults'),
});
const deferSchema = z.object({
  note: z.string().optional().describe('Work to send to the deferred sink in full. Give it, observations, or both'),
  observations: z
    .array(z.string().min(1))
    .optional()
    .describe('Ids of observations from the active slice\'s green review, to send to the deferred sink, for example "thermo-naming". Ids the run already placed (carried, deferred, fixed or left) are refused, and so are all ids until the slice\'s last green review is a full one'),
});
const leaveSchema = z.object({
  observations: z
    .array(z.string().min(1))
    .min(1)
    .describe('Ids of observations from the active slice\'s green review, that the user chose to leave as they are, for example "thermo-naming". Ids the run already placed (carried, deferred, fixed or left) are refused, and so are all ids until the slice\'s last green review is a full one'),
});

/**
 * The reply for a review that is the slice's final one while observations are unplaced: `opening`, then every
 * unplaced observation with its category, review and default placement, the wording for the run's mode, and
 * the run's next action. Used by `factory_review_record` (final green) and `factory_review_start` (a standing targeted green).
 */
function unplacedReply(ws: Workspace, run: Run, slice: Slice, opening: string): string {
  const bug = '\nWhen the user finds a bug in this slice before it is done, call factory_fix with the bug (and any observation ids).';
  const listed = slice.unplaced.map(entry => `${renderFinding(entry.finding, run.decisions)}\n- Category: ${entry.category}\n- Review: ${entry.review}\n- Default placement: ${describeChoice(defaultChoice(ws, run, slice, entry))}`).join('\n\n');
  if (run.mode === 'headless') {
    return `${opening}\nUnplaced observations of slice ${slice.id} (every review's, with the default placement of each); factory_complete_slice places them by default, so there is nothing to ask the user:\n${listed}${bug}\nNext: ${nextAction(run)}`;
  }
  return `${opening}\nUnplaced observations of slice ${slice.id} (every review's, with the default placement of each):\n${listed}\nShow the user one ask with these defaults preselected, then call factory_place once with only the exceptions (placements [] takes every default): fix in this slice, carry to a pending slice (to), end (the queue for one follow-up slice), defer to the sink, or leave. factory_complete_slice refuses while any is unplaced.${bug}\nNext: ${nextAction(run)}`;
}

/** Registers the review, completion and observation-placement tools. `submit` is a headless run's own submission; tests replace it. */
export function registerReviewTools(tool: RunTool, submit: typeof submitHeadless = submitHeadless) {
  tool({
    caller: 'main',
    description: `Freeze the reviewed state and write the review data file. Then spawn one factory-reviewer per domain. The factory skips react-ts, test-validity, and devops by changed paths unless kept; skip any other domain the diff gives nothing to review, with a reason. The factory also skips domains by diff rules (a whitespace-only diff of a slice with no seams skips testing; a comment-only diff, where every changed file is a modified .ts, .mts or .cts file whose code is the same on both sides and no directive comment changes, reviews only comments and scope; a tiny test-only diff, where every changed path is a modified test file and the diff adds at most 2 and removes at most 2 lines, skips every domain but bug and test-validity), when several rules match only the first applies, in the order comment-only, tiny test-only, whitespace-only; named on the factory_checks "Diff rules skip" line; keep reviews a diff-skipped domain after all. Diff rules apply only to a full review of a slice that is not a Record deferred items slice and has no pending fix item and no unresolved item. ${REQUIRED_REVIEW_DOMAINS.join(' and ')} always review unless a diff rule drops them (the comment-only rule reviews only comments and scope, the tiny test-only rule only bug and test-validity), and testing does too for a slice with test seams, except in the full review after a targeted green review of the same commit: it leaves out every domain that review ran (required ones included), and when none is left it opens no review and the targeted green stands as the full review (it holds only after a targeted review recorded green with no unresolved items and no pending fix items; after one accepted unresolved, or while a fix item is pending, it runs every domain). After a red review the review is targeted: the factory picks the domains, call it with no skips; skip and keep apply to a full review only.`,
    label: 'Factory: start review',
    name: 'factory_review_start',
    schema: reviewStartSchema,
    async run(params, { feature, ws }) {
      return withRun(ws, feature, async run => {
        const review = await startReview(ws, run, params.skip, params.keep);
        if ('standing' in review) {
          const opening = `No review opened: targeted green review ${review.reviewId} left no domain for a full review of this commit to run, so it stands as the slice's full review.`;
          const slice = activeSlice(run);
          if (slice !== undefined && slice.unplaced.length > 0) return reply(unplacedReply(ws, run, slice, opening), review);
          return reply(`${opening} Next: factory_complete_slice.`, review);
        }
        const warned = recordSelfHostWarning(run, ws.root);
        const byPath = review.pathSkipped.length === 0 ? '' : `\nSkipped by path: ${review.pathSkipped.map(entry => `${entry.domain} (${entry.reason})`).join('; ')}.`;
        const byDiff = review.diffSkipped.length === 0 ? '' : `\nSkipped by diff rule: ${review.diffSkipped.map(entry => `${entry.domain} (${entry.reason})`).join('; ')}.`;
        return reply(
          `Review ${review.reviewId} is open.${byPath}${byDiff}${warned}\nData file: ${review.dataFile}\nReference dir: ${review.referenceDir}\nFindings dir: ${review.findingsDir}\nRun the reviewers and the validator in one eval step (timeout 0; the software-factory skill has the snippet in section 4, step 6). Spawn one ${REVIEWER} per domain with agent(): ${review.domains.join(', ')}. Give each its domain, the review id, the data file, and the reference file <reference dir>/<domain>.md. With the kernel wait(), wait for every reviewer, then spawn one ${VALIDATOR} with the review id, the data file, the findings dir, and the reference dir, and wait for it (it may correct its validation once). Then call factory_review_record.`,
          review,
        );
      });
    },
  });

  tool({
    caller: REVIEWER,
    description:
      'Submit your domain findings for the active review, with an empty list when you found nothing; the scope domain also gives a verdict for every fix item in fixItems. Each later call replaces them with its complete list (to correct them or remove a stale finding), until validation.',
    label: 'Factory: submit review findings',
    name: 'factory_review_submit',
    schema: submitSchema,
    async run(params, { feature, ws }, ctx) {
      const count = await withRun(ws, feature, run => submitDomain(ws, run, { ...params, agentId: ctx.agent.id }));
      return reply(`Recorded ${count} ${params.domain} findings for ${params.reviewId}.`);
    },
  });

  tool({
    caller: VALIDATOR,
    description:
      'Submit the validation: keep the substantiated finding ids, downgrade or escalate with reasons (a finding whose `decision` field is set is downgraded only with `decisionMatch` on its downgrade entry: why the code matches the cited decision), drop the rest with reasons. An escalate entry names exactly one of `decision` (the recorded decision number the code breaks) or `criterion` (the quoted acceptance criterion the code does not meet). The optional `fixWarnings` field (`{ id, warning }` entries) is for a kept finding (in keep, downgrade or escalate) whose suggested fix narrows behavior beyond the cited decision or criterion, or is a prose fix that leaves out a case, mode or input that any numbered decision or acceptance criterion gives for the rule (cited or not). One more call replaces it once (to correct the verdict), until the review is recorded.',
    label: 'Factory: submit validation',
    name: 'factory_review_validate',
    schema: validateSchema,
    async run(params, { feature, ws }, ctx) {
      const result = await withRun(ws, feature, run => submitValidation(ws, run, { ...params, agentId: ctx.agent.id }));
      const action = result.replaced ? 'Replaced the validation' : 'Recorded the validation';
      return reply(
        `${action}: kept ${result.kept}, downgraded ${result.downgraded} to observations, escalated ${result.escalated} to high, dropped ${result.dropped}.`,
      );
    },
  });

  tool({
    caller: 'main',
    description:
      `Gate the slice on the validated review: green when no critical or high findings remain. ${STALL_DESCRIPTION}`,
    label: 'Factory: record review',
    name: 'factory_review_record',
    schema: emptySchema,
    async run(_params, { feature, ws }, ctx) {
      const result = await withRun(ws, feature, run => recordReview(ws, run));
      if (result.kind === 'green') {
        const bug = '\nWhen the user finds a bug in this slice before it is done, call factory_fix with the bug (and any observation ids).';
        const run = readRun(ws, feature);
        const slice = activeSlice(run);
        if (result.final && slice !== undefined && slice.unplaced.length > 0) {
          return reply(unplacedReply(ws, run, slice, "Review is green, and it is the slice's final review."));
        }
        const notes = result.observations.length > 0 ? `\nObservations (non-blocking), placed after the slice's final full review:\n${result.observations.join('\n\n')}` : '';
        return reply(`Review is green.${notes}${bug}\nNext: ${nextAction(run)}`);
      }
      if (result.kind === 'accepted-unresolved') {
        return reply(
          `Review is accepted unresolved: the fix budget is used up, and a headless run does not raise it. Open:\n${result.unresolved.join('\n')}\nThe slice counts as green with these items on record.\nNext: ${nextAction(readRun(ws, feature))}`,
        );
      }
      const stall = result.stalled ? await decideStall(ctx, ws, feature, 'other') : '';
      const addBug = result.stalled ? '' : '\nTo add a bug no reviewer submitted (for example one an advisor found), call factory_fix with `bug` and `reason` before you spawn the fix-mode implementer.';
      return reply(`${result.blocking} blocking findings, ${result.open} open fix items. Fix file: ${result.fixPath}${stall}${addBug}\nNext: ${nextAction(readRun(ws, feature))}`);
    },
  });

  tool({
    caller: 'main',
    description:
      'After the slice\'s final full green review, place every unplaced observation of the slice in one batch, after the user agreed to the defaults and exceptions: fix (back to the fix loop, no fix budget used), carry to a pending slice (to), end (the queue for the next factory_follow_up slice), defer (the deferred sink) or leave. List only the exceptions; each other unplaced observation gets its default by category (correctness to end, except correctness on a follow-up slice built from end-queue items, which is fixed in this slice like misleading-doc; misleading-doc, missing-test to fix in this slice, unless the slice already had an observation placed as fixed, then to end; naming, structure, style to leave). One confirm asks in an interactive run. Refuses an id already placed or not unplaced on the slice.',
    label: 'Factory: place observations',
    name: 'factory_place',
    schema: placeSchema,
    async run(params, { feature, ws }, ctx) {
      // Refuses a slice without a final green review, unknown or already placed ids, without a dialog.
      const planned = planPlace(ws, readRun(ws, feature), params);
      if (planned.items.length === 0) return reply(`Slice ${planned.slice.id} has no unplaced observations.\nNext: ${nextAction(readRun(ws, feature))}`);
      if (!(await confirmInteractive(ctx, ws, feature, `Place ${planned.items.length} observations of slice ${planned.slice.id}?`, `${describePlan(planned.items)}\n\nSlice ${planned.slice.id} keeps its green review unless a fix is chosen, which sends it back to the fix loop.`))) {
        return reply(`The user did not place the observations. Ask how to handle them.\nNext: ${nextAction(readRun(ws, feature))}`);
      }
      const { failure, fixed, lines, rest } = await withRun(ws, feature, async run => {
        const plan = planPlace(ws, run, params);
        const chosen = plan.items.filter(item => item.choice === 'fix').map(item => itemKey(item.entry.review, item.entry.finding.id));
        // Validate the fix round before anything is filed: a refusal after a deferral would roll the state back and keep the issue.
        if (chosen.length > 0) planFix(ws, run, { observations: chosen });
        const placed = await placeObservationBatch(ws, run, plan);
        const fixed = placed.fixes.length === 0 ? undefined : fixAfterGreen(ws, run, { observations: placed.fixes }, 'Chosen in the batched placement after the slice\'s final review.');
        // Only what the ledger holds now was placed: a failed deferral and the fix round that waits on it are not.
        const done = plan.items.filter(item => run.observations.some(entry => entry.key === itemKey(item.entry.review, item.entry.finding.id)));
        return { failure: placed.failure, fixed, lines: done.map(item => `${item.entry.finding.id}: ${describeChoice(item.choice, item.target?.id)}`), rest: placed.slice.unplaced.map(entry => entry.finding.id) };
      });
      if (failure !== undefined) {
        throw new Error(`The deferred sink failed: ${evidenceLine(failure.message, 500)}. Placed so far:\n${lines.join('\n')}\nStill unplaced: ${rest.join(', ')}. No fix round started; call factory_place again for them.`);
      }
      const back = fixed === undefined ? '' : `\nSlice ${planned.slice.id} is back in fix. Fix file: ${fixed.fixPath}`;
      return reply(`Placed:\n${lines.join('\n')}${back}\nNext: ${nextAction(readRun(ws, feature))}`);
    },
  });

  tool({
    caller: 'main',
    description: 'Mark the green slice done. Refuses while the slice has unplaced observations (factory_place); a headless run places them by default first, and when a default is a fix (misleading-doc, missing-test, or correctness on a follow-up slice built from end-queue items) it starts the observation-only fix round, leaves the slice active in fix and names the fix file; accepted-unresolved findings of category misleading-doc join that observation-only round and its fix file, and do not start it on their own. HEAD must be the reviewed commit. Completing a slice rebases every existing later slice branch whose parent moved since it was cut onto it (the fix of a reopened slice, or the fix-round commits of a slice that was never reopened).',
    label: 'Factory: complete slice',
    name: 'factory_complete_slice',
    schema: emptySchema,
    async run(_params, { feature, ws }) {
      const { finished, message: done } = await withRun(ws, feature, async run => {
        const restacks = () => run.events.filter(event => event.kind === 'restack').length;
        const before = restacks();
        const reopened = activeSlice(run)?.doneSha !== undefined;
        const slice = await completeSlice(ws, run);
        if (slice.status !== 'done') {
          if (slice.fixPath === undefined) throw new Error(`Slice ${slice.id} is back in fix without a fix file.`);
          return { finished: false, message: `Slice ${slice.id} is back in fix: its default placement fixes observations in this slice. Fix file: ${slice.fixPath}` };
        }
        const rebased = restacks() > before ? ' Every later slice branch is rebased onto it.' : '';
        const restacked = rebased === '' && !reopened ? '' : `${rebased} The later slices earn their checks and review again.`;
        return { finished: true, message: `Slice ${slice.id} is done on ${slice.branch}.${restacked}` };
      });
      const submitted = finished ? await submit(ws, feature) : '';
      return reply(`${done}${submitted}\nNext: ${nextAction(readRun(ws, feature))}`);
    },
  });

  tool({
    caller: 'main',
    description:
      `After a green review, send the active slice back to the fix loop for a bug the user found in it (bug), review observations the user chose to fix in this slice (observations), or both, after the user agreed. After a red review, add a bug no reviewer submitted (for example one an advisor found) to the red review's fix file before the fix implementer commits: one more fix item \`bug-f<round>-<n>\`, no fix round counted, the next review a full review; there factory_fix takes only a bug, not observation ids. Observation ids are unplaced observations of any review of the active slice, red ones too (\`<review>:<id>\` when two reviews kept the same id). Writes a tracked fix file after a green review; a round with a bug counts toward the fix budget, an observation-only round does not and never stalls the slice. The slice earns checks and a new review before factory_complete_slice. ${STALL_DESCRIPTION}`,
    label: 'Factory: fix observations or a bug',
    name: 'factory_fix',
    schema: fixSchema,
    async run(params, { feature, ws }, ctx) {
      // Refuses, without a dialog: after a red review, observation ids and a bug once the implementer committed. Otherwise a call
      // with neither a bug nor observations, a slice without a green review, an id that is not one of its observations.
      const headSha = await head(ws.root);
      const redPlan = planRedFix(readRun(ws, feature), params, headSha);
      if (redPlan !== undefined) {
        const body = `${params.reason}\n\n- Bug: ${redPlan.shownBug}\n\nThe bug joins the fix file of red review ${redPlan.review} (${redPlan.fixPath}) as one more fix item. No fix round is counted, and the next review is a full review.\n\n${confirmedTextLine(ws, feature, 'fix-bug', 'bug', redPlan.shownBug)}`;
        if (!(await gate(ctx, ws, feature, 'fix', `Fix a bug in slice ${redPlan.slice.id} "${redPlan.slice.title}"?`, body))) {
          return reply(`The user did not add the bug to the fix file. Ask how to handle the bug.\nNext: ${nextAction(readRun(ws, feature))}`);
        }
        const added = await withRun(ws, feature, async run => addBugToRedFix(run, params, params.reason, await head(ws.root)));
        return reply(`Added bug item ${added.id} to the fix file of red review ${redPlan.review} in slice ${redPlan.slice.id}. Fix file: ${added.fixPath}\nNext: ${nextAction(readRun(ws, feature))}`);
      }
      const planned = planFix(ws, readRun(ws, feature), params);
      const bugRound = planned.items.some(item => item.kind === 'bug');
      const what = planned.items.map(item => item.label).join(', ');
      const pointer = planned.shownBug === undefined ? '' : `\n\n${confirmedTextLine(ws, feature, 'fix-bug', 'bug', planned.shownBug)}`;
      const body = `${params.reason}\n\n${planned.items.map(item => item.line).join('\n')}\n\nThe green review ${planned.review.id} is dropped. The implementer fixes these in fix mode, then the slice gets checks and a new review again.${bugRound ? ' The round counts toward the fix budget.' : ''}${pointer}`;
      const title = !bugRound ? 'Fix observations' : planned.items.length === 1 ? 'Fix a bug' : 'Fix a bug and observations';
      if (!(await gate(ctx, ws, feature, 'fix', `${title} in slice ${planned.slice.id} "${planned.slice.title}"?`, body))) {
        return reply(`The user kept the green review. Ask how to handle the observations or the bug, or call factory_complete_slice.\nNext: ${nextAction(readRun(ws, feature))}`);
      }
      const result = await withRun(ws, feature, run => fixAfterGreen(ws, run, params, params.reason));
      const stall = result.stalled ? await decideStall(ctx, ws, feature, 'other') : '';
      return reply(`Slice ${planned.slice.id} is back in fix for ${what}. Fix file: ${result.fixPath}${stall}\nNext: ${nextAction(readRun(ws, feature))}`);
    },
  });

  tool({
    caller: 'main',
    description:
      'After a green review, carry review observations the user chose (observations), a free-text note (note), or both into the ticket of a pending slice (to), or with to "end" onto the run\'s queue for the next factory_follow_up slice, after the user agreed. Observation ids come from the active slice\'s green review and are refused until its last green review is a full one (a note alone is not). The target slice builds them and its reviewers check them; the slice they come from keeps its green review. The retro waits until the queue is empty.',
    label: 'Factory: carry work into a pending slice',
    name: 'factory_carry',
    schema: carrySchema,
    async run(params, { feature, ws }, ctx) {
      // Refuses empty input, a slice without a green review, an id its green review does not list,
      // or a target that is neither "end" nor a pending slice, without a dialog.
      const planned = planCarry(ws, readRun(ws, feature), params);
      const shownNote = planned.note === undefined ? undefined : storedNote(planned.note);
      const items = [
        ...(shownNote === undefined ? [] : [`- Note: ${shownNote}`]),
        ...planned.observations.map(finding => `- ${finding.id}: ${finding.title}`),
      ];
      const what = planned.labels.join(', ');
      const { destination } = planned;
      const builder =
        destination.kind === 'end'
          ? 'They wait on the run: the next factory_follow_up slice builds them, and its reviewers check them. The retro waits until then.'
          : `Slice ${destination.slice.id} builds these, and its reviewers check them.`;
      const pointer = shownNote === undefined ? '' : `\n\n${confirmedTextLine(ws, feature, 'carry-note', 'note', shownNote)}`;
      const body = `${items.join('\n')}\n\nSlice ${planned.slice.id} keeps its green review. ${builder}${pointer}`;
      const title = destination.kind === 'end' ? 'Carry to the end of the run?' : `Carry into slice ${destination.slice.id} "${destination.slice.title}"?`;
      if (!(await gate(ctx, ws, feature, 'carry', title, body))) {
        return reply(`The user did not carry the work. Ask how to handle the observations or the note.\nNext: ${nextAction(readRun(ws, feature))}`);
      }
      return withRun(ws, feature, run => {
        const carried = carryObservations(ws, run, params).destination;
        const where =
          carried.kind === 'end'
            ? `Queued ${what} for the next factory_follow_up slice (${run.waiting.length} waiting).`
            : `Carried ${what} into slice ${carried.slice.id} "${carried.slice.title}". Ticket: ${ticketPath(ws, run.feature, carried.slice)}`;
        return reply(`${where}\nNext: ${nextAction(run)}`);
      });
    },
  });

  tool({
    caller: 'main',
    description:
      'Send green-review observations (observations), a free-text note (note), or both to the deferred sink set in .omp/factory.json: one GitHub issue per item (filed at once, URL stored), or the sink file, written later from the items queued on the run. Each item names the run, slice and review; an item filed from a finding also names its symbol first, the path:line as the location at filing time, and the commit the review was made on and says its ids, paths and line numbers are as of that commit and tells the reader to check it against the current code first because later commits may have changed or fixed part of it, while a note names only run, slice and review; an observation item\'s body also names its category on a `Category: <category>` line after the Review line. Ids the run already placed (carried, deferred, fixed or left) are refused, and so are all ids until the slice\'s last green review is a full one (a note alone is not). The slice keeps its green review. Accepted-unresolved findings go to the sink by themselves.',
    label: 'Factory: defer to the sink',
    name: 'factory_defer',
    schema: deferSchema,
    async run(params, { feature, ws }, ctx) {
      // Refuses a project without a sink, empty input, unknown ids, and ids the run already placed, without a dialog.
      const planned = planDefer(ws, readRun(ws, feature), params);
      const sink = describeSink(requireSink(ws));
      const items = [...(planned.note === undefined ? [] : [`- Note: ${findingTitle(planned.note)}`]), ...planned.observations.map(finding => `- ${finding.id}: ${findingTitle(finding.title)}`)];
      if (!(await confirmInteractive(ctx, ws, feature, `Defer ${planned.drafts.length} items to ${sink.name}?`, `${items.join('\n')}\n\nSink: ${sink.line}.`))) {
        return reply(`The user did not defer the work. Ask how to handle the observations or the note.\nNext: ${nextAction(readRun(ws, feature))}`);
      }
      const { failure, lines, rest } = await withRun(ws, feature, async run => {
        const { drafts, observations, review, slice } = planDefer(ws, run, params);
        const before = run.deferred.length;
        const failed = await deferItems(ws, run, drafts);
        const filed = run.deferred.slice(before);
        placeObservations(run, review, slice, observations.filter(finding => filed.some(item => item.key === itemKey(review.id, finding.id))), 'deferred');
        if (filed.length > 0) addEvent(run, 'defer', `${filed[0]?.review}: ${filed.map(item => item.id ?? 'note').join(', ')}`);
        const rest = drafts.filter(draft => !filed.some(item => item.key === draft.key)).map(draft => draft.id ?? 'the note');
        return { failure: failed, lines: [...filed.map(item => `${item.id ?? 'note'}: ${item.location}`), `Next: ${nextAction(run)}`], rest };
      });
      if (failure !== undefined) {
        throw new Error(`The deferred sink failed: ${evidenceLine(failure.message, 500)}. Filed items stay recorded and are refused if sent again; call factory_defer again with only the rest: ${rest.join(', ')}.\n${lines.join('\n')}`);
      }
      return reply(`Deferred:\n${lines.join('\n')}`);
    },
  });

  tool({
    caller: 'main',
    description:
      'Record green-review observations the user chose to leave as they are (observations), after the user agreed. Nothing builds them and no sink gets them, and no later review of the run raises them again: the validator drops a finding that repeats one. Observation ids come from the active slice\'s green review and are refused until its last green review is a full one. Ids the run already placed (carried, deferred, fixed or left) are refused. The slice keeps its green review.',
    label: 'Factory: leave observations',
    name: 'factory_leave',
    schema: leaveSchema,
    async run(params, { feature, ws }, ctx) {
      // Refuses empty input, unknown ids, and ids the run already placed, without a dialog.
      const planned = planLeave(ws, readRun(ws, feature), params);
      const items = planned.observations.map(finding => `- ${finding.id}: ${findingTitle(finding.title)}`);
      const body = `${items.join('\n')}\n\nNo slice builds these and no sink gets them, and no later review of the run raises them again. Slice ${planned.slice.id} keeps its green review.`;
      if (!(await confirmInteractive(ctx, ws, feature, `Leave ${planned.observations.length} observations?`, body))) {
        return reply(`The user did not leave the observations. Ask how to handle them.\nNext: ${nextAction(readRun(ws, feature))}`);
      }
      return withRun(ws, feature, run => {
        const left = leaveObservations(ws, run, params);
        return reply(`Left ${left.observations.map(finding => finding.id).join(', ')}.\nNext: ${nextAction(run)}`);
      });
    },
  });
}
