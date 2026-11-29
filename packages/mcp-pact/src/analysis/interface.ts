/**
 * @fileoverview Lightweight public-API extractor for .pact modules
 * @description Extracts the declarations of a module or interface (the
 *              module itself, implements, defun, defcap, defpact, defconst,
 *              defschema, deftable) from a .pact source string using
 *              balanced-paren scanning. Not a full parser.
 */

import { createLineIndex } from './positions.js';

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
  const scrubbed = scrub(source);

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
          ...declarationOf(head, rawName, source, scrubbed, i, k),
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
            ...declarationOf(kind, rawName, source, scrubbed, i, k),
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

/** Index just past the `)` that closes the form opened at `openIdx`. */
function formEnd(scrubbed: string, openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < scrubbed.length; i++) {
    const c = scrubbed[i];
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return scrubbed.length;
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
  openIdx: number,
  afterName: number
): { signature: string; form: string } {
  const end = formEnd(scrubbed, openIdx);
  const form = squash(source.slice(openIdx, end));
  let rest = '';

  if (kind === 'defun' || kind === 'defcap' || kind === 'defpact') {
    let p = afterName;
    while (p < end && /\s/.test(scrubbed[p]!)) p++;
    if (scrubbed[p] === '(') {
      const paramsEnd = formEnd(scrubbed, p);
      rest = ' (' + squash(scrubbed.slice(p + 1, paramsEnd - 1)) + ')';
    }
  } else if (kind === 'defschema' || kind === 'deftable') {
    // Everything after the name except annotations; strings are already blank.
    rest = squash(
      scrubbed
        .slice(afterName, end - 1)
        .replace(/@model\s*\[[^\]]*\]/g, ' ')
        .replace(/@[A-Za-z]+/g, ' ')
    );
    rest = rest.length > 0 ? ' ' + rest : '';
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

/**
 * Replace comments and string literals with spaces of the same
 * length so offsets still line up with the original source. Paren characters
 * inside comments/strings are neutralized.
 */
function scrub(source: string): string {
  const out = source.split('');
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === ';') {
      // line comment → replace until newline
      while (i < n && source[i] !== '\n') {
        out[i] = ' ';
        i++;
      }
    } else if (ch === '"') {
      out[i] = ' ';
      i++;
      while (i < n) {
        const c = source[i];
        if (c === '\\' && i + 1 < n) {
          out[i] = ' ';
          out[i + 1] = source[i + 1] === '\n' ? '\n' : ' ';
          i += 2;
          continue;
        }
        if (c === '"') {
          out[i] = ' ';
          i++;
          break;
        }
        out[i] = c === '\n' ? '\n' : ' ';
        i++;
      }
    } else {
      i++;
    }
  }
  return out.join('');
}
