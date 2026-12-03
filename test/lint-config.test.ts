import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, it } from 'node:test';
import './git-env-guard.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const eslint = new ESLint({ cwd: ROOT });

async function lint(text: string, filePath: string) {
  const [result] = await eslint.lintText(text, { filePath });
  assert.ok(result);
  return result.messages;
}

describe('eslint.config.js', () => {
  for (const filePath of ['src/lint-probe.ts', 'test/lint-probe.test.ts', 'scripts/lint-probe-setup.ts']) {
    it(`rejects an unused variable in ${filePath}`, async () => {
      const messages = await lint('// probe\n\nconst gh = 1;\n', filePath);
      assert.equal(messages.length, 1);
      assert.deepEqual(
        messages.map(({ ruleId, severity, line }) => ({ ruleId, severity, line })),
        [{ ruleId: '@typescript-eslint/no-unused-vars', severity: 2, line: 3 }],
      );
    });
  }

  for (const [name, text] of [
    ['using binding', 'declare function issueGh(): Disposable;\nusing _gh = issueGh();\n'],
    ['rest sibling', 'declare const x: { line: number; a: number };\nconst { line: _line, ...rest } = x;\nconsole.log(rest);\n'],
    ['arrow destructuring', 'export const strip = ({ version: _version, ...run }: { version: number; a: number }) => run;\n'],
    ['array destructuring', 'declare const xs: number[];\nconst [_first, second] = xs;\nconsole.log(second);\n'],
    ['caught error', 'try {\n  JSON.parse("");\n} catch (_error) {\n  console.log(1);\n}\n'],
    ['parameter', 'export function f(used: number, _unused: number) {\n  return used;\n}\n'],
  ] as const) {
    it(`accepts an underscore-named unused ${name}`, async () => {
      assert.deepEqual(await lint(text, 'test/lint-probe.test.ts'), []);
    });
  }

  it('rejects an unused parameter without an underscore', async () => {
    const messages = await lint('export function f(used: number, unused: number) {\n  return used;\n}\n', 'test/lint-probe.test.ts');
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.ruleId, '@typescript-eslint/no-unused-vars');
    assert.match(messages[0]!.message, /'unused'/);
  });

  it('rejects an unused parameter without an underscore that precedes a used one', async () => {
    const messages = await lint('export function f(unused: number, used: number) {\n  return used;\n}\n', 'test/lint-probe.test.ts');
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.ruleId, '@typescript-eslint/no-unused-vars');
    assert.match(messages[0]!.message, /'unused'/);
  });
});
