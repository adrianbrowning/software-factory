import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { codeHashes } from '../src/code-form.ts';
import './git-env-guard.ts';

const hash = (path: string, source: string | Uint8Array) => codeHashes([{ path, content: typeof source === 'string' ? Buffer.from(source) : source }])[path];

describe('codeHashes', () => {
  it('ignores comments and indentation in a src/ .ts file', () => {
    const base = hash('src/x.ts', '/** one */\nfunction f() {\n  return 1;\n}\n');
    assert.equal(hash('src/x.ts', '/** reworded */\n// added\n/* block */\nfunction f() {\n      return 1;\n}\n'), base);
  });

  it('keeps token changes and automatic semicolon insertion changes', () => {
    assert.notEqual(hash('src/x.ts', 'const a = one;'), hash('src/x.ts', 'const a = two;'));
    assert.notEqual(hash('src/x.ts', 'function g() { return\nx }'), hash('src/x.ts', 'function g() { return x }'));
  });

  it('handles a src/ .d.ts declaration file: comments ignored, tokens kept', () => {
    assert.equal(hash('src/a.d.ts', '// one\ndeclare const x: number;'), hash('src/a.d.ts', 'declare const x: number; /* two */'));
    assert.notEqual(hash('src/a.d.ts', 'declare const x: number;'), hash('src/a.d.ts', 'declare const x: string;'));
  });

  it('compares raw content for agents/, non-.ts src/ files and files with syntax errors', () => {
    assert.notEqual(hash('agents/a.md', 'a <!-- one -->'), hash('agents/a.md', 'a <!-- two -->'));
    assert.notEqual(hash('src/x.js', '// one'), hash('src/x.js', '// two'));
    assert.notEqual(hash('src/x.ts', 'const a = ; // one'), hash('src/x.ts', 'const a = ; // two'));
  });

  it('tells apart non-ASCII token changes', () => {
    assert.notEqual(hash('src/x.ts', "const a = 'é';"), hash('src/x.ts', "const a = 'ê';"));
  });

  it('tells invalid UTF-8 apart from valid text with the same latin1 reading, and hashes the raw bytes', () => {
    assert.notEqual(hash('src/x.ts', Buffer.from([0xff])), hash('src/x.ts', Buffer.from([0xc3, 0xbf])));
    assert.equal(hash('agents/a.md', 'a'), 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb');
  });

  describe('prose strings', () => {
    const same = (a: string, b: string) => assert.equal(hash('src/x.ts', a), hash('src/x.ts', b), `${a} vs ${b}`);
    const differ = (a: string, b: string) => assert.notEqual(hash('src/x.ts', a), hash('src/x.ts', b), `${a} vs ${b}`);

    it('ignores a change in string or template text that holds a space', () => {
      same("const m = 'Run the checks.';", "const m = 'Run every check.';");
      same('const m = `Review ${id} is open.`;', 'const m = `Review ${id} opened.`;');
      same('const m = `a ${x} b ${y} c`;', 'const m = `d ${x} e ${y} f`;');
      same('const m = `one two`;', 'const m = `three four`;');
    });

    it('ignores a change in a literal type or import type argument that holds a space', () => {
      same("type M = 'Run the checks.';", "type M = 'Run every check.';");
      same("type M = 'a b' | 'c d';", "type M = 'a x' | 'c y';");
      same("type T = import('./a b.ts').X;", "type T = import('./a c.ts').X;");
      same("type T = U['a b'];", "type T = U['a c'];");
    });

    it('keeps text without a space, a changed substitution, and a space added or removed', () => {
      differ("const m = 'warning';", "const m = 'warn';");
      differ("const m = '--no-renames';", "const m = '-M';");
      differ("const m = 'Run it';", "const m = 'Run';");
      differ('const m = `Review ${id} is open.`;', 'const m = `Review ${run} is open.`;');
    });

    it('keeps the text of a template that is a comparison operand, case label or element access, and tells prose from an empty literal', () => {
      const wrap: ((t: string) => string)[] = [
        (t) => `const v = x === ${t};`,
        (t) => `const v = ${t} !== x;`,
        (t) => `const v = o[${t}];`,
        (t) => `switch (k) { case ${t}: break; }`,
      ];
      const pairs = [
        ['`a ${id} b`', '`c ${id} b`'],
        ['`a ${id} b`', '`a ${id} d`'],
        ['`a ${x} b ${y} c`', '`a ${x} d ${y} c`'],
        ['`a ${x} b ${y} c`', '`d ${x} b ${y} c`'],
        ['`a ${x} b ${y} c`', '`a ${x} b ${y} d`'],
      ] as const;
      for (const w of wrap) for (const [a, b] of pairs) differ(w(a), w(b));
      differ("const m = 'Run it now';", "const m = '';");
      differ('const m = `a ${x} b`;', 'const m = `${x}`;');
    });

    it('keeps literal text in module specifiers, property names, element access, comparisons and case labels', () => {
      differ("import { a } from './a b.ts';", "import { a } from './a c.ts';");
      differ("export { a } from './a b.ts';", "export { a } from './a c.ts';");
      differ("const m = import('./a b.ts');", "const m = import('./a c.ts');");
      differ("const o = { 'a b': 1 };", "const o = { 'a c': 1 };");
      differ("class C { 'a b' = 1; }", "class C { 'a c' = 1; }");
      differ("interface I { 'a b': number }", "interface I { 'a c': number }");
      differ("type T = { 'a b': number };", "type T = { 'a c': number };");
      differ("enum E { 'a b' = 1 }", "enum E { 'a c' = 1 }");
      differ("const v = o['a b'];", "const v = o['a c'];");
      for (const op of ['===', '!==', '==', '!=']) {
        differ(`const v = kind ${op} 'a b';`, `const v = kind ${op} 'a c';`);
        differ(`const v = 'a b' ${op} kind;`, `const v = 'a c' ${op} kind;`);
      }
      differ("switch (k) { case 'a b': break; }", "switch (k) { case 'a c': break; }");
      for (const op of ['===', '!==', '==', '!=']) {
        differ(`const v = kind ${op} ('a b');`, `const v = kind ${op} ('a c');`);
        differ(`const v = ('a b') ${op} kind;`, `const v = ('a c') ${op} kind;`);
      }
      differ("const v = kind === ('a b' as const);", "const v = kind === ('a c' as const);");
      differ("const v = o[('a b')];", "const v = o[('a c')];");
      differ("switch (k) { case ('a b'): break; }", "switch (k) { case ('a c'): break; }");
      differ("const v = kind === ('a b' satisfies string);", "const v = kind === ('a c' satisfies string);");
      differ("const v = kind === <string>'a b';", "const v = kind === <string>'a c';");
      differ("const v = o['a b'!];", "const v = o['a c'!];");
      differ("const v = kind === (('a b' as const)!);", "const v = kind === (('a c' as const)!);");
      same("const m = (('a b' as const));", "const m = (('a c' as const));");
    });
  });
});
