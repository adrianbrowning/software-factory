import { isPluginRepo } from './self-host.ts';

const README = 'README.md';
const SKILL = 'skills/software-factory/SKILL.md';

/**
 * The `## PAIRED DOCS` section of a review data file, or '' when it does not apply. It applies in the software-factory
 * plugin repository when the slice diff's changed paths hold exactly one of README.md and skills/software-factory/SKILL.md:
 * the scope reviewer then checks whether the unchanged file needed a change too. The section ends with a blank line.
 */
export function pairedDocsSection(root: string, changedPaths: string[]) {
  const readme = changedPaths.includes(README);
  const skill = changedPaths.includes(SKILL);
  if (readme === skill || !isPluginRepo(root)) return '';
  const [changed, unchanged] = readme ? [README, SKILL] : [SKILL, README];
  return `## PAIRED DOCS\n\nThis slice's diff changes \`${changed}\` but not \`${unchanged}\`. Repository rule: a change to a factory_* tool reply or to documented behavior also updates \`${SKILL}\`, and \`${README}\` when the README describes that command or behavior, in the same slice. Scope reviewer: read the hunks of \`${changed}\` and check whether \`${unchanged}\` needed a change too.\n\n`;
}
