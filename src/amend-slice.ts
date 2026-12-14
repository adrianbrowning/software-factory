import { z } from 'zod';
import { git } from './exec.ts';
import { activeSlice, addEvent, type Run, sliceIdSchema, type Workspace } from './run.ts';
import { writeTicket } from './workflow.ts';

export const amendSliceSchema = z.object({
  acceptance: z.array(z.string().min(1).max(500)).min(1).optional().describe('The new acceptance criteria; they replace the whole stored list'),
  slice: sliceIdSchema.describe('Id of the pending slice, for example "03"'),
  whatToBuild: z.string().min(1).max(2000).optional().describe('The new whatToBuild, replacing the stored one'),
});
export type AmendSliceInput = z.infer<typeof amendSliceSchema>;

/**
 * The pending slice `input` amends and the fields it changes, without changing the run, so the dialog only offers an
 * amend that can be applied. Refuses when neither whatToBuild nor acceptance is given, when no slice has the id, when
 * the slice is not pending, when its branch exists in git (factory_next started it), and while the active slice is in
 * review, whose review data lists the later slices' whatToBuild and acceptance.
 */
export async function planAmend(ws: Workspace, run: Run, input: AmendSliceInput) {
  const fields = [...(input.whatToBuild === undefined ? [] : ['whatToBuild']), ...(input.acceptance === undefined ? [] : ['acceptance'])];
  if (fields.length === 0) throw new Error(`Give whatToBuild, acceptance or both to amend slice ${input.slice}.`);
  const slice = run.slices.find(candidate => candidate.id === input.slice);
  if (slice === undefined) throw new Error(`No slice has id "${input.slice}".`);
  if (slice.status !== 'pending') throw new Error(`Slice ${slice.id} is ${slice.status}; factory_amend_slice changes only a pending slice that has not started.`);
  const exists = await git(ws.root, 'show-ref', '--verify', '--quiet', `refs/heads/${slice.branch}`).then(() => true, () => false);
  if (exists) throw new Error(`Slice ${slice.id} has started: its branch ${slice.branch} exists. factory_amend_slice changes only a pending slice whose branch does not exist yet.`);
  const active = activeSlice(run);
  if (active?.phase === 'review') {
    throw new Error(`Slice ${active.id} is in review: its review data lists the later slices' whatToBuild and acceptance, so no slice is amended while that review is open.`);
  }
  return { fields, slice };
}

/** The amend dialog body: the new whatToBuild and the new acceptance list, each only when given. */
export function amendBody(input: AmendSliceInput) {
  return [
    ...(input.whatToBuild === undefined ? [] : [`What to build:\n${input.whatToBuild}`]),
    ...(input.acceptance === undefined ? [] : [`Acceptance:\n${input.acceptance.map(item => `- ${item}`).join('\n')}`]),
  ].join('\n\n');
}

/** Replaces the slice's whatToBuild and/or whole acceptance list, rewrites its ticket and records an amend event; changes no other field. */
export async function amendSlice(ws: Workspace, run: Run, input: AmendSliceInput) {
  const { fields, slice } = await planAmend(ws, run, input);
  if (input.whatToBuild !== undefined) slice.whatToBuild = input.whatToBuild;
  if (input.acceptance !== undefined) slice.acceptance = input.acceptance;
  writeTicket(ws, run, slice);
  addEvent(run, 'amend', `slice ${slice.id}: ${fields.join(', ')}`, slice);
  return { fields, slice };
}
