import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/*
 * What a program loads before its first line runs: the static import graph of a TypeScript entry,
 * read from the sources (nothing is built or run). A start that must stay small is held to it
 * (the CLIs: a small command loads only the light entries, `@agents-io/<pkg>/lite`).
 *
 * Counted as loaded: `import … from`, `export … from` and a bare `import '…'`, except a whole
 * `import type` / `export type` (with `verbatimModuleSyntax`, `import { type A }` is still loaded).
 * `await import(…)` is not static, and not followed.
 */

const STATIC = /^(?:import|export)\s+(?!type\s)(?:[^;'"]*?\sfrom\s+)?['"]([^'"]+)['"];?/gm;

/** The specifiers a source file loads statically. */
export function staticSpecifiers(source: string): string[] {
  return [...source.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(STATIC)].map((m) => m[1]!);
}

export interface StaticGraph {
  /** Every source file reached, absolute. */
  files: string[];
  /** Every specifier reached that is neither relative nor resolved to a file by `resolveBare`, with a file that loads it. */
  external: Map<string, string>;
}

/**
 * Walk the static imports from `entry`. A relative `./x.js` is `./x.ts` beside its importer; a bare
 * specifier is followed when `resolveBare` gives its source file, else recorded in `external`.
 */
export function staticImportGraph(entry: string, resolveBare: (specifier: string) => string | undefined): StaticGraph {
  const files = new Set<string>();
  const external = new Map<string, string>();
  const todo = [resolve(entry)];
  while (todo.length) {
    const file = todo.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const spec of staticSpecifiers(readFileSync(file, 'utf8'))) {
      let next: string | undefined;
      if (spec.startsWith('.')) {
        const ts = join(dirname(file), spec.replace(/\.js$/, '.ts'));
        next = existsSync(ts) ? ts : join(dirname(file), spec);
      } else next = resolveBare(spec);
      if (next !== undefined) todo.push(resolve(next));
      else if (!external.has(spec)) external.set(spec, file);
    }
  }
  return { files: [...files], external };
}
