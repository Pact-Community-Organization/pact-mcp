/**
 * @fileoverview Pact 5 trap detection rules
 * @description Deterministic static analysis for Pact 5 language traps.
 *              No parser: regex + balanced-form scanning per rule, over
 *              source whose comments and string contents have been blanked
 *              (see mask.ts), so text that is not code is never reported.
 *
 *              Every rule states behaviour measured on the Pact 5.4
 *              interpreter or on a chainweb node; the catalog entry says
 *              which.
 */

import { maskNonCode } from './mask.js';
import {
  IDENT,
  IDENT_END,
  createLineIndex,
  findUnreadableCharacter,
  firstIn,
  matchBrackets,
  topLevelTokens
} from './positions.js';

export type TrapSeverity = 'critical' | 'high' | 'medium';

export type TrapKind =
  | 'NON_BINARY_OPERATOR'
  | 'TRY_DML'
  | 'ENFORCE_DB_READ'
  | 'BUILTIN_SHADOW'
  | 'BARE_PACT_ID'
  | 'GOVERNANCE_ALWAYS_TRUE'
  | 'DEPRECATED_GUARD'
  | 'UNREADABLE_CHARACTER';

export interface DetectedTrap {
  kind: TrapKind;
  severity: TrapSeverity;
  line: number; // 1-based
  snippet: string;
  message: string;
  fix: string;
}

export interface TrapAnalysis {
  /** The first `MAX_REPORTED_TRAPS` findings, by line. */
  traps: DetectedTrap[];
  /** How many findings there are in all. */
  count: number;
  hasCritical: boolean;
}

export interface TrapCatalogEntry {
  kind: TrapKind;
  title: string;
  severity: TrapSeverity;
  description: string;
  pattern: string;
  fix: string;
  reference: string;
}

const REFERENCE =
  'https://github.com/Pact-Community-Organization/pact-kit/blob/main/instructions/pact-traps.md';

const TRAP_CATALOG: TrapCatalogEntry[] = [
  {
    kind: 'NON_BINARY_OPERATOR',
    title: 'Operator called with more than two arguments',
    severity: 'critical',
    description:
      '+ - * / and or take two arguments. A third fails at run time with "Attempted to apply a closure to too many arguments" (Pact 5.4 interpreter).',
    pattern: '(+ a b c)   (and x y z)',
    fix: 'Nest the calls: (+ a (+ b c)), (and x (and y z)).',
    reference: REFERENCE
  },
  {
    kind: 'TRY_DML',
    title: 'Database write inside try',
    severity: 'critical',
    description:
      'The action of (try default action) runs read-only. An insert, update, write or create-table inside it fails with "Operation disallowed in read-only or sys-only mode", and try does not catch that error: the transaction aborts (measured, Pact 5.4 interpreter).',
    pattern: '(try false (write table key row))',
    fix: 'Move the write outside try.',
    reference: REFERENCE
  },
  {
    kind: 'ENFORCE_DB_READ',
    title: 'Table read inside an enforce condition',
    severity: 'medium',
    description:
      'Whether a table read is allowed inside the condition of enforce depends on the node: KDA-CE chainweb-node 3.1+ allows it, older upstream-lineage nodes reject it with "Operation is not allowed in read-only or system-only mode". The Pact REPL always allows it, so tests cannot show the difference.',
    pattern: '(enforce (>= (at "balance" (read accounts id)) amount) "...")',
    fix: 'Bind the read with let first, then enforce on the bound value. That works on every node.',
    reference: REFERENCE
  },
  {
    kind: 'BUILTIN_SHADOW',
    title: 'Binding shadows a native function',
    severity: 'critical',
    description:
      'A parameter or let binding named like a native (abs, mod, round, take, ...) is rejected when the module is loaded: "Variable abs shadows native with the same name". Checked with `pact --check-shadowing` when the pact binary is available, which covers every native; otherwise by a short list of common names. A name that is a native only in the REPL (expect, print, env-data, ...) loads and is reported at medium severity.',
    pattern: '(defun f (abs:integer) ...)   (let ((round 2)) ...)',
    fix: 'Rename the binding.',
    reference: REFERENCE
  },
  {
    kind: 'BARE_PACT_ID',
    title: 'pact-id used as an access check',
    severity: 'high',
    description:
      '(pact-id) throws outside a defpact and, inside one, is the id of whichever defpact is running, including an attacker\'s. Comparing against it proves nothing about who is calling.',
    pattern: '(enforce (= (pact-id) x) "...")',
    fix: 'Gate the function with a capability that is acquired by the defpact step.',
    reference: REFERENCE
  },
  {
    kind: 'GOVERNANCE_ALWAYS_TRUE',
    title: 'Module governance always passes',
    severity: 'critical',
    description:
      'The capability named in the module header is its governance: whoever can acquire it can replace the module. A body of `true` lets anyone do that.',
    pattern: '(module m GOV (defcap GOV () true) ...)',
    fix: 'Enforce a keyset or guard in the governance capability, or make it (enforce false "...") for a module that must never change.',
    reference: REFERENCE
  },
  {
    kind: 'UNREADABLE_CHARACTER',
    title: 'Character outside Latin-1',
    severity: 'critical',
    description:
      'The file holds a character beyond U+00FF. The scanner vouches only for Latin-1 source, which it is certain to read exactly as the interpreter does; a file with any other character is not judged and fails the scan. Keep Pact source to ASCII.',
    pattern: 'any character above U+00FF, in code, a comment or a string',
    fix: 'Replace the character with ASCII (for example in a comment or a docstring), then scan again.',
    reference: REFERENCE
  },
  {
    kind: 'DEPRECATED_GUARD',
    title: 'Deprecated guard constructor',
    severity: 'high',
    description:
      'Pact 5.4 warns on both: "Pact guards have been deprecated and will be removed in a future release, please switch to capability guards" (the same for module guards).',
    pattern: '(create-pact-guard "name")   (create-module-guard "name")',
    fix: 'Use a keyset guard or a capability guard (create-capability-guard).',
    reference: REFERENCE
  }
];

/** Natives most often shadowed; used only when pact itself cannot be asked. */
const BUILTIN_NAMES = [
  'exp',
  'abs',
  'log',
  'mod',
  'round',
  'ln',
  'sqrt',
  'floor',
  'ceiling'
];

const DML_OPS = ['insert', 'update', 'write', 'create-table'];

/** Operators that accept at most two arguments (measured, Pact 5.4). */
const BINARY_OPERATORS = ['+', '-', '*', '/', 'and', 'or'];

/** A name ends here: no Pact identifier character follows. */
const END = IDENT_END;

export interface AnalyzeOptions {
  /**
   * Skip the built-in shadowing heuristic, because the caller got an exact
   * answer from `pact --check-shadowing` and supplies it instead.
   */
  skipShadowHeuristic?: boolean;
}

/**
 * Analyze Pact source for the catalogued traps.
 */
export function analyzeTraps(
  source: string,
  options: AnalyzeOptions = {}
): TrapAnalysis {
  return finishAnalysis(collectTraps(source, options));
}

/** Every finding in a file, unsorted and uncapped. */
export function collectTraps(
  source: string,
  options: AnalyzeOptions = {}
): DetectedTrap[] {
  const code = maskNonCode(source);
  const ctx: Ctx = {
    source,
    code,
    close: matchBrackets(code),
    lineOf: createLineIndex(code)
  };
  const traps: DetectedTrap[] = [
    ...detectUnreadableCharacter(ctx),
    ...detectNonBinaryOperator(ctx),
    ...detectTryDml(ctx),
    ...detectEnforceDbRead(ctx),
    ...(options.skipShadowHeuristic ? [] : detectBuiltinShadow(ctx)),
    ...detectBarePactId(ctx),
    ...detectGovernanceAlwaysTrue(ctx),
    ...detectDeprecatedGuard(ctx)
  ];
  return traps;
}

/** What every rule works from, computed once per file. */
interface Ctx {
  source: string;
  /** `source` with comments and string contents blanked. */
  code: string;
  /** Index of the closing bracket for each opening one (see matchBrackets). */
  close: Int32Array;
  /** 1-based line of an index. */
  lineOf: (index: number) => number;
}

/** Most findings returned for one file; `count` still says how many there are. */
export const MAX_REPORTED_TRAPS = 200;

/** Sort findings and derive the summary fields. */
export function finishAnalysis(traps: DetectedTrap[]): TrapAnalysis {
  traps.sort((a, b) =>
    a.line !== b.line ? a.line - b.line : a.kind.localeCompare(b.kind)
  );
  return {
    traps: traps.slice(0, MAX_REPORTED_TRAPS),
    count: traps.length,
    hasCritical: traps.some((t) => t.severity === 'critical')
  };
}

/** Public accessor for the traps resource. */
export function getTrapsCatalog(): {
  version: string;
  traps: TrapCatalogEntry[];
} {
  return { version: '2.0.0', traps: TRAP_CATALOG };
}

/**
 * Natives that exist only in the REPL. `pact --check-shadowing` reports a
 * binding with one of these names like any other, but a module that uses
 * one LOADS: the interpreter rejects only core natives. Reporting them as
 * fatal would call a deployable module broken.
 *
 * Measured on Pact 5.4 by loading `(defun f (NAME:integer) NAME)` for every
 * identifier-shaped name of `pact --builtins`: 110 were rejected with
 * "Variable NAME shadows native with the same name", these 34 loaded. On
 * mainnet01 a binding named `expect`, `print`, `env-data` or `load`
 * evaluates, and one named `take` does not.
 */
const REPL_ONLY_NATIVES = new Set([
  'expect', 'expect-failure', 'expect-that', 'print', 'env-stackframe',
  'env-chain-data', 'env-data', 'env-events', 'env-hash', 'env-keys',
  'env-sigs', 'begin-tx', 'commit-tx', 'rollback-tx', 'sig-keyset',
  'test-capability', 'env-exec-config', 'env-namespace-policy', 'env-gas',
  'env-milligas', 'env-set-milligas', 'env-gaslimit', 'env-gaslog',
  'env-gasmodel', 'continue-pact', 'pact-state', 'pact-version',
  'enforce-pact-version', 'env-enable-repl-natives', 'env-module-admin',
  'env-verifiers', 'env-set-debug-flag', 'load', 'typecheck'
]);

/**
 * Turn the located lines of `pact --check-shadowing` into findings:
 *
 *   6:17-6:20: Variable abs shadows native of the same name in definition ...
 *
 * Positions are zero-based, like every position pact prints for a span.
 */
export function parseShadowingReport(
  report: string,
  source: string
): DetectedTrap[] {
  const findings: DetectedTrap[] = [];
  const lines = source.split('\n');
  const re = /^(\d+):\d+-\d+:\d+: (Variable (\S+) shadows native.*)$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(report)) !== null) {
    const line = Number(m[1]) + 1;
    const name = m[3]!;
    const replOnly = REPL_ONLY_NATIVES.has(name);
    findings.push({
      kind: 'BUILTIN_SHADOW',
      severity: replOnly ? 'medium' : 'critical',
      line,
      snippet: clip((lines[line - 1] ?? '').trim()),
      message: replOnly
        ? `'${name}' is also the name of a REPL-only native. The module loads and deploys, but inside a .repl test the name refers to this binding, not the native`
        : `'${name}' shadows a native function; the module is rejected at load`,
      fix: 'Rename the binding.'
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Detection helpers — each matches on `code` (masked) and quotes `source`.
// ---------------------------------------------------------------------------

/** A character outside Latin-1: the file is not judged. */
function detectUnreadableCharacter(ctx: Ctx): DetectedTrap[] {
  const found = findUnreadableCharacter(ctx.source);
  if (!found) return [];
  const hex = found.codePoint.toString(16).toUpperCase().padStart(4, '0');
  return [
    {
      kind: 'UNREADABLE_CHARACTER',
      severity: 'critical',
      line: ctx.lineOf(found.index),
      snippet: snippetLine(ctx.source, found.index),
      message:
        `character U+${hex} is outside Latin-1` +
        (found.count > 1
          ? ` (the first of ${found.count} in this file)`
          : '') +
        ': the scanner vouches only for Latin-1 source, so this file was not judged',
      fix:
        found.count > 1
          ? `Replace all ${found.count} with ASCII, then scan again.`
          : 'Replace the character with ASCII, then scan again.'
    }
  ];
}

/** Start index of every match of `re` (which must be global) in `code`. */
function positionsOf(code: string, re: RegExp): number[] {
  const out: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) out.push(m.index);
  return out;
}

/** Most arguments counted before the message says "or more". */
const ARG_COUNT_LIMIT = 9;

/**
 * `(op a b c ...)` for an operator that takes at most two arguments.
 */
function detectNonBinaryOperator(ctx: Ctx): DetectedTrap[] {
  const { source, code, close, lineOf } = ctx;
  const findings: DetectedTrap[] = [];
  const ops = BINARY_OPERATORS.map(escapeRe).join('|');
  // The operator is a token of its own when whitespace, a bracket, a quote
  // or a tick follows: `(and(a)(b)(c))` and `(+'a 'b 'c)` are calls;
  // `(+foo …)` and `(-1 …)` are not.
  const regex = new RegExp(`\\(\\s*(${ops})(?=[\\s()\\[\\]{}"'])`, 'g');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    const formStart = match.index;
    const closeIdx = closeOf(close, formStart);
    if (closeIdx === -1) continue;
    const args = topLevelTokens(
      code,
      close,
      formStart + match[0].length,
      closeIdx,
      ARG_COUNT_LIMIT
    ).length;
    if (args > 2) {
      const op = match[1]!;
      findings.push({
        kind: 'NON_BINARY_OPERATOR',
        severity: 'critical',
        line: lineOf(formStart),
        snippet: snippetOf(source, formStart, closeIdx),
        message: `'${op}' takes at most 2 arguments; found ${args}${args === ARG_COUNT_LIMIT ? ' or more' : ''}`,
        fix: `Nest the calls: (${op} a (${op} b c)).`
      });
    }
  }
  return findings;
}

/**
 * Try DML: an `insert|update|write|create-table` call anywhere inside a
 * `(try ...)` form. Each call is reported once, however many `try` forms
 * enclose it.
 */
function detectTryDml(ctx: Ctx): DetectedTrap[] {
  const { source, code, close, lineOf } = ctx;
  const findings: DetectedTrap[] = [];

  // depth[i] > 0  ⇔  index i is inside at least one closed (try ...) form.
  const delta = new Int32Array(code.length + 2);
  let anyTry = false;
  for (const start of positionsOf(code, new RegExp(`\\(\\s*try${END}`, 'g'))) {
    const end = closeOf(close, start);
    if (end === -1) continue;
    delta[start]! += 1;
    delta[end + 1]! -= 1;
    anyTry = true;
  }
  if (!anyTry) return findings;

  const dml = new RegExp(
    `\\(\\s*(${DML_OPS.map(escapeRe).join('|')})${END}`,
    'g'
  );
  let depth = 0;
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = dml.exec(code)) !== null) {
    for (; cursor <= m.index; cursor++) depth += delta[cursor]!;
    if (depth <= 0) continue;
    findings.push({
      kind: 'TRY_DML',
      severity: 'critical',
      line: lineOf(m.index),
      snippet: snippetLine(source, m.index),
      message: `'${m[1]}' inside (try ...) fails: try runs its action read-only, and does not catch that failure`,
      fix: 'Move the write outside try.'
    });
  }
  return findings;
}

/** The condition of an `(enforce cond ...)` form: its first argument. */
function enforceConditions(ctx: Ctx): Array<{ form: number; end: number; cond: readonly [number, number] }> {
  const { code, close } = ctx;
  const out: Array<{ form: number; end: number; cond: readonly [number, number] }> = [];
  const regex = new RegExp(`\\(\\s*enforce${END}`, 'g');
  let match: RegExpExecArray | null;
  while ((match = regex.exec(code)) !== null) {
    const end = closeOf(close, match.index);
    if (end === -1) continue;
    const cond = topLevelTokens(code, close, match.index + match[0].length, end, 1)[0];
    if (cond) out.push({ form: match.index, end, cond });
  }
  return out;
}

/**
 * Enforce DB read: a table read anywhere inside the condition of an
 * `(enforce <cond> ...)`.
 */
function detectEnforceDbRead(ctx: Ctx): DetectedTrap[] {
  const { source, code, lineOf } = ctx;
  const findings: DetectedTrap[] = [];
  const readRe = new RegExp(
    `\\(\\s*(read|with-read|with-default-read|select|keys|fold-db)${END}`,
    'g'
  );
  const reads = positionsOf(code, readRe);
  if (reads.length === 0) return findings;
  for (const { form, end, cond } of enforceConditions(ctx)) {
    const at = firstIn(reads, cond[0], cond[1]);
    if (at === -1) continue;
    const name = /\(\s*([a-z-]+)/.exec(code.slice(at, at + 40))?.[1] ?? 'read';
    findings.push({
      kind: 'ENFORCE_DB_READ',
      severity: 'medium',
      line: lineOf(form),
      snippet: snippetOf(source, form, end),
      message: `table read '${name}' inside an enforce condition: allowed on KDA-CE chainweb-node 3.1+, rejected on older upstream-lineage nodes, and always allowed in the REPL`,
      fix: 'Bind the read with let first, then enforce on the bound value.'
    });
  }
  return findings;
}

/**
 * Built-in shadowing heuristic: a `let` binding, `defun` parameter or
 * `:=` binding named like one of a few common natives.
 */
function detectBuiltinShadow(ctx: Ctx): DetectedTrap[] {
  const { source, code, lineOf } = ctx;
  const findings: DetectedTrap[] = [];
  const nameAlt = BUILTIN_NAMES.join('|');

  const letBinding = new RegExp(
    `\\(\\s*let\\*?\\s*\\(\\s*\\(\\s*(${nameAlt})${END}`,
    'g'
  );
  const defunParam = new RegExp(
    `\\(\\s*defun\\b[^()]*\\(\\s*(${nameAlt})[:\\s)]`,
    'g'
  );
  const bindName = new RegExp(`:=\\s*(${nameAlt})${END}`, 'g');

  for (const re of [letBinding, defunParam, bindName]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(code)) !== null) {
      const idx = m.index;
      const name = m[1]!;
      findings.push({
        kind: 'BUILTIN_SHADOW',
        severity: 'critical',
        line: lineOf(idx),
        snippet: snippetLine(source, idx),
        message: `'${name}' shadows a native function; the module is rejected at load`,
        fix: 'Rename the binding.'
      });
    }
  }
  return findings;
}

/**
 * Bare pact-id check: an `enforce` whose condition compares `(pact-id)`,
 * on either side: `(enforce (= (pact-id) x) …)`, `(enforce (= x (pact-id)) …)`.
 */
function detectBarePactId(ctx: Ctx): DetectedTrap[] {
  const { source, code, lineOf } = ctx;
  const findings: DetectedTrap[] = [];
  const pactIds = positionsOf(code, /\(\s*pact-id\s*\)/g);
  if (pactIds.length === 0) return findings;
  for (const { form, cond } of enforceConditions(ctx)) {
    if (!/^\(\s*!?=\s/.test(code.slice(cond[0], cond[0] + 16))) continue;
    if (firstIn(pactIds, cond[0], cond[1]) === -1) continue;
    findings.push({
      kind: 'BARE_PACT_ID',
      severity: 'high',
      line: lineOf(form),
      snippet: snippetLine(source, form),
      message: '(pact-id) is not an access check: any defpact has one',
      fix: 'Gate the function with a capability acquired by the defpact step.'
    });
  }
  return findings;
}

/**
 * Governance that always passes: the capability named in the module header
 * has a body that is just `true`.
 */
function detectGovernanceAlwaysTrue(ctx: Ctx): DetectedTrap[] {
  const { source, code, close, lineOf } = ctx;
  const findings: DetectedTrap[] = [];

  // Every (defcap NAME ...) once, by name.
  const caps = new Map<string, number[]>();
  const capRe = new RegExp(`\\(\\s*defcap\\s+(${IDENT})`, 'g');
  let c: RegExpExecArray | null;
  while ((c = capRe.exec(code)) !== null) {
    const list = caps.get(c[1]!);
    if (list) list.push(c.index);
    else caps.set(c[1]!, [c.index]);
  }
  if (caps.size === 0) return findings;

  // Each capability is read once, whatever the outcome: a file of many
  // unclosed module headers would otherwise send every one of them back to
  // the same capability.
  const examined = new Set<number>();
  const header = new RegExp(`\\(\\s*module\\s+${IDENT}\\s+(${IDENT})`, 'g');
  let h: RegExpExecArray | null;
  while ((h = header.exec(code)) !== null) {
    const gov = h[1]!;
    const positions = caps.get(gov);
    if (!positions) continue;
    const moduleEnd = closeOf(close, h.index);
    const limit = moduleEnd === -1 ? code.length : moduleEnd;
    const capStart = firstIn(positions, h.index, limit);
    if (capStart === -1 || examined.has(capStart)) continue;
    examined.add(capStart);
    const capEnd = closeOf(close, capStart);
    if (capEnd === -1) continue;

    // Top level of the defcap form: `defcap`, the name (with an optional
    // return type), the parameter list, then annotations and the body.
    const tokens = topLevelTokens(code, close, capStart + 1, capEnd, 16).map(
      ([a, b]) => code.slice(a, Math.min(b, a + 64))
    );
    const params = tokens.findIndex((t, i) => i >= 2 && t.startsWith('('));
    if (params === -1) continue;
    const body: string[] = [];
    for (let i = params + 1; i < tokens.length; i++) {
      const t = tokens[i]!;
      if (t === '@doc' || t === '@model') {
        i++;
        continue;
      }
      if (t.startsWith('"') || t.startsWith('@')) continue;
      body.push(t);
    }
    if (tokens.length < 16 && body.length === 1 && body[0] === 'true') {
      findings.push({
        kind: 'GOVERNANCE_ALWAYS_TRUE',
        severity: 'critical',
        line: lineOf(capStart),
        snippet: snippetOf(source, capStart, capEnd),
        message: `governance capability '${gov}' is just true: anyone can replace this module`,
        fix: 'Enforce a keyset or guard here, or use (enforce false "...") for a module that must never change.'
      });
    }
  }
  return findings;
}

/** `create-pact-guard` / `create-module-guard`. */
function detectDeprecatedGuard(ctx: Ctx): DetectedTrap[] {
  const { source, code, lineOf } = ctx;
  const findings: DetectedTrap[] = [];
  const regex = new RegExp(
    `\\(\\s*(create-pact-guard|create-module-guard)${END}`,
    'g'
  );
  let m: RegExpExecArray | null;
  while ((m = regex.exec(code)) !== null) {
    const name = m[1]!;
    findings.push({
      kind: 'DEPRECATED_GUARD',
      severity: 'high',
      line: lineOf(m.index),
      snippet: snippetLine(source, m.index),
      message:
        name === 'create-pact-guard'
          ? 'create-pact-guard is deprecated: pact guards will be removed in a future release'
          : 'create-module-guard is deprecated: module guards will be removed in a future release',
      fix: 'Use a keyset guard or a capability guard (create-capability-guard).'
    });
  }
  return findings;
}

// ---------------------------------------------------------------------------
// Utilities
// ---------------------------------------------------------------------------

/** The `)` closing the `(` at `openIdx`, or -1. */
function closeOf(close: Int32Array, openIdx: number): number {
  return close[openIdx] ?? -1;
}

function snippetOf(source: string, start: number, end: number): string {
  return clip(source.slice(start, end + 1).trim());
}

function clip(raw: string): string {
  return raw.length > 200 ? raw.slice(0, 200) + '…' : raw;
}

/**
 * The line an index is on, trimmed and clipped. Only a window around the
 * index is searched for the line's ends: a snippet is at most 200
 * characters, and a file can be one line of two megabytes.
 */
function snippetLine(source: string, index: number): string {
  const from = Math.max(0, index - SNIPPET_WINDOW);
  const to = Math.min(source.length, index + SNIPPET_WINDOW);
  const before = source.slice(from, index).lastIndexOf('\n');
  const lineStart = before === -1 ? from : from + before + 1;
  const after = source.slice(index, to).indexOf('\n');
  const lineEnd = after === -1 ? to : index + after;
  return clip(source.slice(lineStart, lineEnd).trim());
}

const SNIPPET_WINDOW = 200;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

