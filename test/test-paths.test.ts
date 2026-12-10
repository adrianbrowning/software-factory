import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { namedTestFiles } from '../src/test-paths.ts';
import './git-env-guard.ts';

describe('namedTestFiles', () => {
  it('finds each test file path of a sentence and drops the period after the last one', () => {
    assert.deepEqual(namedTestFiles('pass unchanged: test/submit.test.ts, test/deferred.test.ts and test/retro-dialog.test.ts.'), [
      'test/submit.test.ts',
      'test/deferred.test.ts',
      'test/retro-dialog.test.ts',
    ]);
  });

  it('finds a path in backticks and a path in parentheses', () => {
    assert.deepEqual(namedTestFiles('`test/a.test.ts` (and pkg/a_test.go)'), ['test/a.test.ts', 'pkg/a_test.go']);
  });

  it('keeps a path once, at its first position', () => {
    assert.deepEqual(namedTestFiles('test/a.test.ts: pins x, and test/a.test.ts again'), ['test/a.test.ts']);
  });

  it('finds the test_ prefix and the -spec suffix forms', () => {
    assert.deepEqual(namedTestFiles('tests/test_a.py and src/a-spec.ts'), ['tests/test_a.py', 'src/a-spec.ts']);
  });

  it('keeps the fragment after a `*` of an underscore or dash glob, because `*` splits the token', () => {
    assert.deepEqual(namedTestFiles('pkg/*_test.go and src/a*-spec.ts'), ['_test.go', '-spec.ts']);
  });

  for (const text of ['test/helpers.ts keeps fakeGh', 'every *.test.ts file', 'test/submit*.test.ts', 'no src/ file changes']) {
    it(`finds no path in '${text}'`, () => {
      assert.deepEqual(namedTestFiles(text), []);
    });
  }
});
