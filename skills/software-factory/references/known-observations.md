# Known observations and targeted reviews

The rule for `## KNOWN OBSERVATIONS` and `## TARGETED REVIEW` in a review data file, written once for the reviewers and the validator.

## KNOWN OBSERVATIONS

The section lists the observations this run already placed (carried, deferred, fixed or left), each with its key, location and problem. It also lists observations of this slice's earlier reviews that wait for the slice's batch placement, marked `(unplaced)`; a finding repeating one is dropped as `same as <key>` like any other entry.

- Reviewer: a problem that matches an entry by location and problem is not new, whatever id you would give it. Leave it out, at any severity.
- Validator: drop a finding, of any severity, that matches an entry by location and problem, under any id, with the reason `same as <key>` (the entry's key, for example `01-r1:thermo-naming`). Match by what the finding says, not by its id. A left observation is never raised again in the run.
- An entry marked `carried to this slice: check it` is carried-in work this slice builds. A finding that it is unbuilt or wrong in this slice is not a repeat: the reviewer reports it and the validator keeps it as an ordinary finding. This holds for a fixed entry listed in `## FIX ITEMS` too: its remaining problem is the scope reviewer's `open` verdict, not a finding.
- An entry with the legacy placeholder text (location `unknown`, problem `Recorded before the run kept the text of handled observations.`) matches by its key only, never by location or problem. Never drop an unrelated finding as a repeat of a placeholder.

## TARGETED REVIEW

A review after a red review (or after an observation-only fix round) has a `## TARGETED REVIEW` section. It runs only the domains that blocked, plus bug, scope and (with seams) testing, and lists the fix diff: the commits since the earlier review and their changed new-side lines.

- Reviewer: report an observation only on a line the section lists. Report blocking findings (`critical` or `high`) anywhere in the slice diff. In the review of an observation-only round (the section says to report no observations), report no observation at all, only blocking findings anywhere in the slice diff; the scope reviewer still gives a verdict for each fix item, and another domain reports a fix item's remaining problem only at critical or high severity.
- Validator: drop every observation whose line is not listed, with the reason `outside the fix diff`; never downgrade a blocking finding into one. An observation with no line counts as inside only on a file the section lists as `(no hunk lines: file-level only)` (for example a deleted file); on a file with changed lines it is outside. The tool refuses a validation that keeps one outside. Blocking findings anywhere are kept as usual. In the review of an observation-only round, apply step 6 first (escalate an observation that breaks a numbered decision or criterion), then drop every other observation, whatever its line, with the reason `observation-only round`, and never downgrade a blocking finding into one; the tool refuses a validation that keeps or downgrades into an observation and names each id. An escalation to high stays allowed. The fix-diff-line rule above stays in force for a review after a red review.
- A green targeted review after a red review is followed by a full review of the same commit that runs only the domains the targeted review did not run; when none is left the targeted green stands as the full review. The targeted green of an observation-only round completes the slice with no full review only while the slice's full review still stands (a full green, or a full review a headless run accepted unresolved); otherwise (for example when the round started after a targeted green that followed a red review) a full review of the same commit follows, as for a red review.
