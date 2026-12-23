// Zero-false-positive partial/truncated source write detector & recovery helper.
// Checks syntax / unclosed delimiters on newly written source files without executing user code.
// Pure Node.js ESM, stdlib-only.

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { extname } from 'node:path';
import { resolveSafeFileInsideCwd } from './edit-ergonomics.mjs';

const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.rs', '.ex', '.exs', '.json']);
const SENSITIVE_TAIL = /password|passwd|secret|api[_-]?key|token|bearer|credential|private[_-]?key|-----BEGIN\s+[A-Z ]+PRIVATE KEY-----|[\w+/=-]{40,}/i;

/**
 * Track matching delimiters outside comments and literals for Rust / Elixir.
 * Gives up conservatively on ambiguous syntax instead of emitting false positives.
 */
export function hasUnclosedDelimiter(text, elixir = false) {
  const stack = [];
  const closing = { '(': ')', '[': ']', '{': '}' };
  const block = /(?:do|fn|end)\b(?![:?!])/y;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (elixir ? c === '#' : text.startsWith('//', i)) {
      i = text.indexOf('\n', i);
      if (i === -1) return false;
    } else if (!elixir && text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) return true;
      if (text.slice(i + 2, end).includes('/*')) return false;
      i = end + 1;
    } else if (elixir && c === '~' && /[a-z]/i.test(text[i + 1] ?? '')) {
      return false; // sigil
    } else if (elixir && c === '?' && /[\\#'"]/.test(text[i + 1] ?? '')) {
      return false; // character literal
    } else if (!elixir && c === 'r' && (text[i + 1] === '#' || text[i + 1] === '"')) {
      return false; // raw string
    } else if (!elixir && c === "'") {
      if (text[i + 1] === '\\') return false;
      if (text[i + 2] === "'") i += 2;
    } else if (c === '"' || c === "'") {
      const quote = elixir && text.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      i += quote.length;
      while (i < text.length && !text.startsWith(quote, i)) {
        if (elixir && text.startsWith('#{', i)) {
          const end = text.indexOf('}', i + 2);
          if (end === -1 || /[{"']/.test(text.slice(i + 2, end))) return false;
          i = end + 1;
        } else {
          i += text[i] === '\\' ? 2 : 1;
        }
      }
      if (i >= text.length) return true;
      i += quote.length - 1;
    } else if (closing[c]) {
      if (elixir && text[i - 1] === '?') return false;
      stack.push(closing[c]);
    } else if (')]}'.includes(c)) {
      if (stack.pop() !== c) return false;
    } else if (elixir && !/[\w.:@]/.test(text[i - 1] ?? '')) {
      block.lastIndex = i;
      const token = block.exec(text)?.[0];
      if (!token) continue;
      if (token === 'end') {
        if (stack.pop() !== 'end') return false;
      } else {
        stack.push('end');
      }
      i += token.length - 1;
    }
  }
  return stack.length > 0;
}

function jsSyntaxError(text, type) {
  const check = spawnSync(process.execPath, ['--check', `--input-type=${type}`], {
    input: text,
    encoding: 'utf8',
    env: {},
    timeout: 1500,
    maxBuffer: 32 * 1024,
  });
  if (check.status === 0) return null;
  return check.status === 1 ? /^SyntaxError: (.+)$/m.exec(check.stderr)?.[1] ?? 'syntax error' : 'syntax error';
}

/**
 * Inspect whether `text` (with file extension `extension`) appears truncated / abruptly ended.
 * @returns {{ truncated: boolean, diagnostic?: string }}
 */
export function checkAbruptSourceEnd(extension, text) {
  if (extension === '.rs' || extension === '.ex' || extension === '.exs') {
    return hasUnclosedDelimiter(text, extension !== '.rs')
      ? { truncated: true, diagnostic: 'unclosed delimiter or block at EOF' }
      : { truncated: false };
  }
  if (extension === '.json') {
    try {
      JSON.parse(text);
      return { truncated: false };
    } catch (err) {
      const msg = String(err?.message ?? '');
      if (/Unexpected end of JSON input|Unterminated string/i.test(msg)) {
        return { truncated: true, diagnostic: msg };
      }
      return { truncated: false };
    }
  }
  if (extension === '.ts' || extension === '.tsx') {
    try {
      stripTypeScriptTypes(text);
      return { truncated: false };
    } catch (error) {
      const msg = String(error?.message ?? '');
      if (error?.code === 'ERR_INVALID_TYPESCRIPT_SYNTAX' && (msg.endsWith("got '<eof>'") || /Unexpected eof|Unterminated/i.test(msg))) {
        return { truncated: true, diagnostic: msg };
      }
      return { truncated: false };
    }
  }
  if (extension === '.js' || extension === '.mjs' || extension === '.cjs') {
    const type = extension === '.cjs' ? 'commonjs' : 'module';
    const error = jsSyntaxError(text, type);
    if (!error) return { truncated: false };
    if (error === 'Unexpected end of input') {
      return { truncated: true, diagnostic: error };
    }
    let suffix = null;
    if (error === 'missing ) after argument list') suffix = ')';
    else if (error === 'Invalid or unexpected token' && text.lastIndexOf('/*') > text.lastIndexOf('*/')) suffix = '*/';
    else return { truncated: false };

    const closed = jsSyntaxError(text + suffix, type);
    if (closed === null || closed === 'Unexpected end of input') {
      return { truncated: true, diagnostic: error };
    }
  }
  return { truncated: false };
}

/**
 * Returns a per-session detector invoked after a successful `write` tool call.
 * Fires at most once per file inside `cwd`, never echoes sensitive strings, and verifies
 * the exact content is on disk before emitting a recovery hint.
 */
export function createPartialWriteRecovery(checkoutDir) {
  const seen = new Set();

  return ({ path, content } = {}) => {
    if (!checkoutDir || typeof content !== 'string' || content.length > 256 * 1024) return null;
    const file = resolveSafeFileInsideCwd(checkoutDir, path);
    if (!file || seen.has(file.real) || file.size !== Buffer.byteLength(content)) return null;

    const extension = extname(file.real).toLowerCase();
    if (!SOURCE_EXTENSIONS.has(extension)) return null;

    const text = content.replace(/\r\n/g, '\n');
    const lines = text.split('\n').slice(-3);
    const context = lines.join('\n');
    if (SENSITIVE_TAIL.test(context)) return null;

    while (lines.length > 1 && lines.join('\n').length > 180) lines.shift();
    const tail = lines.join('\n');
    if (tail.trim().length < 6 || tail.length > 180 || /[^\x20-\x7e\n\t]/.test(tail)) return null;
    if (text.indexOf(tail) !== text.lastIndexOf(tail)) return null;

    try {
      if (readFileSync(file.real, 'utf8') !== content) return null;
    } catch {
      return null;
    }

    const check = checkAbruptSourceEnd(extension, text);
    if (!check.truncated) return null;

    seen.add(file.real);
    return {
      path: String(path),
      diagnostic: check.diagnostic ?? 'abrupt end of input',
      tail,
      text: `[partial-write-recovery] The saved source (${path}) appears to end abruptly (${check.diagnostic}). If cut off, use one edit with oldText ${JSON.stringify(tail)} and newText equal to that tail plus the missing suffix. Keep the existing prefix and verify the result.`,
    };
  };
}
