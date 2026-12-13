import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, it } from 'node:test';
import { initRepo, tempDir } from './helpers.ts';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const MAX_LINES = 1000;
const TESTS = fileURLToPath(new URL('./', import.meta.url));
const TICKET_DECISION = /decisions? \d+/i;
type Comment = { line: number; pos: number; text: string };

/** The content of every listed path under `root` that exists, whatever its extension; binary files are decoded too, so an ASCII phrase in them is still found. */
function contentsOfFiles(root: string, paths: string[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const path of paths) {
    if (!path || !existsSync(join(root, path))) continue;
    const buffer = readFileSync(join(root, path));
    found.set(path, buffer.toString('utf8'));
  }
  return found;
}

/** Every `//` comment and block comment in `source` with its first line. String, template and regex literals are not comments. */
export function commentsOf(source: string): Comment[] {
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const found = new Map<number, Comment>();
  const add = (ranges: ts.CommentRange[] | undefined) => {
    for (const range of ranges ?? []) {
      found.set(range.pos, { line: file.getLineAndCharacterOfPosition(range.pos).line + 1, pos: range.pos, text: source.slice(range.pos, range.end) });
    }
  };
  const visit = (node: ts.Node) => {
    add(ts.getLeadingCommentRanges(source, node.getFullStart()));
    add(ts.getTrailingCommentRanges(source, node.getEnd()));
    for (const child of node.getChildren(file)) visit(child);
  };
  visit(file);
  return [...found.values()].sort((a, b) => a.line - b.line);
}

/** One message per comment line that cites a ticket decision number. */
export function decisionCitations(file: string, source: string) {
  return commentsOf(source).flatMap(comment =>
    comment.text.split('\n').flatMap((text, offset) => (TICKET_DECISION.test(text) ? [`${file}:${comment.line + offset}: comment cites a ticket decision number: ${text.trim()}`] : [])),
  );
}

// For the rules below, the line in the message is the start line of a TypeScript node; the node differs per rule:
// - unmatchedAsserts and someEveryAsserts: the whole `assert.…(...)` call expression, so a call split across lines is reported at the line of the `assert` receiver.
// - mockModuleCalls: the `module` property name, so `t\n  .mock.module(...)` is reported at the `.mock.module` line.
// - reExportsOf: the `export … from` declaration.
// - shortIncludesOf: the first argument of the `.includes(...)` call (its string or template literal), so a call split across lines is reported at the line the literal starts on.
// - objectLiteralAssertions: the assertion expression: the literal's opening brace (or the opening parenthesis around it) for an `as` assertion, the `<` of an angle-bracket assertion.
// A rule added to this file that reports a node's line adds its own entry to this list.
/** One message per assert.throws / assert.rejects call with no second argument or only the bare `Error` class as it. */
export function unmatchedAsserts(file: string, source: string) {
  const sf = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'assert') {
      const method = node.expression.name.text;
      const matcher = node.arguments[1];
      if (method === 'throws' || method === 'rejects') {
        const problem = matcher === undefined ? 'has no message matcher' : ts.isIdentifier(matcher) && matcher.text === 'Error' ? 'matches only the bare Error class' : undefined;
        if (problem) found.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: assert.${method} ${problem}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** One message per assert.ok call, with or without a message argument, whose first argument has a `.some(...)` or `.every(...)` call among its top-level `&&` operands (parentheses and `!` ignored). */
export function someEveryAsserts(file: string, source: string) {
  const sf = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const operands = (expr: ts.Expression): ts.Expression[] => {
    if (ts.isParenthesizedExpression(expr)) return operands(expr.expression);
    if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) return operands(expr.operand);
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return [...operands(expr.left), ...operands(expr.right)];
    return [expr];
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'assert' && node.expression.name.text === 'ok' && node.arguments[0] !== undefined) {
      for (const operand of operands(node.arguments[0])) {
        if (ts.isCallExpression(operand) && ts.isPropertyAccessExpression(operand.expression) && (operand.expression.name.text === 'some' || operand.expression.name.text === 'every')) {
          found.push(`${file}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: assert.ok over .${operand.expression.name.text}() hides the failing value`);
          break;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The someEveryAsserts messages for each {name, source} file, prefixed `test/<name>`. */
export function someEveryAssertsOf(files: { name: string; source: string }[]) {
  return files.flatMap(file => someEveryAsserts(`test/${file.name}`, file.source));
}

const NO_ASSERTION_ALLOW = /allow-no-assertion:\s*[^\s*/"'`]/;

/** The assertionFreeTestProblems messages for each {name, source} file whose name ends in `.test.ts`, prefixed `test/<name>`. */
export function assertionFreeTestProblems(files: { name: string; source: string }[]) {
  const found: string[] = [];
  for (const file of files.filter(f => f.name.endsWith('.test.ts'))) {
    const sf = ts.createSourceFile('x.ts', file.source, ts.ScriptTarget.Latest, true);
    const lines = file.source.split('\n');
    const hasAssertion = (body: ts.Node) => {
      let holds = false;
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'assert') holds = true;
        ts.forEachChild(node, visit);
      };
      visit(body);
      return holds;
    };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && (node.expression.text === 'it' || node.expression.text === 'test')) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
        const callback = node.arguments.find(arg => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
        if (callback !== undefined && !NO_ASSERTION_ALLOW.test(lines[line] ?? '') && !hasAssertion(callback.body)) {
          found.push(`test/${file.name}:${line + 1}: it/test callback with no assertion call; add at least one assert call, or mark the it/test line with allow-no-assertion: <reason>`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return found;
}

const SUB_SECOND_SLEEP = /\bsleep +0\.[0-9]/;
const SUB_SECOND_ALLOW = /allow-sub-second-sleep:\s*[^\s*/"'`]/;

/** One message per line of `source` holding a sub-second `sleep`, unless the same line carries `allow-sub-second-sleep: <reason>`. */
export function subSecondSleeps(file: string, source: string) {
  return source.split('\n').flatMap((line, i) =>
    SUB_SECOND_SLEEP.test(line) && !SUB_SECOND_ALLOW.test(line)
      ? [`${file}:${i + 1}: sub-second sleep orders events by timing; use a handshake, or mark a duration bound with allow-sub-second-sleep: <reason>`]
      : [],
  );
}

/** The subSecondSleeps messages for each {name, source} file, prefixed `test/<name>`. */
export function subSecondSleepsOf(files: { name: string; source: string }[]) {
  return files.flatMap(file => subSecondSleeps(`test/${file.name}`, file.source));
}

const BARE_MKDTEMP = /\bmkdtempSync\s*\(/;
const BARE_MKDTEMP_ALLOW = /allow-bare-mkdtemp:\s*[^\s*/"'`]/;

/** One message per line of `source` holding a `mkdtempSync` call, unless the same line carries `allow-bare-mkdtemp: <reason>`. */
export function bareMkdtemps(file: string, source: string) {
  return source.split('\n').flatMap((line, i) =>
    BARE_MKDTEMP.test(line) && !BARE_MKDTEMP_ALLOW.test(line)
      ? [`${file}:${i + 1}: bare mkdtempSync leaves its directory behind when nothing removes it; use tempDir from test/helpers.ts, or mark a call whose directory an after, finally or dispose removes with allow-bare-mkdtemp: <reason>`]
      : [],
  );
}

/** The bareMkdtemps messages for each {name, source} file whose name ends in `.test.ts`, prefixed `test/<name>`. */
export function bareMkdtempsOf(files: { name: string; source: string }[]) {
  return files.filter(file => file.name.endsWith('.test.ts')).flatMap(file => bareMkdtemps(`test/${file.name}`, file.source));
}

const SHORT_INCLUDES_ALLOW = /allow-short-includes:\s*[^\s*/"'`]/;
const SHORT_INCLUDES_MAX_CODE_POINTS = 3;

/**
 * The `.includes(<string literal>)` calls inside the error predicate of each `assert.throws` / `assert.rejects` call: an arrow function or function
 * expression, wrapped in any number of parentheses or not, given as the second argument of the call on the plain `assert` identifier. `found` holds `test/<name>:<line>` for every such call
 * whose first argument is a string or substitution-free template literal, whatever its length, at the line the literal starts on. `problems`
 * holds one message for each of them whose literal has at most 3 code points, unless that same line carries `allow-short-includes: <reason>`.
 */
export function shortIncludesOf(files: { name: string; source: string }[]) {
  const found: string[] = [];
  const problems: string[] = [];
  for (const file of files) {
    const sf = ts.createSourceFile('x.ts', file.source, ts.ScriptTarget.Latest, true);
    const lines = file.source.split('\n');
    const seen = new Set<ts.Node>();
    const scanPredicate = (node: ts.Node, method: string) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'includes') {
        const literal = node.arguments[0];
        if (literal !== undefined && (ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal)) && !seen.has(literal)) {
          seen.add(literal);
          const line = sf.getLineAndCharacterOfPosition(literal.getStart(sf)).line;
          const entry = `test/${file.name}:${line + 1}`;
          found.push(entry);
          if ([...literal.text].length <= SHORT_INCLUDES_MAX_CODE_POINTS && !SHORT_INCLUDES_ALLOW.test(lines[line] ?? '')) {
            problems.push(`${entry}: .includes(${literal.getText(sf)}) in an assert.${method} predicate can match fixed message text; match a fragment only this cause produces, or mark the line with allow-short-includes: <reason>`);
          }
        }
      }
      ts.forEachChild(node, child => scanPredicate(child, method));
    };
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'assert') {
        const method = node.expression.name.text;
        let predicate = node.arguments[1];
        while (predicate !== undefined && ts.isParenthesizedExpression(predicate)) predicate = predicate.expression;
        if ((method === 'throws' || method === 'rejects') && predicate !== undefined && (ts.isArrowFunction(predicate) || ts.isFunctionExpression(predicate))) scanPredicate(predicate, method);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { found, problems };
}

const EXPECT_ERROR_LINE = /^\/\/\/?\s*@ts-expect-error/;
const EXPECT_ERROR_BLOCK = /^\/\*+\s*@ts-expect-error/;

/**
 * The `@ts-expect-error` directives of each file whose name ends in `.test.ts`, and a problem for each one that is outside every
 * `it(...)` or `test(...)` callback or has no positive control in the innermost one. A directive is a `//` or block comment, found
 * by the TypeScript scanner, that starts with `@ts-expect-error`; text in a string or template literal never is one. The test is
 * the innermost call of the plain identifier `it` or `test` (not `it.only`) with a function argument whose body holds the directive.
 * Its control is a typed declaration of a variable statement (so a catch clause variable or a for loop declaration is not one)
 * inside that callback, at any depth but outside any nested it or test callback, whose statement does not start
 * on the line after a directive. `found` holds `test/<name>:<line>` per directive, `problems` one message per failing directive.
 */
export function expectErrorControlsOf(files: { name: string; source: string }[]) {
  const found: string[] = [];
  const problems: string[] = [];
  for (const file of files.filter(f => f.name.endsWith('.test.ts'))) {
    const sf = ts.createSourceFile('x.ts', file.source, ts.ScriptTarget.Latest, true);
    const lineOf = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
    const directives = commentsOf(file.source).filter(comment => (comment.text.startsWith('/*') ? EXPECT_ERROR_BLOCK : EXPECT_ERROR_LINE).test(comment.text));
    const afterDirective = new Set(directives.map(directive => directive.line + 1));
    const bodies: ts.Node[] = [];
    const collect = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && (node.expression.text === 'it' || node.expression.text === 'test')) {
        for (const arg of node.arguments) if (ts.isFunctionExpression(arg) || ts.isArrowFunction(arg)) bodies.push(arg.body);
      }
      ts.forEachChild(node, collect);
    };
    collect(sf);
    const hasControl = (body: ts.Node) => {
      let control = false;
      const visit = (node: ts.Node) => {
        if (node !== body && bodies.includes(node)) return;
        if (ts.isVariableDeclaration(node) && node.type && ts.isVariableDeclarationList(node.parent) && ts.isVariableStatement(node.parent.parent)) {
          if (!afterDirective.has(lineOf(node.parent.parent.getStart(sf)))) control = true;
        }
        ts.forEachChild(node, visit);
      };
      visit(body);
      return control;
    };
    for (const directive of directives) {
      const where = `test/${file.name}:${directive.line}`;
      found.push(where);
      const owners = bodies.filter(body => body.getStart(sf) <= directive.pos && directive.pos < body.end);
      const owner = owners.reduce<ts.Node | undefined>((inner, body) => (inner === undefined || body.getStart(sf) > inner.getStart(sf) ? body : inner), undefined);
      if (owner === undefined) problems.push(`${where}: @ts-expect-error is outside an it() or test() callback, so it has no test to hold its positive control`);
      else if (!hasControl(owner)) problems.push(`${where}: @ts-expect-error has no positive control in its test; add the same value typed with no directive (Negative type tests in CODING_STANDARDS.md)`);
    }
  }
  return { found, problems };
}

const MODULE_MOCK_FIX = 'extract a pure builder from src/ and test it instead of mocking a module';

/** One message per line holding a `mock.module(...)` or `t.mock.module(...)` call in code, at the line of the `module` name. Comments, strings and other `mock` members are not calls. */
export function mockModuleCalls(file: string, source: string) {
  const sf = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const lines = new Set<number>();
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'module') {
      const target = node.expression.expression;
      if ((ts.isIdentifier(target) && target.text === 'mock') || (ts.isPropertyAccessExpression(target) && target.name.text === 'mock')) {
        lines.add(sf.getLineAndCharacterOfPosition(node.expression.name.getStart(sf)).line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...lines].sort((a, b) => a - b).map(line => `${file}:${line}: mock.module call; ${MODULE_MOCK_FIX}`);
}

/** One message per line of a script text holding `--experimental-test-module-mocks`. */
export function moduleMockFlag(file: string, script: string) {
  return script.split('\n').flatMap((line, i) =>
    line.includes('--experimental-test-module-mocks') ? [`${file}:${i + 1}: --experimental-test-module-mocks enables module mocking; ${MODULE_MOCK_FIX}`] : [],
  );
}

/**
 * The files `source` imports from its own directory, by its static import and `export … from` declarations, side-effect
 * imports included. With `runtimeOnly`, a declaration that is wholly type-only (`import type`, `export type`) is left out:
 * node strips it, so it never loads the file. `import { type C }` stays: node strips only the specifier and still loads the file.
 */
export function importsOf(source: string, options: { runtimeOnly?: boolean } = {}) {
  const file = ts.createSourceFile('source.ts', source, ts.ScriptTarget.Latest);
  return file.statements.flatMap(statement => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
    const typeOnly = ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly === true : statement.isTypeOnly;
    if (options.runtimeOnly === true && typeOnly) return [];
    const specifier = statement.moduleSpecifier;
    const target = specifier !== undefined && ts.isStringLiteral(specifier) ? /^\.\/([^/]+\.ts)$/.exec(specifier.text)?.[1] : undefined;
    return target === undefined ? [] : [target];
  });
}

/** One message per `export … from` declaration with a relative specifier (named, star, `* as ns`, type-only), at the line it starts. */
export function reExportsOf(file: string, source: string) {
  const sf = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  return sf.statements.flatMap(statement => {
    if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier === undefined || !ts.isStringLiteral(statement.moduleSpecifier) || !/^\.\.?(?:$|[\\/])/.test(statement.moduleSpecifier.text)) return [];
    const line = sf.getLineAndCharacterOfPosition(statement.getStart(sf)).line + 1;
    return [`${file}:${line}: re-exports from a local module: ${statement.getText(sf).split('\n')[0]}`];
  });
}

const OBJECT_LITERAL_ASSERTION_FIX = 'give the type with an annotation or satisfies instead';

/** One message per `{...} as T` or `<T>{...}` assertion (parentheses around the literal allowed), at the line the assertion starts. `as const`, `as unknown` and `as any` are allowed. */
export function objectLiteralAssertions(file: string, source: string) {
  const sf = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true);
  const messages: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) {
      let operand = node.expression;
      while (ts.isParenthesizedExpression(operand)) operand = operand.expression;
      const type = node.type;
      const allowed = type.kind === ts.SyntaxKind.UnknownKeyword || type.kind === ts.SyntaxKind.AnyKeyword
        || (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && type.typeName.text === 'const');
      if (ts.isObjectLiteralExpression(operand) && !allowed) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        messages.push(`${file}:${line}: object literal asserted as ${type.getText(sf).replace(/\s+/g, ' ')}; ${OBJECT_LITERAL_ASSERTION_FIX}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return messages;
}

/** The objectLiteralAssertions messages for each {name, source} file, prefixed `src/<name>`. */
export function objectLiteralAssertionsOf(files: { name: string; source: string }[]) {
  return files.flatMap(file => objectLiteralAssertions(`src/${file.name}`, file.source));
}

const SCRATCH_DIR_JOIN_MESSAGE = 'native join of config.scratchDir interpolated into a template literal; build the relative path with posix.join';

/** One record per `join(<receiver>.config.scratchDir, ...)` or `posix.join(...)` call that is itself a `${...}` substitution of a template literal (tagged or not, parentheses around the call ignored): `native` is true for the bare `join` callee, and `line` is the line the call starts. */
export function scratchDirTemplateJoins(file: string, source: string) {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: { line: number; native: boolean }[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isTemplateSpan(node)) {
      let call = node.expression;
      while (ts.isParenthesizedExpression(call)) call = call.expression;
      const first = ts.isCallExpression(call) ? call.arguments[0] : undefined;
      const chain = first !== undefined && ts.isPropertyAccessExpression(first) && first.name.text === 'scratchDir' && ts.isPropertyAccessExpression(first.expression) && first.expression.name.text === 'config';
      if (ts.isCallExpression(call) && chain) {
        const callee = call.expression;
        const native = ts.isIdentifier(callee) && callee.text === 'join';
        const posix = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'posix' && callee.name.text === 'join';
        if (native || posix) found.push({ line: sf.getLineAndCharacterOfPosition(call.getStart(sf)).line + 1, native });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/** The messages for the native scratchDir joins of each {name, source} file, prefixed `src/<name>`. */
export function nativeScratchDirJoinsOf(files: { name: string; source: string }[]) {
  return files.flatMap(file => scratchDirTemplateJoins(file.name, file.source).filter(record => record.native).map(record => `src/${file.name}:${record.line}: ${SCRATCH_DIR_JOIN_MESSAGE}`));
}

/** The first import cycle reachable from each file of `graph`, as `a.ts -> b.ts -> a.ts`. */
export function cyclesOf(graph: Map<string, string[]>) {
  const cycles = new Map<string, string>();
  const done = new Set<string>();
  const path: string[] = [];
  function visit(file: string) {
    const at = path.indexOf(file);
    if (at !== -1) {
      const loop = path.slice(at);
      const first = loop.indexOf([...loop].sort()[0] as string);
      const ordered = [...loop.slice(first), ...loop.slice(0, first)];
      cycles.set(ordered.join(' '), [...ordered, ordered[0]].join(' -> '));
      return;
    }
    if (done.has(file)) return;
    path.push(file);
    for (const next of graph.get(file) ?? []) visit(next);
    path.pop();
    done.add(file);
  }
  for (const file of graph.keys()) visit(file);
  return [...cycles.values()];
}

const TEST_SCOPE_PHRASE = 'test files that assert on output';

/**
 * One message per file the AGENTS.md implementer test-scope list names that lacks the key phrase, and per tracked file outside
 * the list that holds it. Files under test/ and AGENTS.md are exempt from the second rule. `tracked` maps path to content.
 */
export function testScopeProblems(agents: string, tracked: Map<string, string>) {
  const lines = agents.split('\n');
  const start = lines.findIndex(line => line.includes('implementer test-scope wording'));
  const listed: string[] = [];
  for (const line of start === -1 ? [] : lines.slice(start + 1)) {
    const path = /^- `([^`]+)`/.exec(line)?.[1];
    if (path) listed.push(path);
    else if (listed.length || line.trim() !== '') break;
  }
  if (!listed.length) return ['AGENTS.md: implementer test-scope wording list not found'];
  const missing = listed.filter(path => !tracked.get(path)?.includes(TEST_SCOPE_PHRASE)).map(path => `${path}: listed in AGENTS.md but does not hold "${TEST_SCOPE_PHRASE}"`);
  const extra = [...tracked]
    .filter(([path, content]) => !listed.includes(path) && path !== 'AGENTS.md' && !path.startsWith('test/') && content.includes(TEST_SCOPE_PHRASE))
    .map(([path]) => `${path}: holds "${TEST_SCOPE_PHRASE}" but is not in the AGENTS.md test-scope list`);
  return [...missing, ...extra];
}

/**
 * One message per file the AGENTS.md /factory submit wording list names that lacks its double-quoted key phrase, one per
 * bullet with no key phrase, and one when the list is not found. `tracked` maps path to content.
 */
export function submitWordingProblems(agents: string, tracked: Map<string, string>) {
  const lines = agents.split('\n');
  const start = lines.findIndex(line => line.includes('/factory submit wording'));
  const bullets: { path: string; phrase: string | undefined }[] = [];
  for (const line of start === -1 ? [] : lines.slice(start + 1)) {
    const path = /^- `([^`]+)`/.exec(line)?.[1];
    if (path) bullets.push({ path, phrase: /"([^"]+)"/.exec(line)?.[1] });
    else if (bullets.length || line.trim() !== '') break;
  }
  if (!bullets.length) return ['AGENTS.md: /factory submit wording list not found'];
  return bullets.map(({ path, phrase }) => {
    if (!phrase) return `${path}: AGENTS.md bullet gives no double-quoted key phrase`;
    return tracked.get(path)?.includes(phrase) ? '' : `${path}: listed in AGENTS.md but does not hold "${phrase}"`;
  }).filter(Boolean);
}

const EXIT_SUFFIX_TEXT = '; echo "exit $?"';

/**
 * One message when the Running checks section of agents/factory-implementer.md (`implementer` is its text) is missing or does
 * not hold the literal suffix `; echo "exit $?"`. The section is the lines after the first line equal to `## Running checks`,
 * up to the next line starting with `## `, or to the end of the text.
 */
export function exitSuffixProblems(implementer: string) {
  const lines = implementer.split('\n');
  const start = lines.indexOf('## Running checks');
  if (start === -1) return ['agents/factory-implementer.md: Running checks section not found'];
  const next = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  const section = lines.slice(start + 1, next === -1 ? lines.length : next).join('\n');
  return section.includes(EXIT_SUFFIX_TEXT) ? [] : [`agents/factory-implementer.md: Running checks section does not hold \`${EXIT_SUFFIX_TEXT}\``];
}

const STALE_SPAN = /`([^`\n]+)`/g;
const CAMEL_NAME = /^([a-z][a-zA-Z0-9]*)(\(\))?$/;

/** The lines (0-based index and text) of each CODING_STANDARDS.md paragraph: blank-line separated, fenced blocks and paragraphs holding "past history" left out. */
function standardsParagraphs(standards: string) {
  const paragraphs: { index: number; text: string }[][] = [];
  const lines = standards.split('\n');
  let fenced = false;
  let start = 0;
  while (start < lines.length) {
    let end = start;
    const paragraph: { index: number; text: string }[] = [];
    while (end < lines.length && lines[end]!.trim() !== '') {
      if (lines[end]!.trimStart().startsWith('```')) fenced = !fenced;
      else if (!fenced) paragraph.push({ index: end, text: lines[end]! });
      end++;
    }
    if (!paragraph.some(line => line.text.includes('past history'))) paragraphs.push(paragraph);
    start = end + 1;
  }
  return paragraphs;
}

/**
 * One message per inline code span of the CODING_STANDARDS.md text that is stale: a `src/` path absent from `paths`
 * (files and directories), or a camelCase identifier (optional trailing `()`) that no `sources` text holds as a whole word.
 * Spans inside fenced code blocks and in a paragraph holding "past history" are skipped. The line is 1-based.
 */
export function standardsReferenceProblems(standards: string, paths: Set<string>, sources: string[]) {
  const problems: string[] = [];
  for (const paragraph of standardsParagraphs(standards)) {
    for (const { index, text } of paragraph) {
      for (const match of text.matchAll(STALE_SPAN)) {
        const span = match[1]!;
        const name = CAMEL_NAME.exec(span)?.[1];
        if (span.startsWith('src/')) {
          if (!paths.has(span.replace(/\/$/, ''))) problems.push(`CODING_STANDARDS.md:${index + 1}: \`${span}\` names no existing path`);
        } else if (name && /[A-Z]/.test(name)) {
          const word = new RegExp(`(?<![A-Za-z0-9_$])${name}(?![A-Za-z0-9_$])`);
          if (!sources.some(source => word.test(source))) problems.push(`CODING_STANDARDS.md:${index + 1}: \`${span}\` is in no src/ or test/ .ts file`);
        }
      }
    }
  }
  return problems;
}

const SRC_TS_SPAN = /^src\/[^`]+\.ts$/;
const DECLARING_KINDS = new Set([
  ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.InterfaceDeclaration,
  ts.SyntaxKind.TypeAliasDeclaration,
  ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.VariableDeclaration,
  ts.SyntaxKind.MethodDeclaration,
  ts.SyntaxKind.PropertyDeclaration,
  ts.SyntaxKind.PropertySignature,
  ts.SyntaxKind.MethodSignature,
  ts.SyntaxKind.GetAccessor,
  ts.SyntaxKind.SetAccessor,
  ts.SyntaxKind.Parameter,
  ts.SyntaxKind.BindingElement,
]);

/** The backticked spans of each sentence of a paragraph, each with its 1-based line; the paragraph's lines are joined with one space first. */
function sentenceSpans(paragraph: { index: number; text: string }[]) {
  let joined = '';
  const lineOf: number[] = [];
  paragraph.forEach(({ index, text }, n) => {
    if (n > 0) {
      joined += ' ';
      lineOf.push(index);
    }
    joined += text;
    for (let i = 0; i < text.length; i++) lineOf.push(index);
  });
  let current: { text: string; line: number }[] = [];
  const sentences = [current];
  let open = -1;
  for (let i = 0; i < joined.length; i++) {
    const char = joined[i]!;
    if (char === '`') {
      if (open < 0) open = i;
      else {
        const text = joined.slice(open + 1, i);
        if (text) current.push({ text, line: lineOf[open]! + 1 });
        open = -1;
      }
    } else if (open < 0 && '.!?'.includes(char) && (i === joined.length - 1 || /\s/.test(joined[i + 1]!))) {
      current = [];
      sentences.push(current);
    }
  }
  return sentences;
}

/** The names `source` declares: the name of every declaring node (see DECLARING_KINDS) at any depth whose name is an identifier. */
function declaredNames(path: string, source: string) {
  const names = new Set<string>();
  const visit = (node: ts.Node) => {
    if (DECLARING_KINDS.has(node.kind)) {
      const name = (node as ts.NamedDeclaration).name;
      if (name && ts.isIdentifier(name)) names.add(name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true));
  return names;
}

/**
 * One message per camelCase span (the spans standardsReferenceProblems selects) of a CODING_STANDARDS.md sentence that no
 * `src/` .ts file the sentence names declares. A sentence is the text of a paragraph (lines joined with one space) up to a
 * `.`, `!` or `?` outside a span that is followed by whitespace or ends the paragraph. A file is named by a backticked span
 * matching `src/….ts` that is a key of `srcSources`; a sentence naming none gives no message, and a name passes when any of
 * the named files declares it. A file declares a name through a function, class, interface, type alias, enum, variable,
 * method, property, property or method signature, accessor, parameter or binding-element declaration at any depth; imports,
 * exports, object-literal property assignments (`name: value` and shorthand `name`) and plain references do not
 * declare. Fenced blocks and "past history" paragraphs are skipped. The message is
 * `CODING_STANDARDS.md:<line>: \`<span>\` is declared in no src/ file its sentence names: \`src/a.ts\`, …`
 * with the named files once each in order of first appearance. The line is 1-based.
 */
export function standardsDeclarationProblems(standards: string, srcSources: Map<string, string>) {
  const problems: string[] = [];
  const declared = new Map<string, Set<string>>();
  const declaredIn = (path: string) => {
    let names = declared.get(path);
    if (!names) declared.set(path, (names = declaredNames(path, srcSources.get(path)!)));
    return names;
  };
  for (const paragraph of standardsParagraphs(standards)) {
    for (const spans of sentenceSpans(paragraph)) {
      const files = [...new Set(spans.map(span => span.text).filter(text => SRC_TS_SPAN.test(text) && srcSources.has(text)))];
      if (files.length === 0) continue;
      for (const { text, line } of spans) {
        const name = CAMEL_NAME.exec(text)?.[1];
        if (!name || !/[A-Z]/.test(name) || files.some(file => declaredIn(file).has(name))) continue;
        problems.push(`CODING_STANDARDS.md:${line}: \`${text}\` is declared in no src/ file its sentence names: ${files.map(file => `\`${file}\``).join(', ')}`);
      }
    }
  }
  return problems;
}

/** The text of every git-tracked .ts file under `src/` in `root`, at any depth, keyed by its path relative to `root`. A tracked file that is missing from disk is left out. */
export function trackedSrcSources(root: string) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0');
  return contentsOfFiles(root, tracked.filter(path => /^src\/.+\.ts$/.test(path)));
}

const lineCount = (source: string) => source.split('\n').length - (source.endsWith('\n') ? 1 : 0);

const tsFilesIn = (dir: string) =>
  readdirSync(dir)
    .filter(name => name.endsWith('.ts'))
    .sort()
    .map(name => ({ name, source: readFileSync(join(dir, name), 'utf8') }));

const files = tsFilesIn(SRC);

describe('structure checks: the helpers', () => {
  it('subSecondSleeps flags sub-second sleeps with file and line, and nothing else', () => {
    const sleep = (n: string) => 'sleep ' + n;
    const source = ['a', `run("${sleep('0.2')}")`, `x; ${'sleep  ' + '0.05'}`, sleep('1'), sleep('5'), sleep('30'), sleep('0'), 'no' + sleep('0.2')].join('\n');
    const found = subSecondSleeps('f.ts', source);
    assert.equal(found.length, 2);
    assert.match(found[0] ?? '', /^f\.ts:2:/);
    assert.match(found[1] ?? '', /^f\.ts:3:/);
  });

  it('subSecondSleeps allows a line carrying the marker with a reason, not a marker on another line', () => {
    const sleep = 'sleep ' + '0.2';
    assert.deepEqual(subSecondSleeps('f.ts', `${sleep} // allow-sub-second-sleep: bounds a timeout`), []);
    assert.equal(subSecondSleeps('f.ts', `// allow-sub-second-sleep: why\n${sleep}`).length, 1);
  });

  it('subSecondSleeps does not accept a marker without reason text', () => {
    const sleep = 'sleep ' + '0.2';
    assert.equal(subSecondSleeps('f.ts', `${sleep} /* allow-sub-second-sleep: */`).length, 1);
    assert.equal(subSecondSleeps('f.ts', `${sleep} // allow-sub-second-sleep:   `).length, 1);
    assert.equal(subSecondSleeps('f.ts', `${sleep} /* allow-sub-second-sleep: **/`).length, 1);
    assert.equal(subSecondSleeps('f.ts', `${sleep} /* allow-sub-second-sleep: ***/`).length, 1);
    assert.equal(subSecondSleeps('f.ts', `${sleep} "allow-sub-second-sleep:"`).length, 1);
    assert.equal(subSecondSleeps('f.ts', `${sleep} \`allow-sub-second-sleep:\``).length, 1);
    assert.deepEqual(subSecondSleeps('f.ts', `${sleep} /* allow-sub-second-sleep: why */`), []);
    assert.deepEqual(subSecondSleeps('f.ts', `${sleep} // allow-sub-second-sleep: #852 bounds timeout`), []);
    assert.deepEqual(subSecondSleeps('f.ts', `${sleep} // allow-sub-second-sleep: (why)`), []);
  });

  it('subSecondSleepsOf prefixes test/<name> and the line', () => {
    const found = subSecondSleepsOf([{ name: 'x.test.ts', source: 'a\n' + 'sleep ' + '0.5' }]);
    assert.equal(found.length, 1);
    assert.match(found[0] ?? '', /^test\/x\.test\.ts:2:/);
  });

  describe('bareMkdtempsOf', () => {
    const mk = 'mkdtemp' + 'Sync';
    const message = (file: string, line: number) =>
      `${file}:${line}: bare ${mk} leaves its directory behind when nothing removes it; use tempDir from test/helpers.ts, or mark a call whose directory an after, finally or dispose removes with allow-bare-mkdtemp: <reason>`;
    const named = (source: string, name = 'x.test.ts') => bareMkdtempsOf([{ name, source }]);

    it('reports each call line with its file, line and text, and nothing else', () => {
      const source = ['import { ' + mk + ', rmSync } from \'node:fs\';', `const a = ${mk}(join(tmpdir(), 'x-'));`, 'const b = 1;', `const c = fs.${mk} (p);`].join('\n');
      assert.deepEqual(named(source), [message('test/x.test.ts', 2), message('test/x.test.ts', 4)]);
    });

    it('bareMkdtemps reports a bare call under the given file name and line, and none for a marked call', () => {
      assert.deepEqual(bareMkdtemps('f.ts', ['const a = 1;', `const d = ${mk}(p);`].join('\n')), [message('f.ts', 2)]);
      assert.deepEqual(bareMkdtemps('f.ts', `const d = ${mk}(p); // allow-bare-mkdtemp: removed in after()`), []);
    });

    it('reports a plain call with a join(tmpdir(), ...) argument', () => {
      assert.deepEqual(named(`${mk}(join(tmpdir(), 'x-'))`), [message('test/x.test.ts', 1)]);
    });

    it('reports the call written with a member prefix and a space before the parenthesis', () => {
      assert.deepEqual(named(`fs.${mk} (p)`), [message('test/x.test.ts', 1)]);
    });

    it('gives no message for the import line', () => {
      assert.deepEqual(named(`import { ${mk}, rmSync } from 'node:fs';`), []);
    });

    it('gives no message for a line without a call', () => {
      assert.deepEqual(named('const a = 1;'), []);
    });

    const accepted: { title: string; line: string }[] = [
      { title: 'a line comment with a reason', line: `${mk}(p); // allow-bare-mkdtemp: removed in after()` },
      { title: 'a block comment with a reason', line: `${mk}(p); /* allow-bare-mkdtemp: finally removes it */` },
      { title: 'a line comment whose reason is parenthesised', line: `${mk}(p); // allow-bare-mkdtemp: (dispose removes it)` },
    ];
    for (const { title, line } of accepted) {
      it(`allows a call line carrying the marker: ${title}`, () => {
        assert.deepEqual(named(line), []);
      });
    }

    const rejected: { title: string; line: string }[] = [
      { title: 'a line comment with no reason', line: `${mk}(p); // allow-bare-mkdtemp:` },
      { title: 'a line comment with whitespace only', line: `${mk}(p); // allow-bare-mkdtemp:   ` },
      { title: 'a block comment with no reason', line: `${mk}(p); /* allow-bare-mkdtemp: */` },
      { title: 'a block comment with only a star', line: `${mk}(p); /* allow-bare-mkdtemp: **/` },
      { title: 'a quoted marker with no reason', line: `${mk}(p); "allow-bare-mkdtemp:"` },
    ];
    for (const { title, line } of rejected) {
      it(`does not accept a marker without reason text: ${title}`, () => {
        assert.deepEqual(named(line), [message('test/x.test.ts', 1)]);
      });
    }

    it('does not accept a valid marker on the line before the call', () => {
      assert.deepEqual(named(`// allow-bare-mkdtemp: removed in after()\n${mk}(p);`), [message('test/x.test.ts', 2)]);
    });

    it('does not report the async mkdtemp', () => {
      assert.deepEqual(named("const a = await mkdtemp(join(tmpdir(), 'x-'));\nconst b = await fs.promises.mkdtemp (p);"), []);
    });

    it('reports a call inside a comment, as the check is line-based', () => {
      assert.deepEqual(named(`// ${mk}(p)`), [message('test/x.test.ts', 1)]);
    });

    it('reports a call inside a string, as the check is line-based', () => {
      assert.deepEqual(named(`const s = "${mk}(p)";`), [message('test/x.test.ts', 1)]);
    });

    it('skips a bare call in a file named helpers.ts', () => {
      assert.deepEqual(named(`${mk}(p);`, 'helpers.ts'), []);
    });

    it('skips a bare call in a file named git-env.ts', () => {
      assert.deepEqual(named(`${mk}(p);`, 'git-env.ts'), []);
    });
  });

  it('cites a comment with a decision number, by file and line', () => {
    const source = "const a = 1;\n/**\n * Per\n * decision 4, do it.\n */\nconst b = 2; // Decisions 12 and 13\n";
    assert.deepEqual(decisionCitations('src/x.ts', source), [
      'src/x.ts:4: comment cites a ticket decision number: * decision 4, do it.',
      'src/x.ts:6: comment cites a ticket decision number: // Decisions 12 and 13',
    ]);
  });

  it('ignores comment-looking text in string, template and regex literals, and reports only the real comments', () => {
    const source = [
      "const a = '// decision 4';",
      '// decision 7',
      'const b = "// decision 4";',
      '// decision 7',
      'const c = `/* decision 4 */`;',
      '// decision 7',
      'const d = /\\/*decision 4/;',
      '// decision 7',
    ].join('\n');
    assert.deepEqual(
      commentsOf(source).map(comment => `${comment.line}:${comment.text}`),
      ['2:// decision 7', '4:// decision 7', '6:// decision 7', '8:// decision 7'],
    );
  });

  it('counts the line of a backslash-newline continuation in a string and in a template', () => {
    const source = "const s = 'a\\\n b';\nconst t = `a\\\n b`;\n// decision 1\n";
    assert.deepEqual(decisionCitations('src/x.ts', source), ['src/x.ts:5: comment cites a ticket decision number: // decision 1']);
  });

  it('reads a slash after a value as a divide, so the comment after it is found', () => {
    const source = 'const x = 4;\nconst e = x / 2; // decision 8\n';
    assert.deepEqual(decisionCitations('src/x.ts', source), ['src/x.ts:2: comment cites a ticket decision number: // decision 8']);
  });

  it('still finds a comment after a template with a nested expression', () => {
    const source = 'const a = `${f(`in ${g}`)} text`;\n// decision 9\n';
    assert.deepEqual(decisionCitations('src/x.ts', source), ['src/x.ts:2: comment cites a ticket decision number: // decision 9']);
  });

  it('reads a slash after ++ as a divide, so the comment after it is found', () => {
    assert.deepEqual(decisionCitations('src/x.ts', 'const z = x++ / y; // decision 1\n'), ['src/x.ts:1: comment cites a ticket decision number: // decision 1']);
  });

  it('reports a comment after a regex that follows a keyword such as void, once, at its line', () => {
    const source = "const v = void /'/; // decision 2\n";
    assert.deepEqual(decisionCitations('src/x.ts', source), ['src/x.ts:1: comment cites a ticket decision number: // decision 2']);
  });

  it('reads every sibling import, including type imports, but not packages', () => {
    const source = ["import { a } from './a.ts';", "import type { B } from './b.ts';", 'import {', '  c,', "} from './c.ts';", 'export { e } from "./e.ts";', "import './s.ts';", 'import "./t.ts"', "import { x } from 'node:fs';"].join('\n');
    assert.deepEqual(importsOf(source), ['a.ts', 'b.ts', 'c.ts', 'e.ts', 's.ts', 't.ts']);
  });

  it('finds a cycle through a multi-line import list', () => {
    const files = { 'a.ts': ['import x, {', '  y,', '  z }', "  from './b.ts';"].join('\n'), 'b.ts': "import './a.ts';" };
    const graph = new Map(Object.entries(files).map(([name, source]) => [name, importsOf(source)]));
    assert.deepEqual(cyclesOf(graph), ['a.ts -> b.ts -> a.ts']);
  });

  it('names an import cycle by its path', () => {
    const graph = new Map([
      ['a.ts', ['b.ts']],
      ['b.ts', ['c.ts']],
      ['c.ts', ['a.ts', 'd.ts']],
      ['d.ts', []],
    ]);
    assert.deepEqual(cyclesOf(graph), ['a.ts -> b.ts -> c.ts -> a.ts']);
    assert.deepEqual(cyclesOf(new Map([['a.ts', ['b.ts']], ['b.ts', []]])), []);
  });

  it('finds a cycle that runs through a side-effect import', () => {
    const files = { 'a.ts': "import './b.ts';", 'b.ts': "export * from './a.ts';" };
    const graph = new Map(Object.entries(files).map(([name, source]) => [name, importsOf(source)]));
    assert.deepEqual(cyclesOf(graph), ['a.ts -> b.ts -> a.ts']);
  });

  it('leaves a type-only import out of the runtime graph, and keeps a value import', () => {
    const source = ["import type { B } from './b.ts';", "import { type C } from './c.ts';", "import { d } from './d.ts';", "export type { E } from './e.ts';", "export { f } from './f.ts';"].join('\n');
    assert.deepEqual(importsOf(source, { runtimeOnly: true }), ['c.ts', 'd.ts', 'f.ts']);
  });

  it('refuses assert.throws and assert.rejects with no matcher or only the bare Error class, at the line the call starts', () => {
    const source = ['assert.throws(() => f());', 'assert.rejects(', '  g(),', '  Error,', ');', "assert.throws(() => f(), /x/);", 'assert.rejects(g(), { message: "x" });', 'assert.throws(f, new Error("x"));', 'assert.throws(f, TypeError);', 'assert.throws(f, matcher);', 'assert.doesNotThrow(f);', '// assert.throws(f);', 'const s = "assert.throws(f)";', 'other.throws(f);', 'other.rejects(g());'].join('\n');
    assert.deepEqual(unmatchedAsserts('test/x.test.ts', source), ['test/x.test.ts:1: assert.throws has no message matcher', 'test/x.test.ts:2: assert.rejects matches only the bare Error class']);
  });

  it('lets a test file with no matcher-less call through', () => {
    assert.deepEqual(unmatchedAsserts('test/x.test.ts', 'assert.throws(f, /x/);'), []);
  });

  it('refuses assert.ok over a some/every operand, with or without a message, at the line the call starts', () => {
    const source = ['assert.ok(arr.some(p));', 'assert.ok(arr.every(p));', 'assert.ok(!arr.some(p));', 'assert.ok(x && arr.some(p));', 'assert.ok((arr.some(p)));', "assert.ok(arr.some(p), 'msg');"].join('\n');
    assert.deepEqual(someEveryAsserts('test/x.test.ts', source), [1, 2, 3, 4, 5, 6].map(line => `test/x.test.ts:${line}: assert.ok over .${line === 2 ? 'every' : 'some'}() hides the failing value`));
  });

  it('reports a some() assert.ok in a listed file as test/<name>:<line>', () => {
    const source = 'const a = 1;\nassert.ok(arr.some(p));';
    assert.deepEqual(someEveryAssertsOf([{ name: 'zz.test.ts', source }]), ['test/zz.test.ts:2: assert.ok over .some() hides the failing value']);
  });

  it('lets assertions that print the failing value through', () => {
    const source = ['assert.ok(arr.find(p));', 'assert.deepEqual(arr.filter(p), []);', 'assert.equal(arr.some(p), true);', 'assert.ok(f(arr.some(p)));', 'assert.ok(x || arr.some(p));'].join('\n');
    assert.deepEqual(someEveryAsserts('test/x.test.ts', source), []);
  });

  it('refuses a re-export from a relative module, at the line the declaration starts', () => {
    const source = ["export { a } from './a.ts';", 'export {', '  b,', "} from '../b';", "export * from './c.ts';", "export * as d from './d.ts';", "export type { E } from './e.ts';"].join('\n');
    assert.deepEqual(reExportsOf('src/x.ts', source), [
      'src/x.ts:1: re-exports from a local module: export { a } from \'./a.ts\';',
      'src/x.ts:2: re-exports from a local module: export {',
      'src/x.ts:5: re-exports from a local module: export * from \'./c.ts\';',
      'src/x.ts:6: re-exports from a local module: export * as d from \'./d.ts\';',
      'src/x.ts:7: re-exports from a local module: export type { E } from \'./e.ts\';',
    ]);
  });

  it('lets local exports, imports, package re-exports, and re-export text in comments or strings through', () => {
    const source = ['const x = 1;', 'export { x };', 'export const y = 2;', "import { z } from './z.ts';", "export { q } from 'zod';", "export { r } from '.internal/r';", "// export { a } from './a.ts';", "const s = \"export { a } from './a.ts'\";"].join('\n');
    assert.deepEqual(reExportsOf('src/x.ts', source), []);
  });

  it('reports a listed file without the key phrase and an unlisted file with it, but not files under test/ or AGENTS.md', () => {
    const agents = ['The implementer test-scope wording sits in two places:', '- `a.md`: one.', '- `src/b.ts`: two.', '', 'Other text.', '- `c.md`: not in the list.'].join('\n');
    const phrase = 'test files that assert on output';
    const tracked = new Map([
      ['AGENTS.md', agents + phrase],
      ['a.md', `x ${phrase} y`],
      ['src/b.ts', 'nothing'],
      ['c.md', phrase],
      ['test/t.test.ts', phrase],
      ['d.md', 'unrelated'],
    ]);
    assert.deepEqual(testScopeProblems(agents, tracked), ['src/b.ts: listed in AGENTS.md but does not hold "test files that assert on output"', 'c.md: holds "test files that assert on output" but is not in the AGENTS.md test-scope list']);
  });

  it('reports one not-found problem when the anchor sentence is missing, ignoring the first bullet list', () => {
    const agents = 'Submit list:\n- `src/index.ts`: one.\n- `src/submit.ts`: two.\n';
    assert.deepEqual(testScopeProblems(agents, new Map()), ['AGENTS.md: implementer test-scope wording list not found']);
  });

  it('reports the same not-found problem when the anchor is followed by no backticked bullet paths', () => {
    const agents = 'The implementer test-scope wording sits in two places:\n\n- plain bullet\n';
    assert.deepEqual(testScopeProblems(agents, new Map()), ['AGENTS.md: implementer test-scope wording list not found']);
  });

  it('does not parse a later unrelated list after an anchor followed by a plain bullet', () => {
    const agents = 'The implementer test-scope wording sits in two places:\n\n- plain bullet\n\n- `other.md`: x.\n';
    assert.deepEqual(testScopeProblems(agents, new Map()), ['AGENTS.md: implementer test-scope wording list not found']);
  });

  describe('assertionFreeTestProblems', () => {
    const message = (line: number, name = 'x.test.ts') => `test/${name}:${line}: it/test callback with no assertion call; add at least one assert call, or mark the it/test line with allow-no-assertion: <reason>`;
    const scan = (source: string, name = 'x.test.ts') => assertionFreeTestProblems([{ name, source }]);

    it('flags an assertion-free it callback at the line of the it call', () => {
      assert.deepEqual(scan("it('a', () => {\n  const x = 1;\n});"), [message(1)]);
    });

    it('flags a callback whose only statement is a call that is not on assert', () => {
      assert.deepEqual(scan("it('a', () => {\n  run();\n});"), [message(1)]);
    });

    it('flags an assertion-free test callback at the line of the test call', () => {
      assert.deepEqual(scan("test('a', () => {\n  const x = 1;\n});"), [message(1)]);
    });

    it('reports each offending callback in source order, each at its own line', () => {
      const source = ["it('a', () => {", '  const x = 1;', '});', "it('b', () => {", '  assert.ok(x);', '});', "it('c', () => {", '  run();', '});'].join('\n');
      assert.deepEqual(scan(source), [message(1), message(7)]);
    });

    it('passes a callback with assert.ok(...)', () => {
      assert.deepEqual(scan("it('a', () => {\n  assert.ok(true);\n});"), []);
    });

    it('passes a callback with await assert.rejects(...)', () => {
      assert.deepEqual(scan("it('a', async () => {\n  await assert.rejects(async () => {\n    throw new Error('boom');\n  });\n});"), []);
    });

    it('passes a callback with assert.throws(...) without await', () => {
      assert.deepEqual(scan("it('a', () => {\n  assert.throws(() => {\n    throw new Error('boom');\n  });\n});"), []);
    });

    it('passes a callback whose assertion sits in a nested callback, and the outer callback when the assertion is nested too', () => {
      const source = ["it('outer', () => {", "  it('inner', () => {", '    assert.ok(true);', '  });', '});'].join('\n');
      assert.deepEqual(scan(source), []);
      const nested = ["it('outer', () => {", '  run();', "  it('inner', () => {", '    assert.ok(true);', '  });', '});'].join('\n');
      assert.deepEqual(scan(nested), []);
    });

    it('skips a callback whose it line holds allow-no-assertion: <reason>', () => {
      assert.deepEqual(scan("it('a', () => { // allow-no-assertion: setup only\n  const x = 1;\n});"), []);
      assert.deepEqual(scan("it('a', () => { /* allow-no-assertion: setup only */\n  const x = 1;\n});"), []);
    });

    it('does not skip a callback whose it line holds a marker with no reason', () => {
      assert.deepEqual(scan("it('a', () => {\n  const x = 1;\n}); // allow-no-assertion:"), [message(1)]);
      assert.deepEqual(scan("it('a', () => {\n  const x = 1;\n}); // allow-no-assertion:   "), [message(1)]);
    });

    it('does not skip a callback whose marker sits on the line above the it call', () => {
      assert.deepEqual(scan("// allow-no-assertion: setup only\nit('a', () => {\n  const x = 1;\n});"), [message(2)]);
    });

    it('ignores member forms such as it.skip and non-test calls', () => {
      assert.deepEqual(scan("it.skip('a', () => {\n  const x = 1;\n});\nrun('b', () => {\n  const y = 2;\n});"), []);
    });

    it('skips a file whose name does not end in .test.ts', () => {
      assert.deepEqual(scan("it('a', () => {\n  const x = 1;\n});", 'helpers.ts'), []);
    });
  });
});

describe('module mocking ban: the helpers', () => {
  it('reports each line holding a mock.module call, in both forms, as test/<name>:<line> naming the pure-builder fix', () => {
    const source = ["import { mock } from 'node:test';", "mock.module('./a.ts', {});", 'it("x", t => {', "  t.mock.module('./b.ts', {});", '  mock.module(', "    './c.ts',", '  );', '});'].join('\n');
    const fix = 'extract a pure builder from src/ and test it instead of mocking a module';
    assert.deepEqual(mockModuleCalls('test/x.test.ts', source), [
      `test/x.test.ts:2: mock.module call; ${fix}`,
      `test/x.test.ts:4: mock.module call; ${fix}`,
      `test/x.test.ts:5: mock.module call; ${fix}`,
    ]);
  });

  it('lets mock.module text in comments and strings, and mock.method and mock.fn calls, through', () => {
    const source = ["// mock.module('./a.ts', {});", "/* t.mock.module('./a.ts') */", "const s = \"mock.module('./a.ts')\";", 'const t = `mock.module(x)`;', "mock.method(obj, 'f');", 'const f = mock.fn();'].join('\n');
    assert.deepEqual(mockModuleCalls('test/x.test.ts', source), []);
  });

  it('reports a call whose receiver sits on an earlier line at the line of .mock.module', () => {
    assert.deepEqual(mockModuleCalls('test/x.test.ts', "t\n  .mock.module('./x');"), [`test/x.test.ts:2: mock.module call; ${MODULE_MOCK_FIX}`]);
  });

  it('reports the module-mocks flag in a script text at its line, naming the flag and the pure-builder fix', () => {
    const script = 'a\nexec node --experimental-test-module-mocks --test "$@"\n';
    assert.deepEqual(moduleMockFlag('scripts/test.sh', script), ['scripts/test.sh:2: --experimental-test-module-mocks enables module mocking; extract a pure builder from src/ and test it instead of mocking a module']);
  });
});

/** One message per *.test.ts file whose runtime imports hold neither helpers.ts nor git-env-guard.ts, so a raw `node --test` run would skip the git-env preload check. */
export function guardImportProblems(files: { name: string; source: string }[]) {
  return files.flatMap(file => {
    if (!file.name.endsWith('.test.ts')) return [];
    const imports = importsOf(file.source, { runtimeOnly: true });
    return imports.includes('helpers.ts') || imports.includes('git-env-guard.ts') ? [] : [`test/${file.name}: does not load git-env-guard.ts (import ./helpers.ts or ./git-env-guard.ts)`];
  });
}

const testFiles = tsFilesIn(TESTS);

describe('guardImportProblems', () => {
  it('flags a type-only helpers import and a file with no import, and passes helpers, the guard and non-test files', () => {
    assert.deepEqual(guardImportProblems([
      { name: 'a.test.ts', source: "import type { sh } from './helpers.ts';\n" },
      { name: 'b.test.ts', source: "import assert from 'node:assert';\n" },
      { name: 'c.test.ts', source: "import { sh } from './helpers.ts';\n" },
      { name: 'd.test.ts', source: "import './git-env-guard.ts';\n" },
      { name: 'helpers.ts', source: "import assert from 'node:assert';\n" },
    ]), [
      'test/a.test.ts: does not load git-env-guard.ts (import ./helpers.ts or ./git-env-guard.ts)',
      'test/b.test.ts: does not load git-env-guard.ts (import ./helpers.ts or ./git-env-guard.ts)',
    ]);
  });
});

describe('reading every listed file for the test-scope check, binary files included', () => {
  it('reads text and binary files of any extension and skips missing ones', () => {
    using temp = tempDir('scope-');
    const dir = temp.root;
    writeFileSync(join(dir, 'ci.yml'), 'test files that assert on output');
    writeFileSync(join(dir, 'bin.dat'), Buffer.concat([Buffer.from('test files that assert on output'), Buffer.from([0])]));
    const tracked = contentsOfFiles(dir, ['ci.yml', 'bin.dat', 'gone.txt']);
    assert.deepEqual([...tracked.keys()], ['ci.yml', 'bin.dat']);
    assert.deepEqual(testScopeProblems('The implementer test-scope wording sits in one place:\n- `a.md`: one.\n', tracked), ['a.md: listed in AGENTS.md but does not hold "test files that assert on output"', 'ci.yml: holds "test files that assert on output" but is not in the AGENTS.md test-scope list', 'bin.dat: holds "test files that assert on output" but is not in the AGENTS.md test-scope list']);
  });
});

describe('shortIncludesOf', () => {
  const message = (line: number, literal: string, method: 'throws' | 'rejects' = 'throws', file = 'x.test.ts') =>
    `test/${file}:${line}: .includes(${literal}) in an assert.${method} predicate can match fixed message text; match a fragment only this cause produces, or mark the line with allow-short-includes: <reason>`;
  const scan = (source: string, name = 'x.test.ts') => shortIncludesOf([{ name, source }]);
  const throwing = (predicate: string) => `assert.throws(() => f(), ${predicate});`;

  const flagged: { title: string; source: string; literal: string; method?: 'throws' | 'rejects' }[] = [
    { title: 'a short literal in an assert.throws arrow predicate', source: throwing("(e: Error) => e.message.includes('id')"), literal: "'id'" },
    { title: 'a short literal in an assert.rejects arrow predicate', source: "await assert.rejects(f(), (e: Error) => e.message.includes('id'));", literal: "'id'", method: 'rejects' },
    { title: 'an empty double-quoted literal', source: throwing('(e: Error) => e.message.includes("")'), literal: '""' },
    { title: 'a substitution-free template literal of 2 characters', source: throwing('(e: Error) => e.message.includes(`ab`)'), literal: '`ab`' },
    { title: 'a literal of 2 code points holding a multi-byte character', source: throwing("(e: Error) => e.message.includes('✖ ')"), literal: "'✖ '" },
    { title: 'a literal of 3 code points holding a multi-byte character', source: throwing("(e: Error) => e.message.includes('✖ x')"), literal: "'✖ x'" },
    { title: 'a literal of exactly 3 code points', source: throwing("(e: Error) => e.message.includes('abc')"), literal: "'abc'" },
    { title: 'a literal of 2 astral code points holding 4 UTF-16 units', source: throwing("(e: Error) => e.message.includes('😀😀')"), literal: "'😀😀'" },
    { title: 'a negated call', source: throwing("(e: Error) => !e.message.includes('x')"), literal: "'x'" },
    { title: 'an optional-chaining call', source: throwing("(e: Error) => e.message?.includes('id')"), literal: "'id'" },
    { title: 'a function-expression predicate', source: throwing("function (e: Error) { return e.message.includes('id'); }"), literal: "'id'" },
    { title: 'a call inside a nested callback of the predicate', source: throwing("(e: Error) => keys.every(k => e.message.includes('ab'))"), literal: "'ab'" },
  ];
  for (const { title, source, literal, method } of flagged) {
    it(`reports ${title} with its exact message`, () => {
      assert.deepEqual(scan(source).problems, [message(1, literal, method)]);
    });
  }

  const unflagged: { title: string; source: string }[] = [
    { title: 'a literal of 4 code points', source: throwing("(e: Error) => e.message.includes('name')") },
    { title: 'an identifier argument', source: throwing('(e: Error) => e.message.includes(bad)') },
    { title: 'a template literal with a substitution', source: throwing('(e: Error) => e.message.includes(`${bad} `)') },
    { title: 'an includes call outside any predicate', source: "assert.ok(x.includes('id'));" },
    { title: 'an includes call in the first argument of assert.rejects', source: "await assert.rejects(opened.domains.includes('id') ? f() : g(), /boom/);" },
    { title: 'a predicate passed by name', source: 'assert.throws(() => f(), isBoom);' },
    { title: 'a regex second argument', source: 'assert.throws(() => f(), /id/);' },
    { title: 'a regex test in a predicate', source: throwing('(e: Error) => /id/.test(e.message)') },
    { title: 'a startsWith call in a predicate', source: throwing("(e: Error) => e.message.startsWith('id')") },
    { title: 'a predicate of a call on a receiver other than assert', source: "expect.throws(() => f(), (e: Error) => e.message.includes('id'));" },
    { title: 'a short includes in the predicate of assert.doesNotThrow', source: 'assert.doesNotThrow(() => f(), (e: Error) => e.message.includes(\'id\'));' },
  ];
  for (const { title, source } of unflagged) {
    it(`reports nothing for ${title}`, () => {
      assert.deepEqual(scan(source).problems, []);
    });
  }

  it('reports the line the literal starts on for a call split over several lines, and found uses the same line', () => {
    const source = ['assert.throws(', '  () => f(),', '  (e: Error) =>', '    e.message.includes(', "      'id',", '    ),', ');'].join('\n');
    assert.deepEqual(scan(source), { found: ['test/x.test.ts:5'], problems: [message(5, "'id'")] });
  });

  it('reports a literal once when an assert.throws is nested in the predicate of another', () => {
    const source = "assert.throws(f, (e: Error) => { assert.throws(g, (i: Error) => i.message.includes('id')); return true; });";
    assert.deepEqual(scan(source), { found: ['test/x.test.ts:1'], problems: [message(1, "'id'")] });
  });

  it('does not take a marker on the line of the call when the literal starts on a later line', () => {
    const source = ['assert.throws(f, (e: Error) =>', "  e.message.includes( // allow-short-includes: why", "    'id'));"].join('\n');
    assert.deepEqual(scan(source).problems, [message(3, "'id'")]);
  });

  const predicateLine = "assert.throws(f, (e: Error) => e.message.includes('id'));";
  const accepted: { title: string; line: string }[] = [
    { title: 'a line comment with a reason', line: `${predicateLine} // allow-short-includes: the message has no fixed prefix` },
    { title: 'a block comment with a reason', line: `${predicateLine} /* allow-short-includes: why */` },
    { title: 'a line comment whose reason is parenthesised', line: `${predicateLine} // allow-short-includes: (why)` },
  ];
  for (const { title, line } of accepted) {
    it(`allows a literal on a line carrying the marker: ${title}`, () => {
      assert.deepEqual(scan(line).problems, []);
    });
  }

  const rejected: { title: string; line: string }[] = [
    { title: 'a line comment with no reason', line: `${predicateLine} // allow-short-includes:` },
    { title: 'a line comment with whitespace only', line: `${predicateLine} // allow-short-includes:   ` },
    { title: 'a block comment with no reason', line: `${predicateLine} /* allow-short-includes: */` },
    { title: 'a block comment with only a star', line: `${predicateLine} /* allow-short-includes: **/` },
    { title: 'a quoted marker with no reason', line: `${predicateLine} "allow-short-includes:"` },
  ];
  for (const { title, line } of rejected) {
    it(`does not accept a marker without reason text: ${title}`, () => {
      assert.deepEqual(scan(line).problems, [message(1, "'id'")]);
    });
  }

  it('does not accept a valid marker on the line before the literal', () => {
    assert.deepEqual(scan(`// allow-short-includes: why\n${predicateLine}`).problems, [message(2, "'id'")]);
  });

  it('lists every literal includes call of a predicate in found whatever the literal length, and no call outside a predicate', () => {
    const source = [
      "assert.throws(f, (e: Error) => e.message.includes('id'));",
      "assert.rejects(g(), (e: Error) => e.message.includes('finding.id'));",
      "assert.ok(x.includes('id'));",
    ].join('\n');
    assert.deepEqual(scan(source), { found: ['test/x.test.ts:1', 'test/x.test.ts:2'], problems: [message(1, "'id'")] });
  });

  it('prefixes each entry with the name of its file', () => {
    const result = shortIncludesOf([{ name: 'a.test.ts', source: throwing("(e: Error) => e.message.includes('a')") }, { name: 'b.ts', source: "\n" + throwing("(e: Error) => e.message.includes('bb')") }]);
    assert.deepEqual(result, { found: ['test/a.test.ts:1', 'test/b.ts:2'], problems: [message(1, "'a'", 'throws', 'a.test.ts'), message(2, "'bb'", 'throws', 'b.ts')] });
  });

  it('reports a predicate wrapped in parentheses exactly as an unwrapped one, with its found entry', () => {
    assert.deepEqual(scan("assert.throws(f, ((e: Error) => e.message.includes('id')))"), { found: ['test/x.test.ts:1'], problems: [message(1, "'id'")] });
  });

  it('reports a predicate wrapped in two pairs of parentheses in assert.rejects', () => {
    assert.deepEqual(scan("assert.rejects(p, (((e: Error) => e.message.includes('ab'))))"), { found: ['test/x.test.ts:1'], problems: [message(1, "'ab'", 'rejects')] });
  });

  it('reports a parenthesized function expression predicate', () => {
    assert.deepEqual(scan("assert.throws(f, (function (e: Error) { return e.message.includes('id'); }))"), { found: ['test/x.test.ts:1'], problems: [message(1, "'id'")] });
  });

  it('honours the allow-short-includes marker on a parenthesized predicate', () => {
    assert.deepEqual(scan("assert.throws(f, ((e: Error) => e.message.includes('id'))) // allow-short-includes: why"), { found: ['test/x.test.ts:1'], problems: [] });
  });

  it('scans nothing for a parenthesized identifier or regex second argument', () => {
    assert.deepEqual(scan('assert.throws(f, (pred))'), { found: [], problems: [] });
    assert.deepEqual(scan('assert.throws(f, (/id/))'), { found: [], problems: [] });
    assert.deepEqual(scan("assert.throws(f, (list.includes('id')))"), { found: [], problems: [] });
  });
});

describe('expectErrorControlsOf', () => {
  const noControl = (line: number, file = 'a.test.ts') =>
    `test/${file}:${line}: @ts-expect-error has no positive control in its test; add the same value typed with no directive (Negative type tests in CODING_STANDARDS.md)`;
  const outside = (line: number, file = 'a.test.ts') =>
    `test/${file}:${line}: @ts-expect-error is outside an it() or test() callback, so it has no test to hold its positive control`;
  const scan = (source: string, name = 'a.test.ts') => expectErrorControlsOf([{ name, source }]);
  const lines = (...parts: string[]) => parts.join('\n');
  const directive = '// @ts-expect-error';

  it('accepts a directive whose it callback holds a typed control declaration', () => {
    const source = lines("it('x', () => {", '  const control: T = ok;', `  ${directive} reason`, '  const bad: T = wrong;', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:3'], problems: [] });
  });

  it('reports a directive whose only typed declaration is the one on the line after it', () => {
    const source = lines("it('x', () => {", `  ${directive} reason`, '  const bad: T = wrong;', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:2'], problems: [noControl(2)] });
  });

  it('reports a directive whose control sits in a sibling it callback', () => {
    const source = lines("it('a', () => {", '  const control: T = ok;', '});', "it('b', () => {", `  ${directive} reason`, '  bad();', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:5'], problems: [noControl(5)] });
  });

  it('reports a directive whose control declaration has no type annotation', () => {
    const source = lines("it('x', () => {", '  const control = ok;', `  ${directive} reason`, '  const bad: T = wrong;', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:3'], problems: [noControl(3)] });
  });

  it('accepts a directive in a test callback with a typed control', () => {
    const source = lines("test('x', () => {", '  const control: T = ok;', `  ${directive} reason`, '  bad();', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:3'], problems: [] });
  });

  it('reports each of two directives in one callback with no undirected typed declaration', () => {
    const source = lines("it('x', () => {", `  ${directive} one`, '  const a: T = wrong;', `  ${directive} two`, '  const b: T = wrong;', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:2', 'test/a.test.ts:4'], problems: [noControl(2), noControl(4)] });
  });

  it('reports a directive outside every it or test callback', () => {
    const source = lines("describe('x', () => {", `  ${directive} reason`, '  const bad: T = wrong;', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:2'], problems: [outside(2)] });
  });

  it('finds a block comment directive and one with no space after the slashes', () => {
    const source = lines("it('x', () => {", '  const control: T = ok;', '  /* @ts-expect-error */', '  bad();', '  //@ts-expect-error', '  bad();', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:3', 'test/a.test.ts:5'], problems: [] });
  });

  it('ignores directive text in string and template literals and in a comment that only mentions it', () => {
    const source = lines(
      "it('x', () => {",
      "  const s = '  // @ts-expect-error wrong type';",
      '  const t = `',
      '// @ts-expect-error in a template',
      '`;',
      '  // see @ts-expect-error below',
      '});',
    );
    assert.deepEqual(scan(source), { found: [], problems: [] });
  });

  it('skips a file whose name does not end in .test.ts', () => {
    const source = lines("it('x', () => {", `  ${directive} reason`, '  bad();', '});');
    assert.deepEqual(scan(source, 'helpers.ts'), { found: [], problems: [] });
  });

  it('treats an it.only callback as no test, so its directive is outside every callback', () => {
    const source = lines("it.only('x', () => {", '  const control: T = ok;', `  ${directive} reason`, '  bad();', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:3'], problems: [outside(3)] });
  });

  it('does not count a typed declaration in a test callback nested inside the directive\'s own', () => {
    const source = lines("it('outer', () => {", `  ${directive} reason`, '  bad();', "  it('inner', () => {", '    const control: T = ok;', '  });', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:2'], problems: [noControl(2)] });
  });

  it('holds a directive to the innermost callback, so a control only in the outer callback does not count', () => {
    const source = lines("it('outer', () => {", '  const control: T = ok;', "  it('inner', () => {", `    ${directive} reason`, '    bad();', '  });', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:4'], problems: [noControl(4)] });
  });

  it('accepts a directive whose innermost callback holds the control while the outer callback holds none', () => {
    const source = lines("it('outer', () => {", "  it('inner', () => {", '    const control: T = ok;', `    ${directive} reason`, '    bad();', '  });', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:4'], problems: [] });
  });

  it('counts a typed declaration at any depth of the callback, and a satisfies expression as no control', () => {
    const deep = lines("it('x', () => {", '  if (cond) {', '    const control: T = ok;', '  }', `  ${directive} reason`, '  bad();', '});');
    assert.deepEqual(scan(deep), { found: ['test/a.test.ts:5'], problems: [] });
    const satisfied = lines("it('x', () => {", '  const control = ok satisfies T;', `  ${directive} reason`, '  bad();', '});');
    assert.deepEqual(scan(satisfied), { found: ['test/a.test.ts:3'], problems: [noControl(3)] });
  });

  it('does not count a typed catch clause variable as the control', () => {
    const source = lines("it('x', () => {", `  ${directive} reason`, '  const bad: T = wrong;', '  try {} catch (e: unknown) {}', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:2'], problems: [noControl(2)] });
  });

  it('does not count a typed declaration in a for loop initializer as the control', () => {
    const source = lines("it('x', () => {", `  ${directive} reason`, '  const bad: T = wrong;', '  for (let i: number = 0; i < 1; i++) {}', '});');
    assert.deepEqual(scan(source), { found: ['test/a.test.ts:2'], problems: [noControl(2)] });
  });
});

describe('structure of test/', () => {
  it('has every *.test.ts file load git-env-guard.ts, directly or through helpers.ts', () => {
    assert.deepEqual(guardImportProblems(testFiles), []);
  });

  it('has no assert.throws or assert.rejects without a message matcher', () => {
    assert.deepEqual(testFiles.flatMap(file => unmatchedAsserts(`test/${file.name}`, file.source)), []);
  });

  it('has no assert.ok over .some() or .every()', () => {
    assert.deepEqual(someEveryAssertsOf(testFiles), []);
  });

  it('has no sub-second sleep without an allow-sub-second-sleep marker', () => {
    assert.deepEqual(subSecondSleepsOf(testFiles), []);
  });

  it('has no bare mkdtempSync without an allow-bare-mkdtemp marker', () => {
    assert.deepEqual(bareMkdtempsOf(testFiles), []);
  });

  it('has no short includes literal in an assert.throws or assert.rejects predicate without an allow-short-includes marker', () => {
    const { found, problems } = shortIncludesOf(testFiles);
    assert.deepEqual(problems, []);
    for (const file of ['check-tool-arguments', 'save-run']) {
      assert.ok(found.find(entry => entry.startsWith(`test/${file}.test.ts:`)), `no includes call in a predicate found in test/${file}.test.ts: ${found.join(', ')}`);
    }
  });

  it('has a positive control in the test of each @ts-expect-error directive', () => {
    const { found, problems } = expectErrorControlsOf(testFiles);
    assert.deepEqual(problems, []);
    assert.ok(found.find(entry => entry.startsWith('test/review-record.test.ts:')), `no directive found in test/review-record.test.ts: ${found.join(', ')}`);
    assert.deepEqual(found.filter(entry => entry.startsWith('test/comment-only.test.ts:')), []);
  });

  it('has no mock.module call', () => {
    assert.deepEqual(testFiles.flatMap(file => mockModuleCalls(`test/${file.name}`, file.source)), []);
  });

  it('has no it/test callback without an assertion call, and still finds one in a fixture file in a temp dir', () => {
    assert.deepEqual(assertionFreeTestProblems(testFiles), []);
    assert.ok(testFiles.length > 0, `no test files scanned: ${TESTS}`);
    using temp = tempDir('no-assertion-');
    const fixture = join(temp.root, 'no-assertion.test.ts');
    writeFileSync(fixture, "it('a', () => {\n  const x = 1;\n});\n");
    assert.deepEqual(assertionFreeTestProblems([{ name: 'no-assertion.test.ts', source: readFileSync(fixture, 'utf8') }]), ['test/no-assertion.test.ts:1: it/test callback with no assertion call; add at least one assert call, or mark the it/test line with allow-no-assertion: <reason>']);
  });

  it('has no module-mocks flag in scripts/test.sh', () => {
    assert.deepEqual(moduleMockFlag('scripts/test.sh', readFileSync(fileURLToPath(new URL('../scripts/test.sh', import.meta.url)), 'utf8')), []);
  });
});

describe('objectLiteralAssertions', () => {
  const fix = 'give the type with an annotation or satisfies instead';
  it('flags each asserted object-literal form, in source order, at the line the assertion starts', () => {
    const source = [
      "const a = { kind: 'end' } as CarryDestination;",
      'const b = ({ a: 1 }) as T;',
      'const c = (({ a: 1 })) as T;',
      'const d = <T>{ a: 1 };',
      'const e = {} as never;',
      'f({ a: 1 } as T);',
      'function g() {',
      '  return { a: 1 } as T;',
      '}',
    ].join('\n');
    assert.deepEqual(objectLiteralAssertions('src/x.ts', source), [
      `src/x.ts:1: object literal asserted as CarryDestination; ${fix}`,
      `src/x.ts:2: object literal asserted as T; ${fix}`,
      `src/x.ts:3: object literal asserted as T; ${fix}`,
      `src/x.ts:4: object literal asserted as T; ${fix}`,
      `src/x.ts:5: object literal asserted as never; ${fix}`,
      `src/x.ts:6: object literal asserted as T; ${fix}`,
      `src/x.ts:8: object literal asserted as T; ${fix}`,
    ]);
  });

  it('reports the line of the opening brace or parenthesis of a multi-line literal', () => {
    const source = ['const a = {', '  a: 1,', '} as T;', 'const b = ({', '  a: 1,', '}) as U;'].join('\n');
    assert.deepEqual(objectLiteralAssertions('src/x.ts', source), [
      `src/x.ts:1: object literal asserted as T; ${fix}`,
      `src/x.ts:4: object literal asserted as U; ${fix}`,
    ]);
  });

  it('reports the line of the opening parenthesis when the brace is on a later line', () => {
    const source = ['const c = (', '  {', '    a: 1,', '  }', ') as V;'].join('\n');
    assert.deepEqual(objectLiteralAssertions('src/x.ts', source), [`src/x.ts:1: object literal asserted as V; ${fix}`]);
  });

  it('reports the line of the < of an angle-bracket assertion', () => {
    const source = ['const a =', '  <T>{', '    a: 1,', '  };'].join('\n');
    assert.deepEqual(objectLiteralAssertions('src/x.ts', source), [`src/x.ts:2: object literal asserted as T; ${fix}`]);
  });

  it('collapses each whitespace run of a multi-line asserted type to one space', () => {
    const source = ['const a = { a: 1 } as {', '  a: number;', '  b?: string;', '};'].join('\n');
    assert.deepEqual(objectLiteralAssertions('src/x.ts', source), [`src/x.ts:1: object literal asserted as { a: number; b?: string; }; ${fix}`]);
  });

  it('lets const, unknown and any assertions, satisfies, annotations, non-object operands and comment or string text through', () => {
    const source = [
      'const a = { a: 1 } as const;',
      'const b = <const>{ a: 1 };',
      'const c = { a: 1 } as unknown;',
      'const d = {} as any;',
      'const e = { a: 1 } as unknown as T;',
      'const f = { a: 1 } satisfies T;',
      'const g: T = { a: 1 };',
      'const h = [1] as T;',
      'const i = value as T;',
      '// { a: 1 } as T',
      '/* { a: 1 } as T */',
      "const j = '{ a: 1 } as T';",
      'const k = `{ a: 1 } as T`;',
    ].join('\n');
    assert.deepEqual(objectLiteralAssertions('src/x.ts', source), []);
  });

  it('objectLiteralAssertionsOf prefixes src/<name> for every given file', () => {
    assert.deepEqual(
      objectLiteralAssertionsOf([
        { name: 'bad.ts', source: 'const a = 1;\nconst b = { a: 1 } as T;' },
        { name: 'ok.ts', source: 'const a = { a: 1 } as const;' },
      ]),
      [`src/bad.ts:2: object literal asserted as T; ${fix}`],
    );
  });
});

describe('scratchDirTemplateJoins and nativeScratchDirJoinsOf', () => {
  const message = (name: string, line: number) => `src/${name}:${line}: native join of config.scratchDir interpolated into a template literal; build the relative path with posix.join`;
  const flagged = (source: string) => nativeScratchDirJoinsOf([{ name: 'x.ts', source }]);

  it('flags a native join of ws.config.scratchDir as a template substitution, at the line the call starts', () => {
    assert.deepEqual(flagged("const a = 1;\nconst b = `${join(ws.config.scratchDir, feature, 'issues')}`;"), [message('x.ts', 2)]);
  });

  it('flags the call when parentheses surround it', () => {
    assert.deepEqual(flagged("const b = `${(join(ws.config.scratchDir, 'x'))}`;"), [message('x.ts', 1)]);
  });

  it('flags the call in a tagged template, on any receiver', () => {
    assert.deepEqual(flagged('const b = tag`${join(workspace.config.scratchDir, f)}`;'), [message('x.ts', 1)]);
  });

  it('reports the line where a multi-line call starts', () => {
    assert.deepEqual(flagged(['const b = `x ${', '  join(', '    ws.config.scratchDir,', '    f,', '  )', '}`;'].join('\n')), [message('x.ts', 2)]);
  });

  it('does not flag posix.join of config.scratchDir', () => {
    assert.deepEqual(flagged('const b = `${posix.join(ws.config.scratchDir, f)}`;'), []);
  });

  it('does not flag an absolute path built from ws.root, inside or outside a template', () => {
    assert.deepEqual(flagged('const a = `${join(ws.root, ws.config.scratchDir)}`;\nconst b = join(ws.root, ws.config.scratchDir);'), []);
  });

  it('does not flag a join outside a template literal', () => {
    assert.deepEqual(flagged('const p = join(ws.config.scratchDir, f);'), []);
  });

  it('does not flag a join that is only a branch of a conditional substitution', () => {
    assert.deepEqual(flagged("const b = `${ok ? join(ws.config.scratchDir, f) : ''}`;"), []);
  });

  it('does not flag a join wrapped in another call', () => {
    assert.deepEqual(flagged('const b = `${String(join(ws.config.scratchDir, f))}`;'), []);
  });

  it('does not flag a member-callee join other than posix.join', () => {
    assert.deepEqual(flagged('const b = `${path.join(ws.config.scratchDir, f)}`;'), []);
  });

  it('does not flag a first argument without a receiver.config.scratchDir chain', () => {
    assert.deepEqual(flagged('const a = `${join(scratchDir, f)}`;\nconst b = `${join(config.scratchDir, f)}`;'), []);
  });

  it('does not flag a first argument whose properties are not named config and scratchDir', () => {
    assert.deepEqual(flagged('const a = `${join(ws.other.scratchDir, f)}`;\nconst b = `${join(ws.config.other, f)}`;'), []);
  });

  it('does not flag join text in a string literal or a comment', () => {
    assert.deepEqual(flagged("const a = 'join(ws.config.scratchDir, f)';\n// `${join(ws.config.scratchDir, f)}`\n/* `${join(ws.config.scratchDir, f)}` */"), []);
  });

  it('nativeScratchDirJoinsOf prefixes src/<name> for every given file and skips a clean file', () => {
    assert.deepEqual(
      nativeScratchDirJoinsOf([
        { name: 'bad.ts', source: 'const a = 1;\nconst b = `${join(ws.config.scratchDir, f)}`;\nconst c = 2;' },
        { name: 'ok.ts', source: 'const a = `${posix.join(ws.config.scratchDir, f)}`;' },
      ]),
      [message('bad.ts', 2)],
    );
  });

  it('scratchDirTemplateJoins records native false for posix.join and native true for join, each at the line the call starts, and nothing for join(ws.root, ws.config.scratchDir)', () => {
    const source = [
      'const a = `${posix.join(ws.config.scratchDir, f)}`;',
      'const b = `${join(ws.config.scratchDir, f)}`;',
      'const c = `${join(ws.root, ws.config.scratchDir)}`;',
    ].join('\n');
    assert.deepEqual(scratchDirTemplateJoins('x.ts', source), [
      { line: 1, native: false },
      { line: 2, native: true },
    ]);
  });
});

describe('structure of src/', () => {
  it('has no comment that cites a ticket decision number', () => {
    assert.deepEqual(files.flatMap(file => decisionCitations(`src/${file.name}`, file.source)), []);
  });

  it(`has no file over ${MAX_LINES} lines`, () => {
    const long = files.filter(file => lineCount(file.source) > MAX_LINES).map(file => `src/${file.name}:${lineCount(file.source)}: ${lineCount(file.source)} lines, over the limit of ${MAX_LINES}`);
    assert.deepEqual(long, []);
  });

  it('has no runtime import cycle (a type-only import is erased, so it cannot cycle)', () => {
    const graph = new Map(files.map(file => [file.name, importsOf(file.source, { runtimeOnly: true })]));
    assert.deepEqual(cyclesOf(graph), []);
  });

  it('has no re-export shim between its modules', () => {
    assert.deepEqual(files.flatMap(file => reExportsOf(`src/${file.name}`, file.source)), []);
  });

  it('has no object literal asserted with as T or <T>', () => {
    assert.deepEqual(objectLiteralAssertionsOf(files), []);
  });

  it('has no native join of config.scratchDir interpolated into a template literal, and still finds the posix.join substitutions of src/index.ts', () => {
    assert.deepEqual(nativeScratchDirJoinsOf(files), []);
    const index = files.find(file => file.name === 'index.ts')?.source ?? '';
    const lineOf = (needle: string) => index.slice(0, index.indexOf(needle)).split('\n').length;
    const issues = lineOf("posix.join(ws.config.scratchDir, feature, 'issues')");
    const retro = lineOf("posix.join(ws.config.scratchDir, feature, 'retro.md')");
    assert.deepEqual(scratchDirTemplateJoins('index.ts', index).filter(record => !record.native), [
      { line: issues, native: false },
      { line: retro, native: false },
    ]);
  });
});

describe('structure of the implementer test-scope wording', () => {
  it('sits in exactly the files the AGENTS.md list names', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const tracked = contentsOfFiles(root, execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0'));
    assert.deepEqual(testScopeProblems(tracked.get('AGENTS.md') ?? '', tracked), []);
  });
});

describe('submitWordingProblems', () => {
  const agents = ['The /factory submit wording sits in four places:', '- `a.ts`: the dialog, key phrase "alpha beta".', '- `b.ts`: the line, key phrase "gamma".', ''].join('\n');
  it('names the file and phrase of a listed file that lacks its phrase, and nothing for one that holds it', () => {
    const problems = submitWordingProblems(agents, new Map([['a.ts', 'x alpha beta y'], ['b.ts', 'nothing']]));
    assert.deepEqual(problems, ['b.ts: listed in AGENTS.md but does not hold "gamma"']);
  });

  it('names the path of a bullet with no double-quoted key phrase', () => {
    const problems = submitWordingProblems('The /factory submit wording list:\n- `a.ts`: the dialog.\n', new Map([['a.ts', 'x']]));
    assert.deepEqual(problems, ['a.ts: AGENTS.md bullet gives no double-quoted key phrase']);
  });

  it('reports the list as not found without the heading line or without bullets', () => {
    const notFound = ['AGENTS.md: /factory submit wording list not found'];
    assert.deepEqual(submitWordingProblems('nothing here', new Map()), notFound);
    assert.deepEqual(submitWordingProblems('The /factory submit wording sits here.\n\nText.', new Map()), notFound);
  });

  it('holds for the git-tracked files', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const tracked = contentsOfFiles(root, execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0'));
    assert.deepEqual(submitWordingProblems(tracked.get('AGENTS.md') ?? '', tracked), []);
  });

  it('reports a drifted src/submit.ts over the git-tracked files', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const tracked = contentsOfFiles(root, execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0'));
    const agentsMd = tracked.get('AGENTS.md') ?? '';
    const phrase = /"([^"]+)"/.exec(agentsMd.split('\n').find(line => line.startsWith('- `src/submit.ts`')) ?? '')?.[1];
    assert.ok(phrase, 'AGENTS.md src/submit.ts bullet gives a double-quoted key phrase');
    const submit = tracked.get('src/submit.ts') ?? '';
    assert.ok(submit.includes(phrase), 'tracked src/submit.ts holds the key phrase');
    const drifted = submit.split(phrase).join('');
    assert.ok(!drifted.includes(phrase), 'removing every occurrence leaves no phrase');
    const problems = submitWordingProblems(agentsMd, new Map(tracked).set('src/submit.ts', drifted));
    assert.deepEqual(problems, [`src/submit.ts: listed in AGENTS.md but does not hold "${phrase}"`]);
    assert.equal(tracked.get('src/submit.ts'), submit);
  });
});

describe('exitSuffixProblems', () => {
  const SUFFIX = '; echo "exit $?"';
  const notFound = ['agents/factory-implementer.md: Running checks section not found'];
  const notHeld = ['agents/factory-implementer.md: Running checks section does not hold `; echo "exit $?"`'];

  it('returns nothing when the Running checks section holds the suffix', () => {
    const text = ['## Fix mode', 'x', '## Running checks', `Append \`${SUFFIX}\` to a command.`, '## Final report', 'y'].join('\n');
    assert.deepEqual(exitSuffixProblems(text), []);
  });

  it('refuses a Running checks section without the suffix even when earlier and later sections hold it', () => {
    const text = ['## Fix mode', `Use \`${SUFFIX}\`.`, '## Running checks', 'Run the checks.', '## Final report', `The \`${SUFFIX}\` suffix.`].join('\n');
    assert.deepEqual(exitSuffixProblems(text), notHeld);
  });

  it('reports the section as not found when no line equals the heading', () => {
    const text = ['### Running checks', `Append \`${SUFFIX}\`.`].join('\n');
    assert.deepEqual(exitSuffixProblems(text), notFound);
  });

  it('accepts a Running checks section that is the last section and holds the suffix', () => {
    const text = ['## Fix mode', 'x', '## Running checks', `Append \`${SUFFIX}\`.`].join('\n');
    assert.deepEqual(exitSuffixProblems(text), []);
  });

  it('ends the section at the next `## ` line, so a suffix only after it is refused', () => {
    const text = ['## Running checks', 'Run the checks.', '## Final report', `Append \`${SUFFIX}\`.`].join('\n');
    assert.deepEqual(exitSuffixProblems(text), notHeld);
  });

  it('does not pin the wording of the Running checks paragraph: other prose around the suffix passes', () => {
    const text = ['## Running checks', `Reworded: finish with \`${SUFFIX}\`, then read the number.`, '## Final report', 'y'].join('\n');
    assert.deepEqual(exitSuffixProblems(text), []);
  });

  it('does not check the Final report section: a text whose only suffix is in Running checks passes', () => {
    const text = ['## Running checks', `Append \`${SUFFIX}\`.`, '## Final report', 'No mention of the suffix here.'].join('\n');
    assert.deepEqual(exitSuffixProblems(text), []);
  });

  it('requires the exact heading: a longer `## Running checks extra` heading is not the section', () => {
    const text = ['## Running checks extra', `Append \`${SUFFIX}\`.`].join('\n');
    assert.deepEqual(exitSuffixProblems(text), notFound);
  });

  it('uses the first `## Running checks` heading: a suffix only under a duplicate later heading is not held', () => {
    const text = ['## Running checks', 'Run the checks.', '## Final report', 'y', '## Running checks', `Append \`${SUFFIX}\`.`].join('\n');
    assert.deepEqual(exitSuffixProblems(text), notHeld);
  });

  it('ends the section only at a `## ` line: a `### ` sub-heading does not end it', () => {
    const text = ['## Running checks', 'Intro.', '### Details', `Append \`${SUFFIX}\`.`, '## Final report', 'y'].join('\n');
    assert.deepEqual(exitSuffixProblems(text), []);
  });

  it('holds for the git-tracked agents/factory-implementer.md', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const tracked = contentsOfFiles(root, ['agents/factory-implementer.md']);
    assert.deepEqual(exitSuffixProblems(tracked.get('agents/factory-implementer.md') ?? ''), []);
  });

  it('reports a real implementer file whose Running checks section lost the suffix', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const text = contentsOfFiles(root, ['agents/factory-implementer.md']).get('agents/factory-implementer.md') ?? '';
    const lines = text.split('\n');
    const start = lines.indexOf('## Running checks');
    assert.notEqual(start, -1, 'the real file has a Running checks heading');
    const next = lines.findIndex((line, index) => index > start && line.startsWith('## '));
    const end = next === -1 ? lines.length : next;
    const drifted = lines.map((line, index) => (index > start && index < end ? line.split(SUFFIX).join('') : line)).join('\n');
    assert.ok(text.split('\n').slice(start + 1, end).join('\n').includes(SUFFIX), 'the real Running checks section holds the suffix');
    assert.ok(drifted.includes(SUFFIX), 'the Final report section keeps the suffix');
    assert.deepEqual(exitSuffixProblems(drifted), notHeld);
  });
});

function tsSourceTexts(root: string): string[] {
  return ['src', 'test']
    .flatMap(dir => readdirSync(join(root, dir), { recursive: true }).map(name => `${dir}/${String(name)}`))
    .filter(path => path.endsWith('.ts') && path !== 'test/structure.test.ts')
    .map(path => readFileSync(join(root, path), 'utf8'));
}

describe('structure of the CODING_STANDARDS.md references', () => {
  const paths = new Set(['src/a.ts', 'src']);
  const sources = ['export function evidenceHeadline() {}'];

  it('reports a src/ path outside the path set and accepts a file or directory in it', () => {
    assert.deepEqual(standardsReferenceProblems('x `src/a.ts` `src/` `src/gone.ts`\n', paths, sources), ['CODING_STANDARDS.md:1: `src/gone.ts` names no existing path']);
  });

  it('reports a camelCase name held by no source as a whole word, with or without ()', () => {
    assert.deepEqual(standardsReferenceProblems('`evidenceHeadline` `evidenceHead()` `evidenceHeadline()`\n', paths, sources), ['CODING_STANDARDS.md:1: `evidenceHead()` is in no src/ or test/ .ts file']);
  });

  it('reports the 1-based line, skips fenced blocks, other span kinds and past-history paragraphs', () => {
    const text = ['ok', '', '```', '`goneName` `src/no.ts`', '```', '', '`factory_carry` `Map` `OMP` `assert.ok` `test/helpers.ts` `node`', '', 'Example (past history): `goneName`', 'and `src/no.ts`', '', '`goneName`', ''].join('\n');
    assert.deepEqual(standardsReferenceProblems(text, paths, sources), ['CODING_STANDARDS.md:12: `goneName` is in no src/ or test/ .ts file']);
  });

  it('reports a name a source holds only at the end of a longer word', () => {
    assert.deepEqual(standardsReferenceProblems('`evidenceHead`\n', paths, ['const xevidenceHead = 1']), ['CODING_STANDARDS.md:1: `evidenceHead` is in no src/ or test/ .ts file']);
  });

  it('finds no stale reference in the real CODING_STANDARDS.md', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
    const paths = new Set(tracked.flatMap(path => path.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))));
    const texts = tsSourceTexts(root);
    assert.deepEqual(standardsReferenceProblems(readFileSync(join(root, 'CODING_STANDARDS.md'), 'utf8'), paths, texts), []);
  });

  it('reads nested src/ and test/ .ts files and excludes only the root structure test', () => {
    using temp = tempDir('standards-');
    const root = temp.root;
    for (const dir of ['src/sub', 'test/sub']) mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, 'src/sub/a.ts'), 'srcNestedName');
    writeFileSync(join(root, 'test/sub/b.ts'), 'testNestedName');
    writeFileSync(join(root, 'test/sub/structure.test.ts'), 'nestedSameName');
    writeFileSync(join(root, 'test/structure.test.ts'), 'rootExcludedName');
    const texts = tsSourceTexts(root);
    const text = '`srcNestedName` `testNestedName` `nestedSameName` `rootExcludedName`';
    assert.deepEqual(standardsReferenceProblems(text, new Set(), texts), ['CODING_STANDARDS.md:1: `rootExcludedName` is in no src/ or test/ .ts file']);
  });
});

describe('standardsDeclarationProblems', () => {
  const sources = (files: Record<string, string>) => new Map(Object.entries(files));
  const message = (line: number, span: string, files: string) => `CODING_STANDARDS.md:${line}: \`${span}\` is declared in no src/ file its sentence names: ${files}`;

  it('reports a name a tied file only imports and calls, with the whole message in one element', () => {
    const map = sources({ 'src/ledger.ts': "import { findingLocation } from './finding-text.ts';\nfindingLocation();\n", 'src/finding-text.ts': 'export function findingLocation() {}\n' });
    assert.deepEqual(standardsDeclarationProblems("A finding's location is `findingLocation`, all in `src/ledger.ts`.\n", map), [
      'CODING_STANDARDS.md:1: `findingLocation` is declared in no src/ file its sentence names: `src/ledger.ts`',
    ]);
  });

  const text = 'The `fooBar` is in `src/a.ts`.\n';
  const declaring: [string, string][] = [
    ['FunctionDeclaration', 'export function fooBar() {}'],
    ['ClassDeclaration', 'class fooBar {}'],
    ['InterfaceDeclaration', 'interface fooBar {}'],
    ['TypeAliasDeclaration', 'type fooBar = string;'],
    ['EnumDeclaration', 'enum fooBar { A }'],
    ['VariableDeclaration', 'export const fooBar = 1;'],
    ['VariableDeclaration in a function body', 'function run() { const fooBar = 1; return fooBar; }'],
    ['MethodDeclaration', 'class C { fooBar() {} }'],
    ['PropertyDeclaration', 'class C { fooBar = 1; }'],
    ['PropertySignature', 'interface I { fooBar: string }'],
    ['MethodSignature', 'interface I { fooBar(): void }'],
    ['GetAccessorDeclaration', 'class C { get fooBar() { return 1; } }'],
    ['SetAccessorDeclaration', 'class C { set fooBar(value: number) {} }'],
    ['Parameter', 'function run(fooBar: number) {}'],
    ['BindingElement', 'function run({ fooBar }: any) {}'],
  ];
  for (const [kind, source] of declaring) {
    it(`accepts a name declared by a ${kind}`, () => {
      assert.deepEqual(standardsDeclarationProblems(text, sources({ 'src/a.ts': source })), []);
    });
  }

  const notDeclaring: [string, string][] = [
    ['an ImportSpecifier', "import { fooBar } from './b.ts';"],
    ['a default ImportClause', "import fooBar from './b.ts';"],
    ['a NamespaceImport', "import * as fooBar from './b.ts';"],
    ['an ExportSpecifier', 'export { fooBar };'],
    ['an object-literal PropertyAssignment', 'export const holder = { fooBar: 1 };'],
    ['a ShorthandPropertyAssignment', 'export const holder = { fooBar };'],
    ['a plain reference', 'fooBar();'],
  ];
  for (const [kind, source] of notDeclaring) {
    it(`reports a name that only ${kind} holds`, () => {
      assert.deepEqual(standardsDeclarationProblems(text, sources({ 'src/a.ts': source })), [message(1, 'fooBar', '`src/a.ts`')]);
    });
  }

  it('passes a name that any one of the files named in the sentence declares, and lists each file once in order', () => {
    const map = sources({ 'src/a.ts': '', 'src/b.ts': 'export const fooBar = 1;' });
    assert.deepEqual(standardsDeclarationProblems('`fooBar` is in `src/a.ts`, `src/b.ts` and `src/a.ts` again.\n', map), []);
    assert.deepEqual(standardsDeclarationProblems('`fooBar` and `barBaz` are in `src/a.ts`, `src/b.ts` and `src/a.ts` again.\n', map), [message(1, 'barBaz', '`src/a.ts`, `src/b.ts`')]);
    const reversed = '`fooBar` and `barBaz` are in `src/b.ts`, `src/a.ts` and `src/b.ts` again.\n';
    assert.deepEqual(standardsDeclarationProblems(reversed, map), [message(1, 'barBaz', '`src/b.ts`, `src/a.ts`')]);
  });

  it('reports each failing span and keeps the span as written, with its ()', () => {
    assert.deepEqual(standardsDeclarationProblems('Call `fooBar()` and `barBaz` in `src/a.ts`.\n', sources({ 'src/a.ts': '' })), [message(1, 'fooBar()', '`src/a.ts`'), message(1, 'barBaz', '`src/a.ts`')]);
  });

  it('ties a name only to files named in its own sentence', () => {
    assert.deepEqual(standardsDeclarationProblems('The `fooBar` is here. See `src/a.ts` for it.\n', sources({ 'src/a.ts': '' })), []);
    assert.deepEqual(standardsDeclarationProblems('See `src/a.ts` for it! The `fooBar` is here? Yes.\n', sources({ 'src/a.ts': '' })), []);
    assert.deepEqual(standardsDeclarationProblems('Is `fooBar` here? See `src/a.ts` for it.\n', sources({ 'src/a.ts': '' })), []);
  });

  it('does not end a sentence at a dot inside a span or before a non-whitespace character', () => {
    const map = sources({ 'src/a.ts': '' });
    assert.deepEqual(standardsDeclarationProblems('Its `.describe()` text on `fooBar` is in `src/a.ts`.\n', map), [message(1, 'fooBar', '`src/a.ts`')]);
    assert.deepEqual(standardsDeclarationProblems('The `fooBar` and `e.g. x` are in `src/a.ts`.\n', map), [message(1, 'fooBar', '`src/a.ts`')]);
    assert.deepEqual(standardsDeclarationProblems('The `fooBar` has version 1.2 and lives in `src/a.ts`.\n', map), [message(1, 'fooBar', '`src/a.ts`')]);
  });

  it('joins the lines of a paragraph and reports the line that holds the span', () => {
    assert.deepEqual(standardsDeclarationProblems('Intro line\n\nThis sentence starts here\nand names `fooBar` in `src/a.ts`.\n', sources({ 'src/a.ts': '' })), [message(4, 'fooBar', '`src/a.ts`')]);
    assert.deepEqual(standardsDeclarationProblems('The `fooBar` is\nin `src/a.ts`', sources({ 'src/a.ts': '' })), [message(1, 'fooBar', '`src/a.ts`')]);
  });

  it('skips fenced blocks and past-history paragraphs', () => {
    const map = sources({ 'src/a.ts': '' });
    assert.deepEqual(standardsDeclarationProblems('```\n`fooBar` in `src/a.ts`.\n```\n', map), []);
    assert.deepEqual(standardsDeclarationProblems('Example (past history): `fooBar`\nin `src/a.ts`.\n', map), []);
    assert.deepEqual(standardsDeclarationProblems('Next `fooBar` in `src/a.ts`.\n', map), [message(1, 'fooBar', '`src/a.ts`')]);
  });

  it('ties no name to a directory, a non-.ts file, a file outside src/, a path absent from the map, or a span without an uppercase letter', () => {
    const map = sources({ 'src/a.ts': '', 'src/': '', 'src/notes.md': '', 'test/a.ts': '' });
    for (const file of ['src/', 'src/notes.md', 'test/a.ts', 'src/gone.ts']) {
      assert.deepEqual(standardsDeclarationProblems(`The \`fooBar\` is in \`${file}\`.\n`, map), [], file);
    }
    assert.deepEqual(standardsDeclarationProblems('The `restack` is in `src/a.ts`.\n', map), []);
  });

  it('leaves a path absent from the map out of the file list', () => {
    assert.deepEqual(standardsDeclarationProblems('The `fooBar` is in `src/gone.ts` and `src/a.ts`.\n', sources({ 'src/a.ts': '' })), [message(1, 'fooBar', '`src/a.ts`')]);
  });

  it('reports a span absent from every source independently of the reference check', () => {
    const text = 'The `goneName` is in `src/a.ts`.\n';
    const map = sources({ 'src/a.ts': '' });
    assert.deepEqual(standardsReferenceProblems(text, new Set(['src/a.ts']), ['']), ['CODING_STANDARDS.md:1: `goneName` is in no src/ or test/ .ts file']);
    assert.deepEqual(standardsDeclarationProblems(text, map), [message(1, 'goneName', '`src/a.ts`')]);
  });
});

describe('trackedSrcSources', () => {
  it('reads every git-tracked .ts file under src/ at any depth and nothing else', () => {
    using temp = tempDir('tracked-src-');
    initRepo(temp.root, { 'src/top.ts': 'top', 'src/sub/nested.ts': 'nested', 'src/notes.md': 'notes', 'test/a.ts': 'test' });
    writeFileSync(join(temp.root, 'src/untracked.ts'), 'untracked');
    assert.deepEqual(trackedSrcSources(temp.root), new Map([['src/sub/nested.ts', 'nested'], ['src/top.ts', 'top']]));
  });

  it('skips a tracked src/ file deleted from the working tree', () => {
    using temp = tempDir('tracked-src-gone-');
    initRepo(temp.root, { 'src/kept.ts': 'kept', 'src/sub/gone.ts': 'gone' });
    rmSync(join(temp.root, 'src/sub/gone.ts'));
    assert.deepEqual(trackedSrcSources(temp.root), new Map([['src/kept.ts', 'kept']]));
    assert.match(execFileSync('git', ['ls-files'], { cwd: temp.root, encoding: 'utf8' }), /src\/sub\/gone\.ts/);
  });

  it('finds no camelCase name of the real CODING_STANDARDS.md that its sentence leaves undeclared', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    assert.deepEqual(standardsDeclarationProblems(readFileSync(join(root, 'CODING_STANDARDS.md'), 'utf8'), trackedSrcSources(root)), []);
  });
});

function sharedReferences(reviewDir: string): { file: string; ref: string }[] {
  const found: { file: string; ref: string }[] = [];
  for (const name of readdirSync(reviewDir).filter(n => n.endsWith('.md')).sort()) {
    const text = readFileSync(join(reviewDir, name), 'utf8');
    for (const match of text.matchAll(/<reference dir>\/\.\.\/([^\s`<>]+?\.md)/g)) found.push({ file: name, ref: match[1]! });
  }
  return found;
}

function sharedReferenceProblems(reviewDir: string, referencesDir: string): string[] {
  return sharedReferences(reviewDir)
    .filter(({ ref }) => !existsSync(join(referencesDir, ref)))
    .map(({ file, ref }) => `${file}: <reference dir>/../${ref} is missing from the references directory`);
}

describe('structure of the review references', () => {
  it('every shared reference path named in review/*.md exists', () => {
    const references = fileURLToPath(new URL('../skills/software-factory/references', import.meta.url));
    assert.deepEqual(sharedReferenceProblems(join(references, 'review'), references), []);
    const names = new Set(sharedReferences(join(references, 'review')).map(r => r.ref));
    assert.ok(names.has('known-observations.md') && names.has('prose-rules.md'), `found: ${[...names].join(', ')}`);
  });

  it('reports a shared reference path whose file is missing', () => {
    using temp = tempDir('refs-');
    mkdirSync(join(temp.root, 'review'));
    writeFileSync(join(temp.root, 'known-observations.md'), 'x');
    writeFileSync(join(temp.root, 'review/a.md'), 'Apply `<reference dir>/../known-observations.md` and `<reference dir>/../prose-rulez.md` and `<reference dir>/../prose+rules.md`.');
    assert.deepEqual(sharedReferenceProblems(join(temp.root, 'review'), temp.root), ['a.md: <reference dir>/../prose-rulez.md is missing from the references directory', 'a.md: <reference dir>/../prose+rules.md is missing from the references directory']);
  });
});

const LINE_LIMIT = 120;
const FENCE = /^\s*(`{3,}|~{3,})/;

/** One message per README-style `.md` prose line or `.sh` comment line over 120 code points; fenced code blocks and table rows are exempt. */
export function longLines(sources: { name: string; source: string }[]): string[] {
  const found: string[] = [];
  for (const { name, source } of sources) {
    const markdown = name.endsWith('.md');
    if (!markdown && !name.endsWith('.sh')) continue;
    let fence: string | null = null;
    source.split('\n').forEach((line, index) => {
      if (markdown) {
        if (fence !== null) {
          const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
          if (close && close[0] === fence[0] && close.length >= fence.length) fence = null;
          return;
        }
        const open = FENCE.exec(line)?.[1];
        if (open) { fence = open; return; }
        if (/^\s*\|/.test(line)) return;
      } else if (!/^\s*#/.test(line)) return;
      const length = [...line].length;
      if (length > LINE_LIMIT) found.push(`${name}:${index + 1}: ${length} characters, over the limit of ${LINE_LIMIT}`);
    });
  }
  return found;
}

describe('longLines', () => {
  const md = (source: string) => longLines([{ name: 'README.md', source }]);
  const sh = (source: string) => longLines([{ name: 'a.sh', source }]);
  const over = (n: number, line: number, name = 'README.md') => `${name}:${line}: ${n} characters, over the limit of 120`;

  it('allows 120 code points and reports 121 with a 1-based line', () => {
    assert.deepEqual(md(`short\n${'a'.repeat(120)}`), []);
    assert.deepEqual(md(`short\n${'a'.repeat(121)}`), [over(121, 2)]);
  });

  it('reports list items, headings and indented continuations', () => {
    const text = 'a'.repeat(117);
    assert.deepEqual(md(`- ${'a'.repeat(119)}\n## ${text}x\n    ${'a'.repeat(117)}`), [over(121, 1), over(121, 2), over(121, 3)]);
  });

  it('exempts fenced blocks by the closing rule and reports after a closed fence', () => {
    const long = 'a'.repeat(200);
    assert.deepEqual(md(`\`\`\`\n${long}\n\`\`\`\n~~~\n${long}\n~~~\n  \`\`\`json\n${long}\n  \`\`\``), []);
    assert.deepEqual(md(`\`\`\`\n~~~\n${long}\n\`\`\``), []);
    assert.deepEqual(md(`\`\`\`\n\`\`\`\n\`\`\`\`\n${long}\n\`\`\`\n${long}`), []);
    assert.deepEqual(md(`\`\`\`\nx\n\`\`\`\n${'a'.repeat(121)}`), [over(121, 4)]);
    assert.deepEqual(md(`~~~\n\`\`\`\n${long}`), []);
  });

  it('exempts table rows', () => {
    const row = `| ${'a'.repeat(128)} |`;
    assert.deepEqual(md(`${row}\n  ${row}`), []);
  });

  it('checks only comment lines of .sh files', () => {
    const long = 'a'.repeat(200);
    assert.deepEqual(sh(`# ${'a'.repeat(119)}\n  # ${'a'.repeat(117)}\necho ${long}\necho x # ${long}`), [over(121, 1, 'a.sh'), over(121, 2, 'a.sh')]);
  });

  it('counts code points', () => {
    assert.deepEqual(md('…'.repeat(120)), []);
    assert.deepEqual(md('…'.repeat(121)), [over(121, 1)]);
    assert.deepEqual(md('😀'.repeat(120)), []);
    assert.deepEqual(md('😀'.repeat(121)), [over(121, 1)]);
  });

  it('ignores other names and keeps input then line order', () => {
    const long = 'a'.repeat(200);
    assert.deepEqual(longLines([{ name: 'notes.txt', source: long }]), []);
    assert.deepEqual(longLines([{ name: 'b.md', source: `${long}\n${long}` }, { name: 'a.sh', source: `# ${long}` }]), [over(200, 1, 'b.md'), over(200, 2, 'b.md'), over(202, 1, 'a.sh')]);
  });

  it('finds no overlong line in README.md or the tracked scripts/*.sh', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const scripts = execFileSync('git', ['ls-files', '-z', '--', 'scripts/*.sh'], { cwd: root, encoding: 'utf8' }).split('\0').filter(name => name && !name.slice('scripts/'.length).includes('/'));
    const read = (name: string) => ({ name, source: readFileSync(join(root, name), 'utf8') });
    assert.deepEqual(longLines(['README.md', ...scripts].map(read)), []);
  });
});

/** One message per backtick-quoted span, on any line of any file (fenced blocks included), that equals exactly a member of `paths`. */
export function pluginOnlyPaths(files: { name: string; source: string }[], paths: Set<string>): string[] {
  return files.flatMap(({ name, source }) =>
    source.split('\n').flatMap((text, index) =>
      [...text.matchAll(/`([^`\n]+)`/g)]
        .filter(match => paths.has(match[1]!))
        .map(match => `${name}:${index + 1}: \`${match[1]}\` is a plugin-only path; describe it generically or reach it through a path the agent is given`),
    ),
  );
}

describe('pluginOnlyPaths', () => {
  const paths = new Set(['src/index.ts', 'test/helpers.ts', 'scripts/test.sh', 'docs/smoke-testing.md']);
  const message = (name: string, line: number, span: string) => `${name}:${line}: \`${span}\` is a plugin-only path; describe it generically or reach it through a path the agent is given`;

  it('reports each exactly matching span with its 1-based line in input then line order', () => {
    const files = [
      { name: 'a.md', source: 'x\nsee `src/index.ts` and `test/helpers.ts`' },
      { name: 'b.md', source: 'y\nz\n`scripts/test.sh`\n`docs/smoke-testing.md`' },
    ];
    assert.deepEqual(pluginOnlyPaths(files, paths), [
      message('a.md', 2, 'src/index.ts'),
      message('a.md', 2, 'test/helpers.ts'),
      message('b.md', 3, 'scripts/test.sh'),
      message('b.md', 4, 'docs/smoke-testing.md'),
    ]);
  });

  it('reports nothing for directories, near misses and unbackticked text', () => {
    const spans = ['test/', 'src/', 'test/helpers', 'src/index.ts:12', './src/index.ts', 'SRC/index.ts', '<reference dir>/../known-observations.md'];
    const source = `${spans.map(span => `\`${span}\``).join('\n')}\nplain src/index.ts text`;
    assert.deepEqual(pluginOnlyPaths([{ name: 'a.md', source }], paths), []);
  });

  it('reports a span inside a fenced block', () => {
    assert.deepEqual(pluginOnlyPaths([{ name: 'a.md', source: '```\n`src/index.ts`\n```' }], paths), [message('a.md', 2, 'src/index.ts')]);
  });
});

describe('structure of plugin text', () => {
  it('no tracked file under skills/ or agents/ quotes a plugin-only path in backticks', () => {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const list = (...dirs: string[]) => execFileSync('git', ['ls-files', '-z', '--', ...dirs], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
    const files = list('skills', 'agents').map(name => ({ name, source: readFileSync(join(root, name), 'utf8') }));
    assert.deepEqual(pluginOnlyPaths(files, new Set(list('src', 'test', 'scripts', 'docs'))), []);
  });
});
