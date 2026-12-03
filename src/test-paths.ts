/** The path rule for a test file: a path under a `test`, `tests`, `spec`, `specs` or `__tests__` directory, a file name ending in `.`, `_` or `-` followed by `test` or `spec` and an extension (`a.test.ts`, `a_test.go`, `a-spec.ts`), or a `test_` prefixed file. */
export const TEST_PATH = /(^|\/)(__tests__|tests?|specs?)\/|[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+$/;

/** The test-file-name rule of the test-only check mode: the file-name forms of `TEST_PATH` (`a.test.ts`, `a_test.go`, `a-spec.ts`, `test_a.py`) and no directory form, so a helper or fixture under `test/` does not match. */
export const TEST_FILE_NAME = /[._-](test|spec)\.[^/]+$|(^|\/)test_[^/]+$/;

/** The test file paths a text names, each once in first-seen order: each maximal run of path characters (letters, digits, `_`, `@`, `.`, `/`, `-`) with its leading and trailing dots removed, kept when `TEST_FILE_NAME` matches it. A glob whose dot form follows the `*` (`*.test.ts`, `test/a*.test.ts`) names no path, and neither does a helper under `test/`; but `*` is not a path character, so the fragment after a `*` in an underscore or dash form (`pkg/*_test.go` gives `_test.go`, `src/a*-spec.ts` gives `-spec.ts`) is itself kept as a named path. */
export function namedTestFiles(text: string) {
  const paths = new Set<string>();
  for (const [token] of text.matchAll(/[A-Za-z0-9_@./-]+/g)) {
    const path = token.replace(/^\.+|\.+$/g, '');
    if (TEST_FILE_NAME.test(path)) paths.add(path);
  }
  return [...paths];
}
