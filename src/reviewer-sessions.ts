import type { ExtensionContext } from '@oh-my-pi/pi-coding-agent';
import { REVIEWER } from './agents.ts';
import { activeSlice, type Domain, readRun, REVIEW_DOMAINS, reviewDomains, type Slice, withRun, type Workspace } from './run.ts';

type Review = NonNullable<Slice['review']>;
type Active = { feature: string; mainId: string; ws: Workspace };

/** The next step of an open review: only the domains with no submission get a reviewer, then the validator. */
export function reviewAction(review: Review, where: string, running: readonly string[] = []) {
  const missing = reviewDomains(review.skipped).filter(domain => review.submissions[domain] === undefined);
  const waiting = missing.filter(domain => running.includes(domain));
  if (waiting.length > 0) {
    const toSpawn = missing.filter(domain => !waiting.includes(domain));
    const spawn = toSpawn.length === 0 ? 'spawn no reviewer' : `spawn only the reviewers for the domains with no submission and no running reviewer (${toSpawn.join(', ')})`;
    return `Finish review ${review.id} of ${where}: ${spawn}; wait for the running reviewers (${waiting.join(', ')}), then the validator, then call factory_review_record.`;
  }
  if (missing.length > 0) {
    return `Finish review ${review.id} of ${where}: spawn only the reviewers for the domains with no submission (${missing.join(', ')}), then the validator, then call factory_review_record.`;
  }
  if (review.validation === undefined) return `Finish review ${review.id} of ${where}: every domain has submitted; spawn the validator, then call factory_review_record.`;
  return `Review ${review.id} of ${where} has every domain and the validation submitted: call factory_review_record.`;
}

/**
 * The review id and domain a reviewer task prompt names, or undefined when it names neither exactly: lines split on
 * \n with a trailing \r dropped, the first `Review id: <token>` and the first `Domain: <token>` line.
 */
function parsePrompt(prompt: string) {
  const lines = prompt.split('\n').map(line => line.replace(/\r$/, ''));
  const reviewId = lines.map(line => /^Review id: (\S+)$/.exec(line)?.[1]).find(value => value !== undefined);
  const domain = lines.map(line => /^Domain: (\S+)$/.exec(line)?.[1]).find(value => value !== undefined);
  return reviewId === undefined || domain === undefined ? undefined : { domain, reviewId };
}

function isReviewDomain(value: string): value is Domain {
  return REVIEW_DOMAINS.some(domain => domain === value);
}

/**
 * The reviewers of the review's domains with no submission that this omp process recorded and has not seen end, one
 * per domain in domain order. Records of another process (or before a restart) do not count.
 */
export function runningReviewers(review: Review) {
  return reviewDomains(review.skipped).flatMap(domain => {
    if (review.submissions[domain] !== undefined) return [];
    const record = review.reviewers.find(candidate => candidate.domain === domain && !candidate.ended && candidate.processId === process.pid);
    return record === undefined ? [] : [{ agentId: record.agentId, domain }];
  });
}

/** True for a factory-reviewer child session of the run's main session; the parent rule of auditChild. */
function isRunReviewer(ctx: ExtensionContext, active: Active | undefined): active is Active {
  return active !== undefined && ctx.agent.kind === 'sub' && ctx.agent.name === REVIEWER && ctx.agent.parentId === active.mainId;
}

/**
 * Records the factory-reviewer session on the open review at the start of its agent loop, when its task prompt names
 * the open review's id and one of the domains that review covers. Does nothing for any other session or prompt, or when
 * the run state cannot be read or written; never throws.
 */
export async function recordReviewerStart(ctx: ExtensionContext, prompt: string, active: Active | undefined) {
  if (!isRunReviewer(ctx, active)) return;
  const named = parsePrompt(prompt);
  if (named === undefined || !isReviewDomain(named.domain)) return;
  const { domain, reviewId } = named;
  const sessionId = ctx.sessionManager.getSessionId();
  try {
    await withRun(active.ws, active.feature, run => {
      const slice = activeSlice(run);
      const review = slice?.phase === 'review' ? slice.review : undefined;
      if (review === undefined || review.id !== reviewId || !reviewDomains(review.skipped).includes(domain)) return;
      const record = { agentId: ctx.agent.id, domain, ended: false, processId: process.pid, sessionId };
      const at = review.reviewers.findIndex(candidate => candidate.sessionId === sessionId);
      if (at < 0) review.reviewers.push(record);
      else review.reviewers[at] = record;
    });
  } catch {
    return;
  }
}

/**
 * Records the end of the factory-reviewer session on the active slice's review, matched by its recorded session id: no
 * parent check, so a resume by another main session meanwhile does not leave the record running. Silent outside a run
 * and on any state error.
 */
export async function recordReviewerEnd(ctx: ExtensionContext, active: Active | undefined) {
  if (active === undefined || ctx.agent.kind !== 'sub' || ctx.agent.name !== REVIEWER) return;
  const sessionId = ctx.sessionManager.getSessionId();
  try {
    const open = activeSlice(readRun(active.ws, active.feature))?.review;
    if (open?.reviewers.some(record => record.sessionId === sessionId && !record.ended) !== true) return;
    await withRun(active.ws, active.feature, run => {
      for (const record of activeSlice(run)?.review?.reviewers ?? []) if (record.sessionId === sessionId) record.ended = true;
    });
  } catch {
    return;
  }
}
