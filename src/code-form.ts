import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import type * as TypeScript from 'typescript';

export type SourceFile = { path: string; content: Uint8Array };

const UTF8 = new TextDecoder('utf-8', { fatal: true });

/** The compare hash of a `.ts` file that parses cleanly: the sha256 of its comment-free printer output, so comments and indentation do not change it; undefined when the bytes are not valid UTF-8 or the file has a syntax error. typescript is loaded here, on first use, so a session that compares no `.ts` file never loads it. */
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
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  return createHash('sha256').update(ts.createPrinter({ removeComments: true }).printFile(file)).digest('hex');
}

/**
 * The compare hash per path for the files of one tree. A `.ts` file under src/ that is valid UTF-8 and parses with no syntax error is hashed
 * from its printed form without comments, so a change only to comments or indentation keeps the hash; every other file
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
