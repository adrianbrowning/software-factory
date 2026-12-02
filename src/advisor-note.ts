/** The first section of a review data file: it asks an omp advisor that watches a domain reviewer or the review validator to scope its notes to the role of that agent. */
export const REVIEW_ADVISOR_SECTION = `## FOR THE ADVISOR

This note is for an advisor that watches a domain reviewer (factory-reviewer) or the review validator (factory-review-validator). Scope each note to the role of the agent you watch, and send that agent no note that asks for work outside its role.

For a domain reviewer: it reviews only the domain its task names and submits its findings with factory_review_submit. Only the scope reviewer gives fix item verdicts (fixItems). It loads only the skills its reference file names, through \`skill://<name>\`; when such a skill is not installed, it does what its reference file says. Do not send a reviewer to a skill file by a path such as \`~/.claude/skills/<name>\`.

For the validator: it checks the submitted findings and records them with factory_review_validate. Do not ask it to run a domain review, to give fix item verdicts (the scope reviewer gives them in fixItems of factory_review_submit), or to call factory_review_submit, which is not one of its tools.

A domain findings file with an empty findings list is a valid submission, also when every domain submitted an empty list (for example in a targeted review). It is no reason to ask the validator to review a domain.

`;
