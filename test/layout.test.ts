import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, it } from 'node:test';
import './git-env-guard.ts';

const TESTS = fileURLToPath(new URL('./', import.meta.url));

const testFiles = readdirSync(TESTS)
  .filter(name => name.endsWith('.ts'))
  .sort()
  .map(name => ({ name, source: readFileSync(join(TESTS, name), 'utf8') }));

const TEST_CALLEES = new Set(['it', 'test', 'describe']);
const OPENERS = new Map([[ts.SyntaxKind.CloseBraceToken, ts.SyntaxKind.OpenBraceToken], [ts.SyntaxKind.CloseParenToken, ts.SyntaxKind.OpenParenToken], [ts.SyntaxKind.CloseBracketToken, ts.SyntaxKind.OpenBracketToken]]);

function isTestCallStatement(node: ts.Node): boolean {
  if (!ts.isExpressionStatement(node) || !ts.isCallExpression(node.expression)) return false;
  const callee = node.expression.expression;
  const head = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
  return ts.isIdentifier(head) && TEST_CALLEES.has(head.text);
}

/**
 * One message per layout slip in the {name, source} files, in file then line order, prefixed `test/<name>`: a closing `}`, `)` or `]`
 * that starts its line and whose leading whitespace differs from that of the line of its opening bracket (the message shows
 * only the counts, so equal counts mean the same width in different tab/space characters), and a sibling it/test/describe call
 * (member forms such as `it.skip` included; `t.test` is not) with no blank line after the call above it.
 */
export function testLayoutProblems(files: { name: string; source: string }[]): string[] {
  return files.flatMap(({ name, source }) => {
    const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
    const starts = sf.getLineStarts();
    const lines = starts.map((start, i) => source.slice(start, starts[i + 1] ?? source.length).replace(/[\r\n\u2028\u2029]+$/, ''));
    const found: { line: number; order: number; message: string }[] = [];
    const indent = (line: number) => /^[^\S\r\n]*/.exec(lines[line] ?? '')![0];
    const visit = (node: ts.Node) => {
      const kids = node.getChildren(sf);
      const open: ts.Node[] = [];
      for (const kid of kids) {
        if (kid.kind === ts.SyntaxKind.OpenBraceToken || kid.kind === ts.SyntaxKind.OpenParenToken || kid.kind === ts.SyntaxKind.OpenBracketToken) {
          open.push(kid);
        } else if (OPENERS.has(kid.kind)) {
          const idx = open.findLastIndex(o => o.kind === OPENERS.get(kid.kind));
          const opener = idx === -1 ? undefined : open.splice(idx, 1)[0]!;
          if (!opener) continue;
          const at = kid.getStart(sf);
          const closeLine = sf.getLineAndCharacterOfPosition(at).line;
          const openLine = sf.getLineAndCharacterOfPosition(opener.getStart(sf)).line;
          if (openLine >= closeLine || source.slice(sf.getPositionOfLineAndCharacter(closeLine, 0), at).trim() !== '') continue;
          const n = indent(closeLine);
          const m = indent(openLine);
          if (n !== m) {
            found.push({ line: closeLine + 1, order: found.length, message: `test/${name}:${closeLine + 1}: closing ${kid.getText(sf)} is indented ${n.length}, but the line of its opening ${opener.getText(sf)} is indented ${m.length}` });
          }
        }
      }
      const statements = ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node) ? node.statements : undefined;
      if (statements) {
        for (let i = 1; i < statements.length; i++) {
          const prev = statements[i - 1]!;
          const next = statements[i]!;
          if (!isTestCallStatement(prev) || !isTestCallStatement(next)) continue;
          const afterPrev = sf.getLineAndCharacterOfPosition(prev.end).line + 1;
          if ((lines[afterPrev] ?? '').trim() === '') continue;
          const line = sf.getLineAndCharacterOfPosition(next.getStart(sf)).line + 1;
          found.push({ line, order: found.length, message: `test/${name}:${line}: no blank line between this call and the it, test or describe call above it` });
        }
      }
      for (const kid of kids) visit(kid);
    };
    visit(sf);
    return found.sort((a, b) => a.line - b.line || a.order - b.order).map(p => p.message);
  });
}

describe('testLayoutProblems', () => {
  const one = (source: string) => testLayoutProblems([{ name: 'a.test.ts', source }]);
  it('flags a closer indented differently from its opener, for each bracket kind', () => {
    assert.deepEqual(one("it('a', () => {\n  x();\n });"), ['test/a.test.ts:3: closing } is indented 1, but the line of its opening { is indented 0']);
    assert.deepEqual(one("it('a', () => {\n  x();\n});"), []);
    assert.deepEqual(one('f(\n  1,\n );'), ['test/a.test.ts:3: closing ) is indented 1, but the line of its opening ( is indented 0']);
    assert.deepEqual(one('const a = [\n  1,\n ];'), ['test/a.test.ts:3: closing ] is indented 1, but the line of its opening [ is indented 0']);
    assert.deepEqual(one(' \tf(\n  1,\n  );'), ['test/a.test.ts:3: closing ) is indented 2, but the line of its opening ( is indented 2']);
  });

  it('counts every leading whitespace character other than a line break, such as a no-break space', () => {
    assert.deepEqual(one("it('a', () => {\n\u00a0 x();\n\u00a0});"), ['test/a.test.ts:3: closing } is indented 1, but the line of its opening { is indented 0']);
    assert.deepEqual(one("\u00a0it('a', () => {\n\u00a0 x();\n});"), ['test/a.test.ts:3: closing } is indented 0, but the line of its opening { is indented 1']);
    assert.deepEqual(one("\u00a0it('a', () => {\n\u00a0 x();\n\u00a0});"), []);
    assert.deepEqual(one("it('a', () => {\n  x();\u2028 });"), ['test/a.test.ts:3: closing } is indented 1, but the line of its opening { is indented 0']);
  });

  it('ignores closers that do not start their line, one-line pairs, template spans and bracket text in strings and comments', () => {
    assert.deepEqual(one('f(\n  1);\nconst a = { b: 1 };\nconst s = `x ${\n    1\n  } y`;\nconst t = "}";\n// });\n/* \n )\n */'), []);
  });

  it('flags adjacent sibling it, test and describe calls with no blank line, at the later call line', () => {
    assert.deepEqual(one("it('a', f);\nit('b', g);"), ['test/a.test.ts:2: no blank line between this call and the it, test or describe call above it']);
    assert.deepEqual(one("it('a', f);\n// note\nit('b', g);"), ['test/a.test.ts:3: no blank line between this call and the it, test or describe call above it']);
    assert.deepEqual(one("it.skip('a', f);\ndescribe.only('b', g);"), ['test/a.test.ts:2: no blank line between this call and the it, test or describe call above it']);
  });

  it('accepts a blank line, a non-test statement above, t.test subtests and blank-separated nested calls, and flags nested slips', () => {
    assert.deepEqual(one("it('a', f);\n\nit('b', g);"), []);
    assert.deepEqual(one("const x = 1;\nit('b', g);"), []);
    assert.deepEqual(one("t.test('a', f);\nt.test('b', g);"), []);
    assert.deepEqual(one("describe('d', () => {\n  it('a', f);\n\n  it('b', g);\n});"), []);
    assert.deepEqual(one("describe('d', () => {\n  it('a', f);\n  it('b', g);\n});"), ['test/a.test.ts:3: no blank line between this call and the it, test or describe call above it']);
    assert.deepEqual(one("it('a', () => {\n  x();\n});\nit('b', g);"), ['test/a.test.ts:4: no blank line between this call and the it, test or describe call above it']);
    assert.deepEqual(one("it('a', () => {\n  x();\n});\n\nit('b', g);"), []);
    assert.deepEqual(one("it('a', f);\n  \nit('b', g);"), []);
  });

  it('names each file and orders problems by file then line', () => {
    assert.deepEqual(testLayoutProblems([
      { name: 'a.test.ts', source: "it('a', f);\nit('b', g);\nit('c', g);" },
      { name: 'b.test.ts', source: "it('a', f);\nit('b', g);" },
    ]), [
      'test/a.test.ts:2: no blank line between this call and the it, test or describe call above it',
      'test/a.test.ts:3: no blank line between this call and the it, test or describe call above it',
      'test/b.test.ts:2: no blank line between this call and the it, test or describe call above it',
    ]);
  });

  it('orders a closer slip after the earlier-line blank-line slip the walk finds later', () => {
    assert.deepEqual(one("describe('d', () => {\n  it('a', f);\n  it('b', g);\n });"), [
      'test/a.test.ts:3: no blank line between this call and the it, test or describe call above it',
      'test/a.test.ts:4: closing } is indented 1, but the line of its opening { is indented 0',
    ]);
  });
});

describe('layout of test/', () => {
  it('has no layout slips: closers indented as their openers, a blank line between sibling it/test/describe calls', () => {
    assert.deepEqual(testLayoutProblems(testFiles), []);
  });
});
