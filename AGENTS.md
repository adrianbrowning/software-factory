# Agent Instructions

This repository is an omp plugin: `src/` holds the extension and its gates, `skills/software-factory/` the
orchestrator workflow, and `agents/` the implementer, reviewer, and validator definitions. Gates belong in
`src/`, judgement in the skill and agents.

The plugin opens PRs through the user-invoked `/factory submit` command and, for a headless run, by itself as draft PRs when the run is done (or paused on red checks, for the done slices below the red one) and `headless.submission` allows it. It never merges: merging stays manual.

The /factory submit wording sits in four places. When you change it, change all four together:
- `src/index.ts`: the submit confirm dialog, key phrase "open or update one draft PR per slice".
- `src/submit.ts`: the progress line and the `submit` event, key phrase "opening or updating draft PRs".
- `src/headless-submit.ts`: the gate event and the reply, key phrase "opening or updating draft PRs".
- `skills/software-factory/SKILL.md`: section 6 (Hand over) and the headless Hand over line, key phrase "opens or updates one draft PR per slice".

The implementer test-scope wording (the implementer runs only the typecheck, the test files it touched, the test files that assert on output it changed, and the test files the repository names for its kind of change) sits in five places. When you change it, change all five together:
- `agents/factory-implementer.md`: the Running checks section.
- `src/index.ts`: the factory_next reply.
- `src/workflow.ts`: the ticket Checks section and the fix-file header.
- `skills/software-factory/SKILL.md`: section 4 step 2.
- `README.md`: the config table `checks` row.

Writing or reviewing omp event hooks, or tests that share module state: follow CODING_STANDARDS.md.

A change to a `factory_*` tool reply or to documented behavior also updates `skills/software-factory/SKILL.md`, and the README section when the README describes that command or behavior, in the same slice.

## Running tests

Prove hook or child-session behavior with a real omp run, see docs/smoke-testing.md.

When a change touches a file under .github/workflows/, run locally, in the order the workflow lists them, each `run:` command the change adds or changes that this machine can run. A local act run of the CI `check` job (`act pull_request -j check -P ubuntu-latest=catthehacker/ubuntu:act-latest --container-architecture linux/amd64`) fails at the actions/setup-node step with exit 127 (`node` not found in $PATH), so act does not prove the job. The GitHub Actions run on the PR is the first full proof of the job. Name the steps only that run proves: in the implementer report's Open list in a factory run, else in the PR body. Once the PR is open, `gh pr checks <pr> --watch` waits for that run.

Tests run on node:test, not vitest; run one test file with `sh scripts/test.sh <file>` or `pnpm run test <file>`. A raw `node --test` run of a test file fails at once unless `GIT_CONFIG_GLOBAL=/dev/null` and `GIT_CONFIG_NOSYSTEM=1` are already set, because the test files check those two variables, which the git-env preload sets.

A `src/` function is often tested in more than one test file. Its unit tests sit in its own file, for example test/workflow.test.ts for a `src/workflow.ts` function. Tool tests of the `factory_*` tool that calls it sit in test/index.test.ts and in other test/*.test.ts files. When you change a `src/` function, also run the test files of the factory tools that call it. Find them: search test/ for the quoted tool name, for example `'factory_start'`.

Lint with `pnpm run lint`, which runs shellcheck on `scripts/*.sh`, ESLint with `eslint.config.js` on `src/`, `test/` and `scripts/*-setup.ts`, and the test-file layout check in `test/layout.test.ts`.

When a change makes a `src/` file longer, adds a `src/` file, or moves code between `src/` modules, run `sh scripts/test.sh test/structure.test.ts` before committing. It enforces the 1000-line limit per `src/` file, no ticket decision citations in comments, no runtime import cycles, no re-export shims between `src/` modules, and no object-literal type assertions in `src/`, and no native `join` of `config.scratchDir` interpolated into a template literal in `src/`. It also checks that the backticked `src/` paths and camelCase names of CODING_STANDARDS.md still exist, and that a camelCase name in a sentence that names a `src/` .ts file is declared in one of the `src/` files that sentence names; paragraphs marked "past history" are exempt.

README.md prose lines and `scripts/*.sh` comment lines stay at most 120 characters. Fenced code blocks and table rows are exempt, and `test/structure.test.ts` fails for a longer line.

`test/structure.test.ts` also checks the implementer test-scope wording places: each file listed above must hold "test files that assert on output", and no other git-tracked file outside `test/` and `AGENTS.md` may. When you add or remove a place, edit the list above; the test reads it.

`test/structure.test.ts` also checks that each file in the submit list above holds the key phrase its bullet gives, so a wording change that drops a phrase in one place fails the test.

`test/structure.test.ts` also checks that the Running checks section of `agents/factory-implementer.md` holds the suffix `; echo "exit $?"`.

`test/structure.test.ts` also fails for a backtick-quoted span in a tracked file under `skills/` or `agents/` that equals a tracked file path under `src/`, `test/`, `scripts/` or `docs/`.
