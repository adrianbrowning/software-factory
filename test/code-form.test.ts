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

  it('tells invalid UTF-8 apart from other invalid UTF-8 in a valid string literal, and hashes the raw bytes', () => {
    const withByte = (byte: number) => Buffer.concat([Buffer.from("const x = '"), Buffer.from([byte]), Buffer.from("';")]);
    assert.notEqual(hash('src/x.ts', withByte(0xff)), hash('src/x.ts', withByte(0xfe)));
    assert.equal(hash('agents/a.md', 'a'), 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb');
  });

  describe('prose strings', () => {
    const same = (a: string, b: string) => assert.equal(hash('src/x.ts', a), hash('src/x.ts', b), `${a} vs ${b}`);
    const differ = (a: string, b: string) => {
      // a source that fails to parse falls back to its raw bytes, which would make the pair differ for the wrong reason
      for (const source of [a, b]) assert.equal(hash('src/x.ts', `${source}\n// c`), hash('src/x.ts', source), `${source} is hashed from its printed form`);
      assert.notEqual(hash('src/x.ts', a), hash('src/x.ts', b), `${a} vs ${b}`);
    };

    it('ignores a change in string or template text that holds a space', () => { // allow-no-assertion: the same helper asserts through assert.equal
      same("const m = 'Run the checks.';", "const m = 'Run every check.';");
      same('const m = `Review ${id} is open.`;', 'const m = `Review ${id} opened.`;');
      same('const m = `a ${x} b ${y} c`;', 'const m = `d ${x} e ${y} f`;');
      same('const m = `one two`;', 'const m = `three four`;');
    });

    it('ignores prose in call arguments, new Error arguments, object values, returns, array elements, assignments and non-comparison operands', () => { // allow-no-assertion: the differ helper asserts through assert.notEqual
      const wrap: ((t: string) => string)[] = [
        (t) => `f(${t});`,
        (t) => `throw new Error(${t});`,
        (t) => `const o = { msg: ${t} };`,
        (t) => `function g() { return ${t}; }`,
        (t) => `const a = [${t}];`,
        (t) => `let x; x = ${t};`,
        (t) => `const y = z || ${t};`,
        (t) => `const w = ${t} + n;`,
      ];
      for (const w of wrap) {
        same(w("'Run the checks.'"), w("'Run every check.'"));
        differ(w("'warning'"), w("'warn'"));
      }
    });

    it('keeps the key of a destructuring pattern and the property name of an import or export specifier', () => { // allow-no-assertion: the differ helper asserts through assert.notEqual
      differ("declare const o: any; const { 'a b': x } = o; export const v = x;", "declare const o: any; const { 'a c': x } = o; export const v = x;");
      differ("import { 'a b' as x } from './m.ts'; export const v = x;", "import { 'a c' as x } from './m.ts'; export const v = x;");
      differ("const x = 1; export { x as 'a b' };", "const x = 1; export { x as 'a c' };");
    });

    it('ignores a change in a literal type or import type argument that holds a space', () => { // allow-no-assertion: the same helper asserts through assert.equal
      same("type M = 'Run the checks.';", "type M = 'Run every check.';");
      same("type M = 'a b' | 'c d';", "type M = 'a x' | 'c y';");
      same("type T = import('./a b.ts').X;", "type T = import('./a c.ts').X;");
      same("type T = U['a b'];", "type T = U['a c'];");
    });

    it('keeps text without a space, a changed substitution, and a space added or removed', () => { // allow-no-assertion: the differ helper asserts through assert.notEqual
      differ("const m = 'warning';", "const m = 'warn';");
      differ("const m = '--no-renames';", "const m = '-M';");
      differ("const m = 'Run it';", "const m = 'Run';");
      differ('const m = `Review ${id} is open.`;', 'const m = `Review ${run} is open.`;');
    });

    it('keeps the text of a template that is a comparison operand, case label or element access, and tells prose from an empty literal', () => { // allow-no-assertion: the differ helper asserts through assert.notEqual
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

    it('keeps literal text in module specifiers, property names, element access, comparisons and case labels', () => { // allow-no-assertion: the differ helper asserts through assert.notEqual
      differ("import { a } from './a b.ts';", "import { a } from './a c.ts';");
      differ("export * from './a b.ts';", "export * from './a c.ts';");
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

  describe('import moves', () => {
    type Tree = Record<string, string>;
    const hashes = (tree: Tree) => codeHashes(Object.entries(tree).map(([path, source]) => ({ path, content: Buffer.from(source) })));
    const T = 'export const t = 1;';
    const U = 'export const u = 1;';
    const importer = (source: string, extra: Tree = {}) => hashes({ 'src/t.ts': T, 'src/u.ts': U, 'src/a.ts': 'export const a = 1; export const b = 2;', 'src/i.ts': source, ...extra })['src/i.ts'];

    it('gives the same hash to all three files when an importer imports from the declaring module and the re-export is removed', () => {
      const before = hashes({
        'src/t.ts': T,
        'src/w.ts': "export { t } from './t.ts';\nexport const w = 2;",
        'src/i.ts': "import { w } from './w.ts';\nimport { t } from './w.ts';\nexport const x = w + t;",
      });
      const after = hashes({
        'src/t.ts': T,
        'src/w.ts': 'export const w = 2;',
        'src/i.ts': "import { t } from './t.ts';\nimport { w } from './w.ts';\nexport const x = w + t;",
      });
      assert.deepEqual(after, before);
    });

    it('ignores merging, splitting and reordering imports and specifiers', () => {
      const merged = importer("import { a, b } from './a.ts';\nexport const x = a + b;");
      assert.equal(importer("import { a } from './a.ts';\nimport { b } from './a.ts';\nexport const x = a + b;"), merged);
      assert.equal(importer("import { b, a } from './a.ts';\nexport const x = a + b;"), merged);
      assert.equal(importer("import { b } from './a.ts';\nimport { a } from './a.ts';\nexport const x = a + b;"), merged);
    });

    it('resolves an `export { x as y } from` re-export to the declaring module', () => {
      const via = { 'src/w.ts': "export { t as y } from './t.ts';" };
      assert.equal(importer("import { y } from './w.ts';\nexport const x = y;", via), importer("import { t as y } from './t.ts';\nexport const x = y;", via));
    });

    it('resolves a chain of re-exports and relative paths from the importing file', () => {
      const tree = { 'src/lib/t.ts': T, 'src/lib/w.ts': "export { t } from './t.ts';", 'src/v.ts': "export { t } from './lib/w.ts';" };
      assert.equal(importer("import { t } from './v.ts';\nexport const x = t;", tree), importer("import { t } from './lib/t.ts';\nexport const x = t;", tree));
    });

    it('tells apart a local name bound to another declaration', () => {
      assert.notEqual(importer("import { a } from './a.ts';\nexport const x = a;"), importer("import { b as a } from './a.ts';\nexport const x = a;"));
    });

    it('tells apart a re-export pointed at another declaration', () => {
      const body = "import { t } from './w.ts';\nexport const x = t;";
      assert.notEqual(importer(body, { 'src/w.ts': "export { t } from './t.ts';" }), importer(body, { 'src/w.ts': "export { u as t } from './u.ts';" }));
    });

    it('tells apart a re-export pointed at another declaration for a namespace importer', () => {
      const body = "import * as ns from './w.ts';\nexport const x = ns.t;";
      assert.notEqual(importer(body, { 'src/w.ts': "export { t } from './t.ts';" }), importer(body, { 'src/w.ts': "export { u as t } from './u.ts';" }));
    });

    it('tells apart a re-export pointed at another declaration for a dynamic importer', () => {
      const body = "export const x = import('./w.ts').then(m => m.t);";
      assert.notEqual(importer(body, { 'src/w.ts': "export { t } from './t.ts';" }), importer(body, { 'src/w.ts': "export { u as t } from './u.ts';" }));
    });

    it('keeps the specifier of an external module, and of an import reached only through export *', () => {
      assert.notEqual(importer("import { readFile } from 'node:fs';"), importer("import { readFile } from 'node:fs/promises';"));
      const star = { 'src/w.ts': "export * from './t.ts';", 'src/v.ts': "export * from './t.ts';" };
      assert.notEqual(importer("import { t } from './w.ts';\nexport const x = t;", star), importer("import { t } from './v.ts';\nexport const x = t;", star));
    });

    it('tells apart a re-export pointed at another declaration behind an `export *` barrel for a named importer', () => {
      const barrel = (from: string) => ({ 'src/w.ts': "export * from './v.ts';", 'src/v.ts': from });
      const body = "import { t } from './w.ts';\nexport const x = t;";
      assert.notEqual(importer(body, barrel("export { t } from './t.ts';")), importer(body, barrel("export { u as t } from './u.ts';")));
    });

    it('tells apart a re-export pointed at another declaration behind an `export *` barrel for a namespace importer', () => {
      const barrel = (from: string) => ({ 'src/w.ts': "export * from './v.ts';", 'src/v.ts': from });
      const body = "import * as ns from './w.ts';\nexport const x = ns.t;";
      assert.notEqual(importer(body, barrel("export { t } from './t.ts';")), importer(body, barrel("export { u as t } from './u.ts';")));
    });

    it('tells apart a re-export pointed at another declaration behind an `export *` barrel for a dynamic importer', () => {
      const barrel = (from: string) => ({ 'src/w.ts': "export * from './v.ts';", 'src/v.ts': from });
      const body = "export const x = import('./w.ts').then(m => m.t);";
      assert.notEqual(importer(body, barrel("export { t } from './t.ts';")), importer(body, barrel("export { u as t } from './u.ts';")));
    });

    it('tells apart a package re-export retargeted behind an `export *` barrel for named and namespace importers', () => {
      const barrel = (pkg: string) => ({ 'src/w.ts': "export * from './v.ts';", 'src/v.ts': `export { t } from '${pkg}';` });
      for (const body of ["import { t } from './w.ts';\nexport const x = t;", "import * as ns from './w.ts';\nexport const x = ns.t;"]) {
        assert.notEqual(importer(body, barrel('pkg-a')), importer(body, barrel('pkg-b')));
      }
    });

    it('tells apart a package re-export retargeted or renamed for a direct named importer, also through a src/ chain', () => {
      const body = "import { t } from './w.ts';\nexport const x = t;";
      const direct = (from: string) => ({ 'src/w.ts': from });
      const chained = (from: string) => ({ 'src/w.ts': "export { t } from './v.ts';", 'src/v.ts': from });
      for (const files of [direct, chained]) {
        const a = importer(body, files("export { t } from 'pkg-a';"));
        assert.notEqual(a, importer(body, files("export { t } from 'pkg-b';")));
        assert.notEqual(a, importer(body, files("export { u as t } from 'pkg-a';")));
      }
    });

    it('tells apart an `export *` of a package retargeted, directly or through a src/ chain, for named, namespace and dynamic importers', () => {
      const bodies = ["import { t } from './w.ts';\nexport const x = t;", "import * as ns from './w.ts';\nexport const x = ns.t;", "export const x = import('./w.ts').then(m => m.t);"];
      const direct = (pkg: string) => ({ 'src/w.ts': `export * from '${pkg}';` });
      const chained = (pkg: string) => ({ 'src/w.ts': "export * from './v.ts';", 'src/v.ts': `export * from '${pkg}';` });
      for (const files of [direct, chained]) for (const body of bodies) assert.notEqual(importer(body, files('pkg-a')), importer(body, files('pkg-b')));
    });

    it('lets an explicit export shadow a star export of the same name in a namespace importer', () => {
      const ns = "import * as ns from './w.ts';\nexport const x = ns.t;";
      const shadowed = (star: string) => ({ 'src/w.ts': "export * from './v.ts';\nexport const t = 5;", 'src/v.ts': star });
      assert.equal(importer(ns, shadowed("export { t } from './t.ts';")), importer(ns, shadowed("export { u as t } from './u.ts';")));
    });

    it('keeps the importer specifier and name when the name does not resolve to a src/ declaration', () => {
      const body = (from: string) => `import { t } from '${from}';\nexport const x = t;`;
      // a re-export ending at a package: importing through it differs from importing the package directly
      const pkg = { 'src/w.ts': "export { t } from 'node:fs';" };
      assert.notEqual(importer(body('./w.ts'), pkg), importer(body('node:fs'), pkg));
      // a name the module does not declare
      assert.notEqual(importer(body('./w.ts'), { 'src/w.ts': 'export const w = 1;' }), importer(body('./v.ts'), { 'src/w.ts': 'export const w = 1;', 'src/v.ts': 'export const w = 1;' }));
      // cyclic re-exports terminate and keep the specifier
      const cycle = { 'src/w.ts': "export { t } from './v.ts';", 'src/v.ts': "export { t } from './w.ts';" };
      assert.notEqual(importer(body('./w.ts'), cycle), importer(body('./v.ts'), cycle));
    });

    it('tells apart a declaration moved to another module, and a side-effect import of another file', () => {
      const moved = { 'src/u.ts': 'export const a = 1;' };
      assert.notEqual(importer("import { a } from './a.ts';\nexport const x = a;", moved), importer("import { a } from './u.ts';\nexport const x = a;", moved));
      assert.notEqual(importer("import './t.ts';"), importer("import './u.ts';"));
    });

    it('gives the same hash for functions, classes, types and a default export imported through a re-export or from the declaring module', () => {
      const d = { 'src/d.ts': 'export function f() {}\nexport class C {}\nexport type Ty = number;\nexport default 1;' };
      const w = { ...d, 'src/w.ts': "export { f, C, Ty } from './d.ts';\nexport { default as dflt } from './d.ts';" };
      const body = (from: string, dflt: string) => `import { f, C } from '${from}';\nimport type { Ty } from '${from}';\n${dflt}\nexport const x = [f, C, dv] as unknown as Ty;`;
      assert.equal(
        importer(body('./w.ts', "import { dflt as dv } from './w.ts';"), w),
        importer(body('./d.ts', "import dv from './d.ts';"), w),
      );
    });

    it('tells apart an `import type` from an `import` of the same name', () => {
      const d = { 'src/d.ts': 'export type Ty = number;' };
      assert.notEqual(importer("import type { Ty } from './d.ts';\nexport const x: Ty = 1;", d), importer("import { Ty } from './d.ts';\nexport const x: Ty = 1;", d));
    });
  });

  describe('compare-hash gaps', () => {
    type Tree = Record<string, string>;
    const hashes = (tree: Tree) => codeHashes(Object.entries(tree).map(([path, source]) => ({ path, content: Buffer.from(source) })));

    it('tells apart an import with empty braces that is added, removed or retargeted, also type-only', () => {
      const importer = (source: string) => hashes({ 'src/x.ts': 'export const x = 1;', 'src/y.ts': 'export const y = 1;', 'src/i.ts': `${source}\nexport const v = 1;` })['src/i.ts'];
      for (const kind of ['import', 'import type']) {
        const base = importer(`${kind} {} from './x.ts';`);
        assert.notEqual(base, importer(''));
        assert.notEqual(base, importer(`${kind} {} from './y.ts';`));
      }
      assert.equal(importer("import {} from './x.ts';"), importer("import './x.ts';"));
    });

    it('gives the same importer hash through `export { y } from` and from the module with a local `export { x as y }`', () => {
      const t = 'const x = 1; export { x as y };';
      const through = hashes({ 'src/t.ts': t, 'src/w.ts': "export { y } from './t.ts';", 'src/i.ts': "import { y } from './w.ts';\nexport const v = y;" })['src/i.ts'];
      const direct = hashes({ 'src/t.ts': t, 'src/w.ts': "export { y } from './t.ts';", 'src/i.ts': "import { y } from './t.ts';\nexport const v = y;" })['src/i.ts'];
      assert.equal(through, direct);
    });

    it('tells apart one of two `export *` branches retargeted, for namespace and named importers', () => {
      const importer = (body: string, b: string) => hashes({
        'src/t.ts': 'export const t = 1;',
        'src/u.ts': 'export const u = 1;',
        'src/a.ts': "export { t } from './t.ts';",
        'src/b.ts': b,
        'src/w.ts': "export * from './a.ts'; export * from './b.ts';",
        'src/i.ts': body,
      })['src/i.ts'];
      for (const body of ["import * as ns from './w.ts';\nexport const v = ns.t;", "import { t } from './w.ts';\nexport const v = t;"]) {
        assert.notEqual(importer(body, "export { t } from './t.ts';"), importer(body, "export { u as t } from './u.ts';"));
      }
    });

    it('treats two `export *` branches that reach one binding through different aliases as the same, and keeps hashes across a rename', () => {
      const tree = (name: string, other: string, w = "export * from './a.ts'; export * from './b.ts';") => hashes({
        'src/t.ts': `const ${name} = 1; export { ${name} as p, ${name} as q };`,
        'src/u.ts': `export const ${other} = 1;`,
        'src/a.ts': "export { p as t } from './t.ts';",
        'src/b.ts': "export { q as t } from './t.ts';",
        'src/c.ts': `export { ${other} as t } from './u.ts';`,
        'src/w.ts': w,
        'src/v.ts': "export * from './a.ts'; export * from './c.ts';",
        'src/i.ts': "import { t } from './w.ts';\nimport * as ns from './v.ts';\nexport const r = [t, ns.t];",
      });
      assert.deepEqual(tree('x', 'u'), tree('y', 'u'));
      assert.deepEqual(tree('x', 'u'), tree('x', 'v'));
      assert.equal(tree('x', 'u')['src/i.ts'], tree('x', 'u', "export * from './a.ts';")['src/i.ts']);
    });
  });

  describe('pure symbol renames', () => {
    type Tree = Record<string, string>;
    const hashes = (tree: Tree) => codeHashes(Object.entries(tree).map(([path, source]) => ({ path, content: Buffer.from(source) })));
    const one = (source: string) => hash('src/x.ts', source);

    it('keeps every hash when a function is renamed at its declaration, its import specifier and its uses', () => {
      const before = hashes({ 'src/a.ts': 'export function run() { return 1; }', 'src/b.ts': "import { run } from './a.ts';\nexport const v = run() + run();" });
      const after = hashes({ 'src/a.ts': 'export function go() { return 1; }', 'src/b.ts': "import { go } from './a.ts';\nexport const v = go() + go();" });
      assert.deepEqual(after, before);
    });

    it('keeps the hash when a local, a parameter, a type alias or an import local name is renamed with its uses', () => {
      assert.equal(one('const a = 1; export const b = a + a;'), one('const z = 1; export const b = z + z;'));
      assert.equal(one('export function f(p: number) { return p * p; }'), one('export function f(q: number) { return q * q; }'));
      assert.equal(one('type T = number; export const v: T = 1;'), one('type U = number; export const v: U = 1;'));
      const tree = (local: string) => hashes({ 'src/a.ts': 'export const a = 1;', 'src/b.ts': `import { a as ${local} } from './a.ts';\nexport const v = ${local};` });
      assert.deepEqual(tree('x'), tree('y'));
    });

    it('keeps the hash when a class, an interface, an enum, a destructured element with a property name or an `export { a as v }` variable is renamed with its uses', () => {
      assert.equal(one('class A {} export const v = new A();'), one('class B {} export const v = new B();'));
      assert.equal(one('interface I { n: number } declare const o: I; export const v: I = o;'), one('interface J { n: number } declare const o: J; export const v: J = o;'));
      assert.equal(one('enum E { A } export const v = E.A;'), one('enum F { A } export const v = F.A;'));
      assert.equal(one('declare const o: any; const { p: x } = o; export const v = x + x;'), one('declare const o: any; const { p: y } = o; export const v = y + y;'));
      assert.equal(one('const a = 1; export { a as v };'), one('const b = 1; export { b as v };'));
    });

    it('changes the hash for a renamed property, shorthand property, destructured name, shadowing rename and outside name', () => {
      assert.notEqual(one('interface R { slices: number }\ndeclare const run: R; export const v = run.slices;'), one('interface R { items: number }\ndeclare const run: R; export const v = run.items;'));
      assert.notEqual(one('const x = 1; export const o = { x };'), one('const y = 1; export const o = { y };'));
      assert.notEqual(one('declare const o: any; const { x } = o; export { x };'), one('declare const o: any; const { y } = o; export { y };'));
      assert.notEqual(one('const a = 1; export function f(b) { return a }'), one('const a = 1; export function f(a) { return a }'));
      const fs = (name: string) => hashes({ 'src/x.ts': `import { ${name} } from 'node:fs';\nexport const v = ${name};` })['src/x.ts'];
      assert.notEqual(fs('readFileSync'), fs('readFile'));
    });

    it('still changes the hash for a file rename and for a renamed string without a space', () => {
      const importerOf = (file: string) => hashes({ [`src/${file}.ts`]: 'export const a = 1;', 'src/b.ts': `import { a } from './${file}.ts';\nexport const v = a;` })['src/b.ts'];
      assert.notEqual(importerOf('a'), importerOf('c'));
      assert.notEqual(one("declare function addEvent(r: unknown, k: string): void; addEvent(1, 'fix-observations');"), one("declare function addEvent(r: unknown, k: string): void; addEvent(1, 'fix-after-green');"));
    });

    it('changes the hash for a renamed constructor parameter property but not for an ordinary parameter', () => {
      assert.notEqual(one('export class C { constructor(public x: number) {} }'), one('export class C { constructor(public y: number) {} }'));
      assert.notEqual(one('export class C { constructor(readonly x: number) {} }'), one('export class C { constructor(readonly y: number) {} }'));
      assert.equal(one('export class C { constructor(x: number) { this.v = x; } v = 0; }'), one('export class C { constructor(y: number) { this.v = y; } v = 0; }'));
    });

    it('keeps every hash when a function is renamed at its declaration, import and uses through an `export *` barrel', () => {
      const tree = (name: string) => hashes({ 'src/a.ts': `export function ${name}() {}`, 'src/w.ts': "export * from './a.ts';", 'src/b.ts': `import { ${name} } from './w.ts';\n${name}();` });
      assert.deepEqual(tree('go'), tree('run'));
    });

    it('changes the importer hash when the barrel is retargeted or the starred declaration is replaced', () => {
      const tree = (barrel: string, a: string) => hashes({ 'src/a.ts': a, 'src/c.ts': 'export function run() {}', 'src/w.ts': barrel, 'src/b.ts': "import { run } from './w.ts';\nrun();" })['src/b.ts'];
      const base = tree("export * from './a.ts';", 'export function run() {}');
      assert.notEqual(tree("export * from './c.ts';", 'export function run() {}'), base);
      assert.notEqual(tree("export * from './a.ts';", 'export function other() {} export function run() {}'), base);
    });
  });
});
