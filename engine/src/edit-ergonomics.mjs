// File-aware tool ergonomics (pure Node.js ESM, zero Pi dependencies):
//   - resolveSafeFileInsideCwd: realpath containment inside cwd (<= 4 MiB regular files)
//   - normalizeOverlappingEdits: fold connected overlapping multi-hunk `edit` calls in place
//   - createEditMismatchHelper: numbered +-20-line excerpt on 2nd+ consecutive failed `edit`
//   - createSmallFileReadWidener: widen repeated narrow `read` slices of short files to full file

import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

const MAX_HELPER_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_SMALL_FILE_LINES = 400;
const DEFAULT_NARROW_READ_LIMIT = 120;
const DEFAULT_MISMATCH_CONTEXT_RADIUS = 20;
const MISMATCH_FALLBACK_LINES = 40;
const MISMATCH_MAX_LINE_CHARS = 400;
const MISMATCH_MAX_SNIPPET_CHARS = 8000;

const normalizeLineEndings = text => text.replace(/\r\n?/g, '\n');

function cleanRawPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const cleaned = rawPath.startsWith('@') ? rawPath.slice(1) : rawPath;
  if (/^(?:~(?:[/\\]|$)|file:\/\/)|[\u00A0\u2000-\u200A\u202F\u205F\u3000]/.test(cleaned)) return null;
  return cleaned;
}

/**
 * Resolve `rawPath` to a regular file inside `cwd` (verified by realpath, <= 4 MiB), or null.
 */
export function resolveSafeFileInsideCwd(cwd, rawPath) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const cleaned = cleanRawPath(rawPath);
  if (cleaned === null) return null;
  let rootReal;
  try { rootReal = realpathSync(cwd); } catch { return null; }
  const candidate = isAbsolute(cleaned) ? cleaned : resolve(rootReal, cleaned);
  try {
    const lst = lstatSync(candidate);
    if (lst.isDirectory()) return null;
    const real = realpathSync(candidate);
    const rel = relative(rootReal, real);
    if (rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return null;
    const st = statSync(real);
    if (!st.isFile() || st.size > MAX_HELPER_FILE_BYTES) return null;
    return { real, size: st.size };
  } catch {
    return null;
  }
}

function readTargetInsideCwd(cwd, rawPath) {
  const safe = resolveSafeFileInsideCwd(cwd, rawPath);
  if (!safe) return null;
  try {
    return readFileSync(safe.real, 'utf8');
  } catch {
    return null;
  }
}

function uniqueIndexOf(haystack, needle) {
  if (typeof needle !== 'string' || !needle.length) return -1;
  const first = haystack.indexOf(needle);
  if (first < 0) return -1;
  if (haystack.indexOf(needle, first + 1) >= 0) return -2;
  return first;
}

function connectedOverlap(spans) {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const start = sorted[0].start;
  let end = sorted[0].end;
  let overlaps = false;
  for (let i = 1; i < sorted.length; i += 1) {
    const span = sorted[i];
    if (span.start > end) return null;
    if (span.start < end) overlaps = true;
    end = Math.max(end, span.end);
  }
  return overlaps ? { start, end } : null;
}

/**
 * If an `edit` input (or `{ toolName: 'edit', input }` event) has 2+ hunks that overlap
 * in a single connected region of the target file and apply uniquely in sequence, fold them
 * in place into one `{ oldText, newText }` hunk.
 *
 * @returns {{ merged: boolean, originalCount?: number }}
 */
export function normalizeOverlappingEdits(inputOrEvent, { cwd = process.cwd() } = {}) {
  const isEvent = inputOrEvent && typeof inputOrEvent === 'object' && 'toolName' in inputOrEvent;
  if (isEvent && inputOrEvent.toolName !== 'edit') return { merged: false };
  const input = isEvent ? inputOrEvent.input : inputOrEvent;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { merged: false };
  const edits = input.edits;
  if (!Array.isArray(edits) || edits.length < 2) return { merged: false };
  for (const e of edits) {
    if (!e || typeof e !== 'object' || typeof e.oldText !== 'string' || !e.oldText.length || typeof e.newText !== 'string') {
      return { merged: false };
    }
  }

  const rawContent = readTargetInsideCwd(cwd, input.path);
  if (rawContent === null) return { merged: false };

  const original = normalizeLineEndings(rawContent.replace(/^\uFEFF/, ''));
  const normalizedEdits = edits.map(e => ({
    oldText: normalizeLineEndings(e.oldText),
    newText: normalizeLineEndings(e.newText),
  }));

  const spans = [];
  for (const e of normalizedEdits) {
    const idx = uniqueIndexOf(original, e.oldText);
    if (idx < 0) return { merged: false };
    spans.push({ start: idx, end: idx + e.oldText.length });
  }
  const region = connectedOverlap(spans);
  if (!region) return { merged: false };

  let current = original;
  let end = region.end;
  for (const e of normalizedEdits) {
    const idx = uniqueIndexOf(current, e.oldText);
    if (idx < region.start || idx + e.oldText.length > end) return { merged: false };
    current = current.slice(0, idx) + e.newText + current.slice(idx + e.oldText.length);
    end += e.newText.length - e.oldText.length;
  }
  if (current === original) return { merged: false };

  input.edits = [{
    oldText: original.slice(region.start, region.end),
    newText: current.slice(region.start, end),
  }];
  return { merged: true, originalCount: edits.length };
}

function canonicalTrackingKey(cwd, rawPath) {
  const safe = resolveSafeFileInsideCwd(cwd, rawPath);
  if (safe) return safe.real;
  const cleaned = cleanRawPath(rawPath);
  if (cleaned === null) return null;
  let rootReal;
  try { rootReal = realpathSync(cwd); } catch { rootReal = resolve(cwd); }
  return isAbsolute(cleaned) ? resolve(cleaned) : resolve(rootReal, cleaned);
}

function extractAnchorText(input) {
  if (typeof input?.oldText === 'string' && input.oldText) return input.oldText;
  if (Array.isArray(input?.edits) && typeof input.edits[0]?.oldText === 'string' && input.edits[0].oldText) {
    return input.edits[0].oldText;
  }
  return '';
}

function findBestAnchorIndex(lines, oldText) {
  const candidates = normalizeLineEndings(oldText)
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
  if (candidates.length === 0) return -1;

  const primary = candidates[0];
  let idx = lines.findIndex(line => line.trim() === primary);
  if (idx >= 0) return idx;
  idx = lines.findIndex(line => line.includes(primary));
  if (idx >= 0) return idx;

  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    if (candidate.length < 4) continue;
    idx = lines.findIndex(line => line.trim() === candidate);
    if (idx >= 0) return idx;
    idx = lines.findIndex(line => line.includes(candidate));
    if (idx >= 0) return idx;
  }
  return -1;
}

/**
 * Tracks consecutive `edit` errors per file path and, on the 2nd+ consecutive error
 * for the same file inside `cwd`, returns a compact numbered +-contextRadius-line excerpt
 * around the best anchor line from `oldText` (or first 40 lines). Resets on success.
 */
export function createEditMismatchHelper({ cwd = process.cwd(), contextRadius = DEFAULT_MISMATCH_CONTEXT_RADIUS } = {}) {
  const consecutiveErrors = new Map();
  const radius = Number.isInteger(contextRadius) && contextRadius > 0
    ? contextRadius
    : DEFAULT_MISMATCH_CONTEXT_RADIUS;

  return {
    reset() {
      consecutiveErrors.clear();
    },
    observe({ toolName, input, isError, cwd: overrideCwd } = {}) {
      if (toolName !== 'edit' && toolName !== 'write') return null;
      if (!input || typeof input !== 'object' || Array.isArray(input)) return null;

      const effectiveCwd = typeof overrideCwd === 'string' && overrideCwd ? overrideCwd : cwd;
      const key = canonicalTrackingKey(effectiveCwd, input.path);
      if (!key) return null;

      if (toolName === 'write' || isError !== true) {
        if (isError !== true) consecutiveErrors.delete(key);
        return null;
      }

      const nextCount = (consecutiveErrors.get(key) ?? 0) + 1;
      consecutiveErrors.set(key, nextCount);
      if (nextCount < 2) return null;

      const rawContent = readTargetInsideCwd(effectiveCwd, input.path);
      if (rawContent === null) return null;

      const normalized = normalizeLineEndings(rawContent.replace(/^\uFEFF/, ''));
      const lines = normalized.split('\n');
      if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
      if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) return null;

      const anchorIdx = findBestAnchorIndex(lines, extractAnchorText(input));
      const anchorLine = anchorIdx >= 0 ? anchorIdx + 1 : 1;
      const startIdx = anchorIdx >= 0 ? Math.max(0, anchorIdx - radius) : 0;
      const endIdx = anchorIdx >= 0
        ? Math.min(lines.length, anchorIdx + radius + 1)
        : Math.min(lines.length, MISMATCH_FALLBACK_LINES);

      const numbered = [];
      let totalChars = 0;
      for (let i = startIdx; i < endIdx; i += 1) {
        const lineText = lines[i];
        const clipped = lineText.length > MISMATCH_MAX_LINE_CHARS
          ? `${lineText.slice(0, MISMATCH_MAX_LINE_CHARS)}…`
          : lineText;
        const formatted = `${i + 1}: ${clipped}`;
        if (totalChars + formatted.length + 1 > MISMATCH_MAX_SNIPPET_CHARS && numbered.length > 0) {
          numbered.push('... (truncated)');
          break;
        }
        numbered.push(formatted);
        totalChars += formatted.length + 1;
      }
      return `[current file excerpt around line ${anchorLine}:\n${numbered.join('\n')}\n]`;
    },
  };
}

function countFileLines(rawContent) {
  const normalized = normalizeLineEndings(rawContent.replace(/^\uFEFF/, ''));
  if (!normalized.length) return 0;
  const parts = normalized.split('\n');
  return normalized.endsWith('\n') ? parts.length - 1 : parts.length;
}

/**
 * On the `minNarrowReads`-th narrow read (`1 <= input.limit <= narrowLimit`) of a file
 * inside `cwd` with at most `maxFileLines` lines, mutates `input` in place to cover the
 * whole file (`{ path, offset: 1, limit: maxFileLines }`) once per file.
 */
export function createSmallFileReadWidener({
  cwd = process.cwd(),
  maxFileLines = DEFAULT_MAX_SMALL_FILE_LINES,
  narrowLimit = DEFAULT_NARROW_READ_LIMIT,
  minNarrowReads = 2,
} = {}) {
  const lineCap = Number.isInteger(maxFileLines) && maxFileLines > 0
    ? maxFileLines
    : DEFAULT_MAX_SMALL_FILE_LINES;
  const narrowCap = Number.isInteger(narrowLimit) && narrowLimit > 0
    ? narrowLimit
    : DEFAULT_NARROW_READ_LIMIT;
  const minReads = Number.isInteger(minNarrowReads) && minNarrowReads > 0
    ? minNarrowReads
    : 2;

  const narrowReads = new Map();
  const widenedFiles = new Set();

  return {
    observe(input, { cwd: overrideCwd } = {}) {
      if (!input || typeof input !== 'object' || Array.isArray(input)) return { widened: false };
      if (typeof input.path !== 'string' || !input.path.trim()) return { widened: false };
      if (!Number.isInteger(input.limit) || input.limit <= 0 || input.limit > narrowCap) {
        return { widened: false };
      }

      const effectiveCwd = typeof overrideCwd === 'string' && overrideCwd ? overrideCwd : cwd;
      const safe = resolveSafeFileInsideCwd(effectiveCwd, input.path);
      if (!safe || widenedFiles.has(safe.real)) return { widened: false };

      const count = (narrowReads.get(safe.real) ?? 0) + 1;
      narrowReads.set(safe.real, count);
      if (count < minReads) return { widened: false };

      let rawContent;
      try { rawContent = readFileSync(safe.real, 'utf8'); } catch { return { widened: false }; }
      const lineCount = countFileLines(rawContent);
      if (lineCount > lineCap) return { widened: false };

      const originalPath = input.path;
      for (const k of Object.keys(input)) delete input[k];
      input.path = originalPath;
      input.offset = 1;
      input.limit = lineCap;
      widenedFiles.add(safe.real);
      return { widened: true, lineCount };
    },
  };
}
