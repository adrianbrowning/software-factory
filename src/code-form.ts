import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { posix } from 'node:path';
import type * as TypeScript from 'typescript';

export type SourceFile = { path: string; content: Uint8Array };

const UTF8 = new TextDecoder('utf-8', { fatal: true });

type Ts = typeof TypeScript;

/** typescript, loaded on first use so a session that parses no `.ts` file never loads it. */
export const loadTs = () => createRequire(import.meta.url)('typescript') as Ts;

/** The name of a declaration that is a binding of its file (an import is a binding too, but `importEntries` names it). */
const bindingName = (ts: Ts, node: TypeScript.Node) => {
  if (!(ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node) || ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node) || ts.isTypeParameterDeclaration(node) || ts.isFunctionExpression(node) || ts.isClassExpression(node))) return undefined;
  return node.name !== undefined && ts.isIdentifier(node.name) && node.name.text !== 'this' ? node.name : undefined;
};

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

  private checked: TypeScript.TypeChecker | undefined;
  private indexes = new Map<string, Map<TypeScript.Node, number>>();
  private importKeys = new Map<TypeScript.Node, string>();

  /** The name-free id of the import binding `declaration` (an import clause, namespace import or import specifier), memoised; undefined for any other declaration. */
  private importId(declaration: TypeScript.Declaration & { name?: TypeScript.Node }): string | undefined {
    const ts = this.ts;
    let found = this.importKeys.get(declaration);
    if (found === undefined) {
      let statement: TypeScript.Node;
      let imported: string;
      if (ts.isImportClause(declaration)) [statement, imported] = [declaration.parent, 'default'];
      else if (ts.isNamespaceImport(declaration)) [statement, imported] = [declaration.parent.parent, '*'];
      else if (ts.isImportSpecifier(declaration)) [statement, imported] = [declaration.parent.parent.parent, (declaration.propertyName ?? declaration.name).text];
      else return undefined;
      const specifier = (statement as TypeScript.ImportDeclaration).moduleSpecifier;
      if (!ts.isStringLiteral(specifier)) return undefined;
      found = JSON.stringify(importKey(this, declaration.getSourceFile().fileName, specifier.text, imported));
      this.importKeys.set(declaration, found);
    }
    return found;
  }

  /** The checker of an in-memory program over the src/ `.ts` files of the tree (no lib files, relative specifiers resolved by `resolveSpecifier`). */
  private checker() {
    if (this.checked === undefined) {
      const ts = this.ts;
      const host: TypeScript.CompilerHost = {
        getSourceFile: name => (this.has(name) ? this.parse(name) : undefined),
        getDefaultLibFileName: () => 'lib.d.ts',
        writeFile: () => {},
        getCurrentDirectory: () => '',
        getCanonicalFileName: name => name,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => '\n',
        fileExists: name => this.has(name),
        readFile: () => undefined,
        resolveModuleNames: (names, containing) => names.map(name => {
          const resolved = resolveSpecifier(this, containing, name);
          return resolved === undefined ? undefined : { resolvedFileName: resolved, extension: ts.Extension.Ts };
        }),
      };
      const rootNames = [...this.files.keys()].filter(path => this.has(path) && this.parse(path) !== undefined);
      const options = { noLib: true, noEmit: true, allowImportingTsExtensions: true, target: ts.ScriptTarget.Latest, module: ts.ModuleKind.ESNext, types: [] };
      this.checked = ts.createProgram({ rootNames, options, host }).getTypeChecker();
    }
    return this.checked;
  }

  /** The position of each binding declaration name of the file at `path`, in source order. */
  private bindingIndex(path: string) {
    let found = this.indexes.get(path);
    if (found === undefined) {
      const index = new Map<TypeScript.Node, number>();
      found = index;
      const walk = (node: TypeScript.Node) => {
        const name = bindingName(this.ts, node);
        if (name !== undefined) index.set(name, index.size);
        this.ts.forEachChild(node, walk);
      };
      const file = this.parse(path);
      if (file !== undefined) walk(file);
      this.indexes.set(path, found);
    }
    return found;
  }

  /** An id of the declaration `symbol` stands for that does not hold its name: the import entry of an import binding, or the file path and position among the file's bindings; undefined for anything else (a property, a global, a name declared outside src/). */
  private symbolId(symbol: TypeScript.Symbol | undefined): string | undefined {
    const declaration = symbol?.declarations?.[0] as (TypeScript.Declaration & { name?: TypeScript.Node }) | undefined;
    const name = declaration?.name;
    if (declaration === undefined || name === undefined) return undefined;
    const imported = this.importId(declaration);
    if (imported !== undefined) return imported;
    const path = declaration.getSourceFile().fileName;
    const index = this.bindingIndex(path).get(name);
    return index === undefined ? undefined : `${path}#${index}`;
  }

  /** The name-free id for an identifier that resolves to a binding declared in the tree; undefined when it keeps its text (a property name, a constructor parameter property name, the name in a shorthand property or in an object destructuring element that has no property name (`const { x } = o`), a name after `.`, or a name declared outside src/). */
  nameFree(node: TypeScript.Identifier) {
    const ts = this.ts;
    const parent = node.parent;
    if ((ts.isPropertyAccessExpression(parent) && parent.name === node) || (ts.isQualifiedName(parent) && parent.right === node)) return undefined;
    if (ts.isBindingElement(parent) && parent.name === node && !parent.propertyName && ts.isObjectBindingPattern(parent.parent)) return undefined;
    if (ts.isParameter(parent) && parent.name === node && ts.isParameterPropertyDeclaration(parent, parent.parent)) return undefined;
    return this.symbolId(this.checker().getSymbolAtLocation(node));
  }

  /** The id of the binding that an `export { a }` or `export { a as b }` specifier (without a module specifier) exports, by its local side. */
  exportedId(specifier: TypeScript.ExportSpecifier) {
    return this.symbolId(this.checker().getExportSpecifierLocalTargetSymbol(specifier));
  }

  /** The name-free id of the declaration that the module at `path` exports as `name`; `name` itself when the checker finds no binding for it. */
  declarationId(path: string, name: string): string {
    const checker = this.checker();
    const file = this.parse(path);
    const module = file && checker.getSymbolAtLocation(file);
    let exported = module && checker.getExportsOfModule(module).find(symbol => symbol.name === name);
    if (exported !== undefined && exported.flags & this.ts.SymbolFlags.Alias) exported = checker.getAliasedSymbol(exported);
    return this.symbolId(exported) ?? name;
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

type Declared = { path: string | undefined; specifier?: string; name: string; viaStar: boolean };

/** Where `name`, imported from the module at `path`, is declared: through `export { ... } from` and `export * from` chains (with `as` renames; a local or named export shadows a star export) to the src/ module that declares it (`path`), or to the `specifier` and name of the package or `node:` module the chain ends in (`path` undefined); when several `export *` branches resolve the name to different declarations, `path` is undefined and `specifier` starts with `*ambiguous*` and holds every branch, so it is not an external package; `viaStar` is set when a star was crossed; undefined when the module does not declare the name or the chain is a cycle. */
function declaration(tree: Tree, path: string, name: string, seen = new Set<string>()): Declared | undefined {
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
  const results: Declared[] = [];
  for (const star of stars) {
    const target = resolveSpecifier(tree, path, star);
    if (target === undefined) external ??= star;
    // Each branch walks with its own copy of `seen`, so two branches reaching the same declaration both resolve it.
    const found = target === undefined ? undefined : declaration(tree, target, name, new Set(seen));
    if (found !== undefined) results.push({ ...found, viaStar: true });
  }
  const keys = new Set(results.map(found => JSON.stringify([found.path ?? found.specifier, declaredName(tree, found)])));
  // A name that several `export *` branches resolve to different declarations is ambiguous: it holds every branch, so a change to one changes the hash.
  if (keys.size > 1) return { path: undefined, specifier: `*ambiguous*${[...keys].sort().join('')}`, name, viaStar: true };
  if (results[0] !== undefined) return results[0];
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

/** The declared-name slot of every row of the export tables and import entries: the id of the declaration (no name) for a declaration in a src/ module, the declared name for one outside src/. */
function declaredName(tree: Tree, declared: { path: string | undefined; name: string }): string {
  return declared.path === undefined ? declared.name : tree.declarationId(declared.path, declared.name);
}

/** The export table of the src/ module at `path`: each name it exports (declared, re-exported by name, or reached through `export * from`), with its declaring src/ path and the declaration's name-free id (see `declaredName`), or with the specifier and name it ends at outside src/, or, when several `export *` branches resolve the name to different declarations, the `*ambiguous*` specifier holding every branch; sorted, as JSON. */
function exportTable(tree: Tree, path: string) {
  const { reexports } = tree.exports(path);
  const rows: string[] = [];
  for (const name of exportNames(tree, path)) {
    const declared = declaration(tree, path, name);
    const reexport = reexports.get(name);
    rows.push(JSON.stringify(declared?.path !== undefined ? [name, declared.path, declaredName(tree, declared)] : declared?.specifier !== undefined ? [name, 'ext', declared.specifier, declared.name] : [name, 'ext', reexport?.specifier, reexport?.name]));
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

/** The entry key of the name `imported` of the module `specifier` that the module at `path` imports: `['src', declaring path, declaration id]` for a src/ declaration, `['ext', specifier, ...]` when it does not resolve to one or was reached through `export * from` (which holds the declaration id in place of the imported name). The local name is not part of it. */
function importKey(tree: Tree, path: string, specifier: string, imported: string): (string | undefined)[] {
  const target = resolveSpecifier(tree, path, specifier);
  const declared = target === undefined || imported === '*' ? undefined : declaration(tree, target, imported);
  const slot = declared === undefined ? [] : [declared.path ?? declared.specifier, declaredName(tree, declared)];
  return declared === undefined ? ['ext', specifier, imported] : declared.viaStar && declared.path !== undefined ? ['ext', specifier, ...slot] : declared.path === undefined ? ['ext', specifier, imported, ...slot] : ['src', ...slot];
}

/** The sorted entries of the imports of the module at `path`, each as JSON: the declaring src/ path and the declaration's name-free id (the local name is not part of the entry), plus the type-only flag, or the module specifier and imported name when the import does not resolve to a src/ declaration; a name reached through `export * from` keeps its module specifier and holds the declaration id in place of the imported name (an unresolved name keeps its imported name); a side-effect import, and an import with empty braces, is its resolved path (or specifier). A namespace import and an `import('...')` of a src/ module also hold that module's export table (star exports included), so pointing one of its re-exports at another declaration changes the importer's entries. */
function importEntries(ts: Ts, tree: Tree, path: string, file: TypeScript.SourceFile) {
  const entries: string[] = [];
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const target = resolveSpecifier(tree, path, specifier);
    const clause = statement.importClause;
    const add = (imported: string, typeOnly: boolean) => {
      entries.push(JSON.stringify([...importKey(tree, path, specifier, imported), typeOnly]));
    };
    if (target !== undefined && clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) entries.push(JSON.stringify(['ns', target, exportTable(tree, target)]));
    if (clause === undefined) entries.push(JSON.stringify([target ?? specifier]));
    else {
      const bindings = clause.namedBindings;
      // An import with empty braces, also `import type {}`, is hashed as a bare side-effect import, so adding, removing or retargeting it changes the hash (a convention: `import type {}` is erased at run time).
      if (!clause.name && bindings && ts.isNamedImports(bindings) && bindings.elements.length === 0) entries.push(JSON.stringify([target ?? specifier]));
      if (clause.name) add('default', clause.isTypeOnly);
      if (bindings && ts.isNamespaceImport(bindings)) add('*', clause.isTypeOnly);
      else if (bindings) for (const element of bindings.elements) add((element.propertyName ?? element.name).text, clause.isTypeOnly || element.isTypeOnly);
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
  const entries = importEntries(ts, tree, path, file).join('\n');
  const result = ts.transform(file, [blankProse(ts, tree)]);
  const printed = ts.createPrinter({ removeComments: true }).printFile(result.transformed[0]!);
  result.dispose();
  return createHash('sha256').update(printed).update('\0').update(entries).digest('hex');
}

/** The text printed for every prose literal. A kept-position literal can hold the same text, but it sits in a different position, so the printed structure still tells the two apart. */
const PROSE = ' ';

/** A transformer that replaces the text of each prose literal (a string, no-substitution template, or template head, middle or tail holding a space) outside the positions whose text is code. It also removes each import declaration and each `export { ... } from` declaration (`importEntries` holds their information instead), and replaces each identifier that resolves to a binding declared in the tree by its name-free id (`Tree.nameFree`). */
function blankProse(ts: typeof TypeScript, tree: Tree): TypeScript.TransformerFactory<TypeScript.SourceFile> {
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
    if ((ts.isBindingElement(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && parent.propertyName === node) return true;
    return 'name' in parent && parent.name === node;
  };
  return (context) => {
    const { factory } = context;
    const visit = (node: TypeScript.Node): TypeScript.Node | undefined => {
      if (ts.isImportDeclaration(node) || (ts.isExportDeclaration(node) && node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause))) return undefined;
      if (ts.isExportSpecifier(node) && !node.parent.parent.moduleSpecifier) {
        const id = tree.exportedId(node);
        if (id === undefined) return node;
        const local = factory.createIdentifier(id);
        return node.propertyName ? factory.updateExportSpecifier(node, node.isTypeOnly, local, node.name) : factory.updateExportSpecifier(node, node.isTypeOnly, undefined, local);
      }
      if (ts.isIdentifier(node)) {
        const id = tree.nameFree(node);
        return id === undefined ? node : factory.createIdentifier(id);
      }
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
 * instead the sorted list of its imports, each as the src/ path of the module that declares the imported name and
 * the declaration's name-free id, found by following `export { ... } from` re-exports (with `as` renames) through the src/ files of the same
 * `files` tree. An import that does not resolve that way to a src/ declaration (a package, a `node:` module) keeps its module specifier
 * and imported name; an import reached through `export * from` keeps its module specifier and holds the id of the src/ declaration it
 * resolves to in place of the imported name (an unresolved name keeps its imported name); a side-effect import is listed by its resolved path. So an
 * import move (importing a name from its declaring module instead of through a re-export, merging or reordering imports,
 * removing a re-export) keeps the hash, while moving a declaration to another module, or binding a local name to another
 * declaration, changes it. A pure rename keeps the hash too: each identifier that the TypeScript checker (over an in-memory program of the
 * tree's src/ `.ts` files) resolves to a binding declared in src/ (a function, class, variable, parameter, type alias, interface, enum, or
 * the local name of an import) is printed as an id of that declaration (its path and its position among the file's bindings), not its name,
 * so renaming a binding at its declaration and every reference changes nothing. A property name, the name in a shorthand property or in an
 * object destructuring element that has no property name (`const { x } = o`), a name after `.`, and a name declared outside src/ keep their text, so renaming a property still
 * changes the hash, and so does moving or renaming a file, or a rename that makes a reference resolve to another declaration. A string-literal key of a destructuring pattern and string-literal property name of an import or export specifier keep their text. An import with empty braces counts as a side-effect import. Several `export *` branches that resolve a name to different declarations make it ambiguous, and the entry holds every branch. A re-export that no src/ file imports is not tracked: retargeting it does not change any hash, so it does not warn. Every other file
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
