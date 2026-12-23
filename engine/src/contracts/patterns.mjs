// Pure deterministic pattern matching, bounded template interpolation, and canonical pack digest.
// Zero external dependencies; never touches the filesystem or clock.

import { createHash } from 'node:crypto';
import { MAX_INTERPOLATED_FACT_BYTES } from './constants.mjs';

const RE_REGEX_SPECIAL = /[.+^${}()|[\]\\?]/g;
const RE_PLACEHOLDER_TOKEN = /\{([a-z][a-z0-9_]*)\}|(\{[^}]*\}|[{}])/g;
const RE_VALID_PLACEHOLDER = /\{([a-z][a-z0-9_]*)\}/g;

function escapeRegex(str) {
  return str.replace(RE_REGEX_SPECIAL, '\\$&');
}

/**
 * Pure glob matcher supporting single-star, double-star, and recursive directory prefixes
 * on slash-normalized paths (e.g. matching recursive `.sql` globs against root and nested paths).
 */
export function globMatch(pattern, targetPath) {
  if (typeof pattern !== 'string' || typeof targetPath !== 'string') return false;
  if (!pattern.length || !targetPath.length) return false;

  const normPattern = pattern.replace(/\\/g, '/');
  let normTarget = targetPath.replace(/\\/g, '/');
  if (!normPattern.startsWith('./') && normTarget.startsWith('./')) {
    normTarget = normTarget.slice(2);
  }

  const regexStr =
    '^' +
    escapeRegex(normPattern).replace(/\*\*\/|\*\*|\*/g, (tok) => {
      if (tok === '**/') return '(?:.*/)?';
      if (tok === '**') return '.*';
      return '[^/]*';
    }) +
    '$';

  return new RegExp(regexStr).test(normTarget);
}

/**
 * Pure shell command matcher supporting `*` across newlines.
 */
export function commandMatch(pattern, command) {
  if (typeof pattern !== 'string' || typeof command !== 'string') return false;
  if (!pattern.length) return false;
  const regexStr = '^' + escapeRegex(pattern).replace(/\*/g, '.*') + '$';
  return new RegExp(regexStr, 's').test(command);
}

/**
 * Extract `{fact_name}` placeholders and report any malformed or unclosed braces.
 * @param {string} template
 * @returns {{ placeholders: string[], malformed: string[] }}
 */
export function extractTemplatePlaceholders(template) {
  if (typeof template !== 'string') {
    return { placeholders: [], malformed: ['<non-string>'] };
  }
  const placeholders = [];
  const malformed = [];
  RE_PLACEHOLDER_TOKEN.lastIndex = 0;
  let match;
  while ((match = RE_PLACEHOLDER_TOKEN.exec(template)) !== null) {
    if (match[1]) {
      placeholders.push(match[1]);
    } else if (match[2]) {
      malformed.push(match[2]);
    }
  }
  return { placeholders, malformed };
}

function truncateUtf8(str, maxBytes, suffix = '... [truncated]') {
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) {
    return { text: str, truncated: false };
  }
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  if (maxBytes <= suffixBytes) {
    return { text: suffix.slice(0, Math.max(0, maxBytes)), truncated: true };
  }
  const budget = maxBytes - suffixBytes;
  let end = Math.min(str.length, budget);
  while (end > 0 && Buffer.byteLength(str.slice(0, end), 'utf8') > budget) {
    end--;
  }
  // Avoid splitting a UTF-16 surrogate pair
  if (end > 0) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end--;
    }
  }
  return { text: str.slice(0, end) + suffix, truncated: true };
}

function formatFactValue(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((item) => String(item)).join(', ');
  return '';
}

/**
 * Single-pass, bounded interpolation of untrusted fact values into a rule message template.
 * - Never recursively expands `{...}` inside fact values.
 * - Bounds each interpolated fact value to `maxFactBytes` UTF-8 bytes.
 * - Strips ASCII NUL bytes from untrusted data.
 *
 * @param {string} template
 * @param {Record<string, string|number|boolean|string[]>} [facts]
 * @param {{ maxFactBytes?: number, missingFallback?: string }} [options]
 * @returns {{ text: string, bytes: number, truncatedFacts: string[], missingFacts: string[] }}
 */
export function interpolateFacts(template, facts = {}, options = {}) {
  if (typeof template !== 'string') {
    throw new TypeError('interpolateFacts expects a string template');
  }
  const maxFactBytes =
    Number.isSafeInteger(options.maxFactBytes) && options.maxFactBytes >= 0
      ? options.maxFactBytes
      : MAX_INTERPOLATED_FACT_BYTES;
  const missingFallback = typeof options.missingFallback === 'string' ? options.missingFallback : '[unavailable]';

  const truncatedFacts = [];
  const missingFacts = [];

  const text = template.replace(RE_VALID_PLACEHOLDER, (_full, name) => {
    if (!facts || typeof facts !== 'object' || !Object.hasOwn(facts, name) || facts[name] === undefined || facts[name] === null) {
      missingFacts.push(name);
      return missingFallback;
    }
    const rawStr = formatFactValue(facts[name]).replace(/\0/g, '');
    const bounded = truncateUtf8(rawStr, maxFactBytes);
    if (bounded.truncated) {
      truncatedFacts.push(name);
    }
    return bounded.text;
  });

  return {
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    truncatedFacts,
    missingFacts,
  };
}

/**
 * Deterministic canonical JSON stringification (recursively sorted object keys).
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const entries = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    entries.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  }
  return '{' + entries.join(',') + '}';
}

/**
 * Compute the canonical SHA-256 content digest (`sha256:<64-hex>`) of a rule pack,
 * excluding the top-level `digest` property so the digest can be embedded and verified.
 */
export function computePackDigest(pack) {
  if (!pack || typeof pack !== 'object' || Array.isArray(pack)) {
    throw new TypeError('computePackDigest expects a plain rule pack object');
  }
  const clone = { ...pack };
  delete clone.digest;
  const hash = createHash('sha256').update(canonicalJson(clone), 'utf8').digest('hex');
  return `sha256:${hash}`;
}
