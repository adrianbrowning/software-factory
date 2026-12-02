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
});
