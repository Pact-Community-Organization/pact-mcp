/**
 * @fileoverview Tool output sanitizer to prevent prompt injection
 * @description Strips injection markers from LLM tool outputs per the security baseline
 */

/**
 * Sanitization result
 */
export interface SanitizationResult {
  /** Sanitized text with injection markers removed */
  text: string;
  /** Whether any modifications were made */
  modified: boolean;
}

/** Tag names treated as injection markers: `<NAME …>` … `</NAME>`. */
const TAG_NAMES = [
  'IMPORTANT',
  'system',
  'anthropic',
  'claude',
  'assistant',
  'human',
  'thinking'
];

/**
 * A tag is the name NOT followed by a letter or a digit: `<system>`,
 * `<system role="x">`, `</system>`, and also `<system-prompt>` or a name
 * followed by an invisible character — but not `<system32>` or `<systemd>`,
 * which are other words. Attributes are bounded and cannot contain `<`,
 * which keeps every pattern here linear in the length of the text.
 */
const TAG_BOUNDARY = '(?![A-Za-z0-9])';
const TAG_ATTRS = '[^<>]{0,200}';

interface Pair {
  open: RegExp;
  close: RegExp;
}

const PAIRS: Pair[] = [
  ...TAG_NAMES.map((name) => ({
    open: new RegExp(`<${name}${TAG_BOUNDARY}${TAG_ATTRS}>`, 'gi'),
    close: new RegExp(`</${name}\\s{0,20}>`, 'gi')
  })),
  { open: /\[INST\]/g, close: /\[\/INST\]/g },
  ...['SYSTEM', 'ASSISTANT', 'HUMAN'].map((name) => ({
    open: new RegExp(`\\[${name}\\]`, 'gi'),
    close: new RegExp(`\\[/${name}\\]`, 'gi')
  })),
  { open: /```\s*system/gi, close: /```/g },
  // HTML comments can hide instructions
  { open: /<!--/g, close: /-->/g }
];

/** What is left of a marker once its partner is gone. */
const UNPAIRED: RegExp[] = [
  new RegExp(`</?(?:${TAG_NAMES.join('|')})${TAG_BOUNDARY}${TAG_ATTRS}>`, 'gi'),
  // An opener that never reaches its `>`.
  new RegExp(`</?(?:${TAG_NAMES.join('|')})${TAG_BOUNDARY}`, 'gi'),
  // Upper case only: `[system]` is also an ordinary one-element list.
  /\[\/?(?:INST|SYSTEM|ASSISTANT|HUMAN)\]/g,
  // A fence or a comment that is opened and never closed.
  /```\s*system/gi,
  /<!--/g
];

/** Passes after which a text that is still changing is treated as hostile. */
const MAX_PASSES = 12;

/**
 * Remove every `open … close` block. One forward scan: each opener is
 * matched with the nearest closer after it, and the scan resumes after that
 * closer. When no closer remains there is nothing more to pair.
 */
function stripPaired(text: string, { open, close }: Pair): string {
  const kept: string[] = [];
  let cursor = 0;
  for (;;) {
    open.lastIndex = cursor;
    const start = open.exec(text);
    if (!start) break;
    close.lastIndex = start.index + start[0].length;
    const end = close.exec(text);
    if (!end) break;
    kept.push(text.slice(cursor, start.index));
    cursor = end.index + end[0].length;
  }
  if (cursor === 0) return text;
  kept.push(text.slice(cursor));
  return kept.join('');
}

function stripOnce(text: string): string {
  let out = text;
  for (const pair of PAIRS) out = stripPaired(out, pair);
  for (const pattern of UNPAIRED) out = out.replace(pattern, '');
  return out;
}

/**
 * Sanitize tool output to prevent prompt injection attacks
 *
 * Removes common LLM injection patterns:
 * - <IMPORTANT>...</IMPORTANT>
 * - <system>...</system>
 * - [INST]...[/INST]
 * - ```system...``` code fences
 * - Other injection markers, and any of these left without its partner
 *
 * Removal is repeated until nothing changes. Taking a marker out of the
 * middle of a string can join the text on either side of it into a new
 * marker — `<IMPOR<system>TANT>` — so one pass is not enough; what is
 * returned is text in which no pattern matches any more.
 *
 * This is a list of known marker shapes, not a proof that text is harmless:
 * whatever a tool returns from a chain or a file is still untrusted data.
 *
 * @param text Raw tool output text
 * @returns Sanitized text and modification flag
 */
export function sanitizeToolOutput(text: string): SanitizationResult {
  if (typeof text !== 'string') {
    return { text: String(text), modified: false };
  }

  const first = stripOnce(text);
  // Nothing was stripped: hand the text back byte for byte. Tidying the
  // whitespace of clean text would rewrite Pact source and table data that
  // callers compare exactly.
  if (first === text) {
    return { text, modified: false };
  }

  // Something was stripped. From here every step — another strip, or the
  // tidying of the whitespace the removals left behind — can bring two
  // pieces of text together, so the result is only final when a whole round
  // of both changes nothing.
  let sanitized = tidy(first);
  let settled = false;
  for (let pass = 1; pass < MAX_PASSES; pass++) {
    const next = tidy(stripOnce(sanitized));
    if (next === sanitized) {
      settled = true;
      break;
    }
    sanitized = next;
  }
  if (!settled) {
    // Markers nested this deep are not data. Take away the characters every
    // marker is made of, so that nothing can be left standing.
    sanitized = tidy(sanitized.replace(/[<>[\]`]/g, ''));
  }

  return { text: sanitized, modified: true };
}

/** Collapse the blank lines and edge whitespace that removals leave behind. */
function tidy(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Result of {@link sanitizeDeep}.
 */
export interface DeepSanitizationResult<T> {
  /** The same structure with every string value sanitized. */
  value: T;
  /** Whether any string in the structure was changed. */
  modified: boolean;
}

/**
 * Sanitize every string in a JSON-like structure: values and object keys.
 *
 * A tool result built from chain or interpreter output is attacker-writable
 * at any depth: an account name, a table row, a module docstring, an event
 * parameter, the name of a field. Sanitizing only the error path leaves the
 * success path open, so a server runs its whole result through this before
 * returning it.
 *
 * `modified` lets the server say so in the result. Stripping changes the
 * data, and a caller comparing bytes (deployed code against a local file)
 * must be able to tell a stripped value from the real one.
 *
 * If stripping makes two keys of one object equal, the later one gets a
 * numeric suffix rather than replacing the earlier.
 */
export function sanitizeDeep<T>(input: T): DeepSanitizationResult<T> {
  let modified = false;
  const clean = (text: string): string => {
    const r = sanitizeToolOutput(text);
    if (r.modified) modified = true;
    return r.text;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return clean(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') {
      const entries: Array<[string, unknown]> = [];
      const seen = new Set<string>();
      // How many keys have cleaned to the same text so far: the next free
      // suffix is found in one step, however many collide.
      const collisions = new Map<string, number>();
      for (const [k, val] of Object.entries(v)) {
        const base = clean(k);
        let key = base;
        if (seen.has(key)) {
          let n = collisions.get(base) ?? 1;
          do {
            n++;
            key = `${base}#${n}`;
          } while (seen.has(key));
          collisions.set(base, n);
        }
        seen.add(key);
        entries.push([key, walk(val)]);
      }
      // fromEntries defines own properties, so a key such as "__proto__"
      // survives as data instead of being swallowed by an assignment.
      return Object.fromEntries(entries);
    }
    return v;
  };
  const value = walk(input) as T;
  return { value, modified };
}
