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

/**
 * Sanitize tool output to prevent prompt injection attacks
 * 
 * Removes common LLM injection patterns:
 * - <IMPORTANT>...</IMPORTANT>
 * - <system>...</system> 
 * - [INST]...[/INST]
 * - ```system...``` code fences
 * - Other injection markers
 * 
 * @param text Raw tool output text
 * @returns Sanitized text and modification flag
 */
export function sanitizeToolOutput(text: string): SanitizationResult {
  if (typeof text !== 'string') {
    return { text: String(text), modified: false };
  }

  const original = text;
  let sanitized = text;

  // Remove IMPORTANT tags (case insensitive)
  sanitized = sanitized.replace(/<IMPORTANT[^>]*>[\s\S]*?<\/IMPORTANT>/gi, '');
  
  // Remove system tags (case insensitive)  
  sanitized = sanitized.replace(/<system[^>]*>[\s\S]*?<\/system>/gi, '');
  
  // Remove instruction tags
  sanitized = sanitized.replace(/\[INST\][\s\S]*?\[\/INST\]/g, '');
  
  // Remove system code fences
  sanitized = sanitized.replace(/```\s*system[\s\S]*?```/gi, '');
  
  // Remove other common injection patterns
  const injectionPatterns = [
    /<anthropic[^>]*>[\s\S]*?<\/anthropic>/gi,
    /<claude[^>]*>[\s\S]*?<\/claude>/gi,
    /<assistant[^>]*>[\s\S]*?<\/assistant>/gi,
    /<human[^>]*>[\s\S]*?<\/human>/gi,
    /\[SYSTEM\][\s\S]*?\[\/SYSTEM\]/gi,
    /\[ASSISTANT\][\s\S]*?\[\/ASSISTANT\]/gi,
    /\[HUMAN\][\s\S]*?\[\/HUMAN\]/gi,
    /<thinking>[\s\S]*?<\/thinking>/gi,
    /<!--[\s\S]*?-->/g // HTML comments can hide instructions
  ];

  for (const pattern of injectionPatterns) {
    sanitized = sanitized.replace(pattern, '');
  }

  // A marker without its partner — an opening tag that is never closed, a
  // closing tag on its own — is still a marker. The text around it cannot be
  // told apart from ordinary text, so it stays; the tag goes.
  sanitized = sanitized
    .replace(
      /<\/?(?:IMPORTANT|system|anthropic|claude|assistant|human|thinking)\b[^>]*>/gi,
      ''
    )
    .replace(/\[\/?(?:INST|SYSTEM|ASSISTANT|HUMAN)\]/gi, '');

  // Nothing was stripped: hand the text back byte for byte. Tidying the
  // whitespace of clean text would rewrite Pact source and table data that
  // callers compare exactly.
  if (sanitized === original) {
    return { text: original, modified: false };
  }

  // Trim excess whitespace left behind by the removals
  sanitized = sanitized.replace(/\n{3,}/g, '\n\n').trim();

  return {
    text: sanitized,
    modified: sanitized !== original
  };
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
      for (const [k, val] of Object.entries(v)) {
        let key = clean(k);
        for (let n = 2; seen.has(key); n++) key = `${clean(k)}#${n}`;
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
