/**
 * @fileoverview Lightweight public-API extractor for .pact modules
 * @description Extracts the declarations of a module or interface (the
 *              module itself, implements, defun, defcap, defpact, defconst,
 *              defschema, deftable) from a .pact source string using
 *              balanced-paren scanning. Not a full parser.
 */

import { maskNonCode } from './mask.js';
import { createLineIndex, matchBrackets, topLevelTokens } from './positions.js';

export type SymbolKind =
  | 'module'
  | 'interface'
  | 'implements'
  | 'defun'
  | 'defcap'
  | 'defpact'
  | 'defconst'
  | 'defschema'
  | 'deftable';

export interface PactSymbol {
  kind: SymbolKind;
  name: string;
  /**
   * The declaration only — what a caller depends on: name, parameter and
   * return types, schema fields, a table's schema, a module's governance.
   * Never the body or the documentation.
   */
  signature: string;
  /** The whole form, whitespace-normalised: differs when anything changed. */
  form: string;
  /** 1-based line number where the form begins. */
  line: number;
}

export interface InterfaceExtraction {
  moduleName: string | null;
  symbols: PactSymbol[];
  parseWarnings: string[];
}

const KINDS_INSIDE_MODULE = new Set<SymbolKind>([
  'implements',
  'defun',
  'defcap',
  'defpact',
  'defconst',
  'defschema',
  'deftable'
]);

/**
 * Extract the public API surface of a .pact module.
 *
 * Approach:
 *  - Strip line comments (`;...` to end-of-line) and string literals so
 *    parentheses inside them don't confuse the depth counter.
 *  - Walk character-by-character tracking paren depth.
 *  - When we see `(` at depth 0 → top-level form; at depth 1 inside a module
 *    → in-module declaration.
 *  - Read the head keyword. If it's one we care about, read the name (next
 *    token) and capture the signature span (from `(` to the end of that same
 *    logical line, truncated).
 */
export function extractInterface(source: string): InterfaceExtraction {
  const warnings: string[] = [];
  const symbols: PactSymbol[] = [];
  let moduleName: string | null = null;

  // Build a parallel "scrubbed" string: comments and string
  // literals replaced with spaces so paren depth tracking isn't fooled.
  // The same mask the trap scanner uses (one reading of where strings and
  // comments end), with the remaining quote characters blanked as well.
  const scrubbed = maskNonCode(source).replace(/"/g, ' ');
  const brackets = matchBrackets(scrubbed);

  const lineAt = createLineIndex(source);
  let depth = 0;
  let moduleDepth: number | null = null; // depth where we entered module body
  const len = scrubbed.length;

  for (let i = 0; i < len; i++) {
    const ch = scrubbed[i];
    if (ch === '(') {
      // Peek the next non-whitespace token.
      const headStart = i + 1;
      let j = headStart;
      while (j < len && /\s/.test(scrubbed[j]!)) j++;
      const tokenStart = j;
      while (j < len && !/[\s()]/.test(scrubbed[j]!)) j++;
      const head = scrubbed.slice(tokenStart, j);

      const lineNumber = lineAt(i);

      // Read the next token = name (if any).
      let k = j;
      while (k < len && /\s/.test(scrubbed[k]!)) k++;
      const nameStart = k;
      while (k < len && !/[\s()]/.test(scrubbed[k]!)) k++;
      const rawName = source.slice(nameStart, k);
      // Strip Pact return-type annotation `name:type` so that
      // `(defun foo:string ...)` indexes as `foo`, not `foo:string`.
      const colonIdx = rawName.indexOf(':');
      const name = colonIdx >= 0 ? rawName.slice(0, colonIdx) : rawName;

      if (depth === 0 && (head === 'module' || head === 'interface')) {
        moduleName = name || null;
        moduleDepth = depth + 1;
        symbols.push({
          kind: head,
          name: name || '<anonymous>',
          ...declarationOf(head, rawName, source, scrubbed, brackets, i, k),
          line: lineNumber
        });
      } else if (
        moduleDepth !== null &&
        depth === moduleDepth &&
        KINDS_INSIDE_MODULE.has(head as SymbolKind)
      ) {
        const kind = head as SymbolKind;
        if (!name) {
          warnings.push(
            `line ${lineNumber}: ${kind} form missing name token; skipped`
          );
        } else {
          symbols.push({
            kind,
            name,
            ...declarationOf(kind, rawName, source, scrubbed, brackets, i, k),
            line: lineNumber
          });
        }
      }

      depth++;
    } else if (ch === ')') {
      depth--;
      if (moduleDepth !== null && depth < moduleDepth) {
        // left the module body
        moduleDepth = null;
      }
    }
  }

  if (depth !== 0) {
    warnings.push(
      `unbalanced parentheses (final depth ${depth}); extraction may be incomplete`
    );
  }

  return { moduleName, symbols, parseWarnings: warnings };
}

const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * Split a form into its declaration (`signature`) and its whole text
 * (`form`).
 *
 * A signature that included the body made every implementation or
 * documentation edit look like an interface change. What is compared is
 * what a caller can observe:
 *
 *   defun / defcap / defpact   name, return type, parameter list
 *   defconst                   name and type (not the value)
 *   defschema                  name and fields
 *   deftable                   name and schema
 *   module / interface         name (and, for a module, its governance)
 *   implements                 the interface named
 *
 * Structure is read from the scrubbed text, where comments and strings are
 * blank, so a docstring can never be mistaken for a parameter list.
 */
function declarationOf(
  kind: SymbolKind,
  rawName: string,
  source: string,
  scrubbed: string,
  brackets: Int32Array,
  openIdx: number,
  afterName: number
): { signature: string; form: string } {
  const closeIdx = brackets[openIdx] ?? -1;
  const end = closeIdx === -1 ? scrubbed.length : closeIdx + 1;
  const form = squash(source.slice(openIdx, end));
  let rest = '';

  if (kind === 'defun' || kind === 'defcap' || kind === 'defpact') {
    let p = afterName;
    while (p < end && /\s/.test(scrubbed[p]!)) p++;
    if (scrubbed[p] === '(') {
      const paramsClose = brackets[p] ?? -1;
      const paramsEnd = paramsClose === -1 ? end : paramsClose + 1;
      rest = ' (' + squash(scrubbed.slice(p + 1, paramsEnd - 1)) + ')';
    }
  } else if (kind === 'defschema' || kind === 'deftable') {
    // Every token after the name except annotations (strings are already
    // blank). `@model` takes one argument, a bracketed list.
    const tokens = topLevelTokens(scrubbed, brackets, afterName, end - 1, 4096);
    const kept: string[] = [];
    for (let t = 0; t < tokens.length; t++) {
      const text = scrubbed.slice(tokens[t]![0], tokens[t]![1]);
      if (text === '@model') {
        t++;
        continue;
      }
      if (text.startsWith('@')) continue;
      kept.push(squash(text));
    }
    rest = kept.length > 0 ? ' ' + kept.join(' ').replace(/: /g, ':') : '';
  } else if (kind === 'module') {
    // Governance is a capability name or a keyset name in a string, so it
    // is read from the source: in the scrubbed text a string is blank.
    const gov = /^\s*("(?:[^"\\\n]|\\.){0,200}"|[^\s()"]{1,200})/.exec(
      source.slice(afterName, Math.min(end, afterName + 400))
    );
    rest = gov ? ' ' + gov[1] : '';
  }
  return { signature: `(${kind} ${rawName}${rest})`, form };
}
