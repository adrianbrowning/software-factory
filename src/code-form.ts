import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type * as TypeScript from 'typescript';

export type SourceFile = { path: string; content: Uint8Array };

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** The compare hash of a `.ts` file that parses cleanly: the sha256 of its comment-free printer output with the text of each prose string left out, so comments, indentation and prose strings do not change it; undefined when the bytes are not valid UTF-8 or the file has a syntax error. typescript is loaded here, on first use, so a session that compares no `.ts` file never loads it. */
function printedHash({ path, content }: SourceFile) {
  let source;
  try {
    source = UTF8.decode(content);
  } catch {
    return undefined;
  }
  const ts = createRequire(import.meta.url)('typescript') as typeof TypeScript;
  const { diagnostics } = ts.transpileModule(source, { fileName: 'source.ts', reportDiagnostics: true });
  if (diagnostics?.length) return undefined;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const result = ts.transform(file, [blankProse(ts)]);
  const printed = ts.createPrinter({ removeComments: true }).printFile(result.transformed[0]!);
  result.dispose();
  return createHash('sha256').update(printed).digest('hex');
}

/** The text printed for every prose literal. A kept-position literal can hold the same text, but it sits in a different position, so the printed structure still tells the two apart. */
const PROSE = ' ';

/** A transformer that replaces the text of each prose literal (a string, no-substitution template, or template head, middle or tail holding a space) outside the positions whose text is code. */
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
    const visit = (node: TypeScript.Node): TypeScript.Node => {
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
 * in prose strings keeps the hash too; the text stays in a module specifier (import or export declaration, `import()`), a property
 * name, an element access argument, an operand of `===`, `!==`, `==` or `!=`, and a `case` label, and a literal text with no space
 * keeps its text. Every other file
 * (agents/, other src/ files, a `.ts` file with invalid UTF-8 or a syntax error) is hashed from its raw bytes (sha256 of the file content).
 */
export function codeHashes(files: SourceFile[]) {
  const hashes: Record<string, string> = {};
  for (const file of files) {
    const isCode = file.path.startsWith('src/') && file.path.endsWith('.ts');
    hashes[file.path] = (isCode ? printedHash(file) : undefined) ?? createHash('sha256').update(file.content).digest('hex');
  }
  return hashes;
}
