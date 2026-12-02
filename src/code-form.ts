import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import type * as TypeScript from 'typescript';

export type SourceFile = { path: string; content: Uint8Array };

const UTF8 = new TextDecoder('utf-8', { fatal: true });

type Ts = typeof TypeScript;

const loadTs = () => createRequire(import.meta.url)('typescript') as Ts;

/** The parsed form of each file of one tree, by path, parsed on first use; undefined for a path outside the tree or bytes that are not valid UTF-8. */
class Tree {
  private parsed = new Map<string, TypeScript.SourceFile | undefined>();
  private exported = new Map<string, Exports>();

  private files: Map<string, SourceFile>;
  private ts: Ts;

  constructor(files: Map<string, SourceFile>, ts: Ts) {
    this.files = files;
    this.ts = ts;
  }

  has(path: string) {
    return isCodePath(path) && this.files.has(path);
  }

  parse(path: string) {
    if (!this.parsed.has(path)) {
      const content = this.files.get(path)?.content;
      let file;
      try {
        if (content !== undefined) file = this.ts.createSourceFile(path, UTF8.decode(content), this.ts.ScriptTarget.Latest, true, this.ts.ScriptKind.TS);
      } catch {
        file = undefined;
      }
      this.parsed.set(path, file);
    }
    return this.parsed.get(path);
  }

  /** How the module at `path` exports names, read from its top-level statements. */
  exports(path: string) {
    let found = this.exported.get(path);
    if (found === undefined) {
      found = exportsOf(this.ts, this.parse(path));
      this.exported.set(path, found);
    }
    return found;
  }
}

const isCodePath = (path: string) => path.startsWith('src/') && path.endsWith('.ts');

type Exports = { reexports: Map<string, { specifier: string; name: string }>; locals: Set<string>; stars: string[] };

function exportsOf(ts: Ts, file: TypeScript.SourceFile | undefined): Exports {
  const result: Exports = { reexports: new Map(), locals: new Set(), stars: [] };
  const bindings = (name: TypeScript.BindingName) => {
    if (ts.isIdentifier(name)) result.locals.add(name.text);
    else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bindings(element.name);
  };
  for (const statement of file?.statements ?? []) {
    if (ts.isExportDeclaration(statement)) {
      const { exportClause, moduleSpecifier } = statement;
      if (exportClause === undefined) result.stars.push((moduleSpecifier as TypeScript.StringLiteral).text);
      else if (ts.isNamespaceExport(exportClause)) result.locals.add(exportClause.name.text);
      else {
        for (const element of exportClause.elements) {
          if (moduleSpecifier === undefined) result.locals.add(element.name.text);
          else result.reexports.set(element.name.text, { specifier: (moduleSpecifier as TypeScript.StringLiteral).text, name: (element.propertyName ?? element.name).text });
        }
      }
    } else if (ts.isExportAssignment(statement)) {
      result.locals.add('default');
    } else if (ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) {
      if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) bindings(declaration.name);
      else if ('name' in statement && statement.name && ts.isIdentifier(statement.name as TypeScript.Node)) {
        const isDefault = ts.getModifiers(statement)?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);
        result.locals.add(isDefault ? 'default' : (statement.name as TypeScript.Identifier).text);
      } else result.locals.add('default');
    }
  }
  return result;
}

/** The path a relative `specifier` of the module at `from` names inside the tree, or undefined when it is a package, a `node:` module or names no src/ `.ts` file of the tree. */
function resolveSpecifier(tree: Tree, from: string, specifier: string) {
  if (!specifier.startsWith('.')) return undefined;
  const path = posix.join(posix.dirname(from), specifier);
  return tree.has(path) ? path : undefined;
}

/** Where `name`, imported from the module at `path`, is declared: through `export { ... } from` and `export * from` chains (with `as` renames; a local or named export shadows a star export) to the src/ module that declares it (`path`), or to the `specifier` and name of the package or `node:` module the chain ends in (`path` undefined); `viaStar` is set when a star was crossed; undefined when the module does not declare the name or the chain is a cycle. */
function declaration(tree: Tree, path: string, name: string, seen = new Set<string>()): { path: string | undefined; specifier?: string; name: string; viaStar: boolean } | undefined {
  const key = `${path}\0${name}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  const { reexports, locals, stars } = tree.exports(path);
  const reexport = reexports.get(name);
  if (reexport !== undefined) {
    const target = resolveSpecifier(tree, path, reexport.specifier);
    return target === undefined ? { path: undefined, specifier: reexport.specifier, name: reexport.name, viaStar: false } : declaration(tree, target, reexport.name, seen);
  }
  if (locals.has(name)) return { path, name, viaStar: false };
  if (name === 'default') return undefined;
  let external: string | undefined;
  for (const star of stars) {
    const target = resolveSpecifier(tree, path, star);
    if (target === undefined) external ??= star;
    const found = target === undefined ? undefined : declaration(tree, target, name, seen);
    if (found !== undefined) return { ...found, viaStar: true };
  }
  return external === undefined ? undefined : { path: undefined, specifier: external, name, viaStar: true };
}

/** The specifier of each package or `node:` module the src/ module at `path` star-exports, directly or through `export * from` of src/ modules. */
function externalStars(tree: Tree, path: string, seen = new Set<string>(), found = new Set<string>()) {
  if (seen.has(path)) return found;
  seen.add(path);
  for (const star of tree.exports(path).stars) {
    const target = resolveSpecifier(tree, path, star);
    if (target === undefined) found.add(star);
    else externalStars(tree, target, seen, found);
  }
  return found;
}

/** Each name the src/ module at `path` exports: declared, re-exported by name, or reached through `export * from` (a module's own `default` export is included; `default` is never taken from an `export * from` target, and a name an explicit export shadows is listed once). */
function exportNames(tree: Tree, path: string, seen = new Set<string>(), names = new Set<string>()) {
  if (seen.has(path)) return names;
  seen.add(path);
  const { reexports, locals, stars } = tree.exports(path);
  for (const name of [...locals, ...reexports.keys()]) names.add(name);
  for (const star of stars) {
    const target = resolveSpecifier(tree, path, star);
    if (target === undefined) continue;
    for (const name of exportNames(tree, target, seen)) if (name !== 'default') names.add(name);
  }
  return names;
}

/** The export table of the src/ module at `path`: each name it exports (declared, re-exported by name, or reached through `export * from`), with its declaring src/ path and declared name, or with the specifier and name it ends at outside src/; sorted, as JSON. */
function exportTable(tree: Tree, path: string) {
  const { reexports } = tree.exports(path);
  const rows: string[] = [];
  for (const name of exportNames(tree, path)) {
    const declared = declaration(tree, path, name);
    const reexport = reexports.get(name);
    rows.push(JSON.stringify(declared?.path !== undefined ? [name, declared.path, declared.name] : declared?.specifier !== undefined ? [name, 'ext', declared.specifier, declared.name] : [name, 'ext', reexport?.specifier, reexport?.name]));
  }
  for (const specifier of externalStars(tree, path)) rows.push(JSON.stringify(['*', 'ext', specifier]));
  return rows.sort();
}

/** The literal specifier of each `import('...')` call in `node`. */
function dynamicImports(ts: Ts, node: TypeScript.Node, found: string[] = []) {
  if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0]!)) found.push(node.arguments[0].text);
  ts.forEachChild(node, child => void dynamicImports(ts, child, found));
  return found;
}

/** The sorted entries of the imports of the module at `path`, each as JSON: the local name with the declaring src/ path and declared name, or with the module specifier and imported name when the import does not resolve to a src/ declaration; a name reached through `export * from` keeps its specifier and imported name and also holds the declaration it resolves to; a side-effect import is its resolved path (or specifier). A namespace import and an `import('...')` of a src/ module also hold that module's export table (star exports included), so pointing one of its re-exports at another declaration changes the importer's entries. */
function importEntries(ts: Ts, tree: Tree, path: string, file: TypeScript.SourceFile) {
  const entries: string[] = [];
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const target = resolveSpecifier(tree, path, specifier);
    const clause = statement.importClause;
    const add = (local: string, imported: string, typeOnly: boolean) => {
      const declared = target === undefined || imported === '*' ? undefined : declaration(tree, target, imported);
      if (declared?.viaStar || (declared !== undefined && declared.path === undefined)) entries.push(JSON.stringify([local, 'ext', specifier, imported, typeOnly, declared.path ?? declared.specifier, declared.name]));
      else entries.push(JSON.stringify(declared === undefined ? [local, 'ext', specifier, imported, typeOnly] : [local, 'src', declared.path, declared.name, typeOnly]));
    };
    if (target !== undefined && clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) entries.push(JSON.stringify(['ns', target, exportTable(tree, target)]));
    if (clause === undefined) entries.push(JSON.stringify([target ?? specifier]));
    else {
      if (clause.name) add(clause.name.text, 'default', clause.isTypeOnly);
      const bindings = clause.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) add(bindings.name.text, '*', clause.isTypeOnly);
      else if (bindings) for (const element of bindings.elements) add(element.name.text, (element.propertyName ?? element.name).text, clause.isTypeOnly || element.isTypeOnly);
    }
  }
  for (const specifier of dynamicImports(ts, file)) {
    const target = resolveSpecifier(tree, path, specifier);
    if (target !== undefined) entries.push(JSON.stringify(['dyn', target, exportTable(tree, target)]));
  }
  return entries.sort();
}

/** The compare hash of a `.ts` file that parses cleanly: the sha256 of its comment-free printer output with the text of each prose string, and each import and `export { ... } from` declaration, left out, followed by its resolved import entries; undefined when the bytes are not valid UTF-8 or the file has a syntax error. typescript is loaded here, on first use, so a session that compares no `.ts` file never loads it. */
function printedHash(tree: Tree, path: string, content: Uint8Array) {
  let source;
  try {
    source = UTF8.decode(content);
  } catch {
    return undefined;
  }
  const ts = loadTs();
  const { diagnostics } = ts.transpileModule(source, { fileName: 'source.ts', reportDiagnostics: true });
  if (diagnostics?.length) return undefined;
  const file = tree.parse(path)!;
  const result = ts.transform(file, [blankProse(ts)]);
  const printed = ts.createPrinter({ removeComments: true }).printFile(result.transformed[0]!);
  result.dispose();
  return createHash('sha256').update(printed).update('\0').update(importEntries(ts, tree, path, file).join('\n')).digest('hex');
}

/** The text printed for every prose literal. A kept-position literal can hold the same text, but it sits in a different position, so the printed structure still tells the two apart. */
const PROSE = ' ';

/** A transformer that replaces the text of each prose literal (a string, no-substitution template, or template head, middle or tail holding a space) outside the positions whose text is code. It also removes each import declaration and each `export { ... } from` declaration (`importEntries` holds their information instead). */
function blankProse(ts: typeof TypeScript): TypeScript.TransformerFactory<TypeScript.SourceFile> {
  const comparisons = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
  /** True when the literal's text is code: a module specifier, property name, element access argument, comparison operand or case label. */
  const keepsText = (node: TypeScript.Node): boolean => {
    // A template part is judged by the template it belongs to: a head's parent is the template, a middle's or tail's is its span.
    const owner = ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.parent.parent : ts.isTemplateHead(node) ? node.parent : node;
    node = owner;
    // Wrappers that leave the operand value unchanged do not move the position: judge by the first ancestor that is not one.
    while (ts.isParenthesizedExpression(node.parent) || ts.isAsExpression(node.parent) || ts.isSatisfiesExpression(node.parent) || ts.isTypeAssertionExpression(node.parent) || ts.isNonNullExpression(node.parent)) node = node.parent;
    const parent = node.parent;
    if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === node;
    if (ts.isCallExpression(parent)) return parent.expression.kind === ts.SyntaxKind.ImportKeyword;
    if (ts.isElementAccessExpression(parent)) return parent.argumentExpression === node;
    if (ts.isBinaryExpression(parent)) return comparisons.has(parent.operatorToken.kind);
    if (ts.isCaseClause(parent)) return parent.expression === node;
    if (ts.isExternalModuleReference(parent) || ts.isComputedPropertyName(parent)) return true;
    return 'name' in parent && parent.name === node;
  };
  return (context) => {
    const { factory } = context;
    const visit = (node: TypeScript.Node): TypeScript.Node | undefined => {
      if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause))) return undefined;
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
        if (!node.text.includes(' ') || keepsText(node)) return node;
        if (ts.isStringLiteral(node)) return factory.createStringLiteral(PROSE);
        if (ts.isNoSubstitutionTemplateLiteral(node)) return factory.createNoSubstitutionTemplateLiteral(PROSE);
        if (ts.isTemplateHead(node)) return factory.createTemplateHead(PROSE);
        return ts.isTemplateMiddle(node) ? factory.createTemplateMiddle(PROSE) : factory.createTemplateTail(PROSE);
      }
      return ts.visitEachChild(node, visit, context);
    };
    return (root) => ts.visitNode(root, visit) as TypeScript.SourceFile;
  };
}

/**
 * The compare hash per path for the files of one tree. A `.ts` file under src/ that is valid UTF-8 and parses with no syntax error is hashed
 * from its printed form without comments, so a change only to comments or indentation keeps the hash. The text of a string literal,
 * no-substitution template literal, or template head, middle or tail that holds a space is left out of that form, so a change only
 * in prose strings keeps the hash too; the text stays in the module specifier of an `export * from` or `export * as` declaration and of an `import()` call (import declarations and `export { ... } from` declarations are left out of the printed form, and their specifiers are kept through the import entries below), a property
 * name, an element access argument, an operand of `===`, `!==`, `==` or `!=`, and a `case` label, and a literal text with no space
 * keeps its text. A module's import declarations and `export { ... } from` declarations are left out of that form; the hash holds
 * instead the sorted list of its imports, each as the local name, the src/ path of the module that declares the imported name and
 * the declared name, found by following `export { ... } from` re-exports (with `as` renames) through the src/ files of the same
 * `files` tree. An import that does not resolve that way to a src/ declaration (a package, a `node:` module, a name reached only
 * through `export * from`) keeps its module specifier and imported name, and a side-effect import is listed by its resolved path. So an
 * import move (importing a name from its declaring module instead of through a re-export, merging or reordering imports,
 * removing a re-export) keeps the hash, while moving a declaration to another module, or binding a local name to another
 * declaration, changes it. Every other file
 * (agents/, other src/ files, a `.ts` file with invalid UTF-8 or a syntax error) is hashed from its raw bytes (sha256 of the file content).
 */
export function codeHashes(files: SourceFile[]) {
  const hashes: Record<string, string> = {};
  let tree: Tree | undefined;
  for (const file of files) {
    if (isCodePath(file.path)) tree ??= new Tree(new Map(files.map(f => [f.path, f])), loadTs());
    hashes[file.path] = (tree && isCodePath(file.path) ? printedHash(tree, file.path, file.content) : undefined) ?? createHash('sha256').update(file.content).digest('hex');
  }
  return hashes;
}
