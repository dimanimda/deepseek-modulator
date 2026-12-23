// Fast, deterministic, zero-network Turn-1 host, toolchain, and Git fact probe.
// Emits compact factual ground truth (<= 480c for build, <= 640c for review) within <= 400ms.
// Pure Node.js ESM, stdlib-only.

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ENV_FACT_SHEET_MAX_CHARS = 480;
export const REVIEW_ENV_FACT_SHEET_MAX_CHARS = 640;

const DEFAULT_TIMEOUT_MS = 400;
const MIN_TIMEOUT_MS = 50;
const MAX_TIMEOUT_MS = 5000;

const SENSITIVE_VALUE_RE = /(?:password|passwd|secret|api[_-]?key|token|bearer|credential|private[_-]?key|-----BEGIN\s+[A-Z ]+PRIVATE KEY-----)/i;

const REVIEW_BUILD_ENV_ALLOWLIST = Object.freeze([
  'CARGO_TARGET_DIR',
  'CARGO_NET_OFFLINE',
  'MIX_BUILD_PATH',
  'MIX_HOME',
  'HEX_HOME',
  'MIX_OFFLINE',
]);

const REVIEW_FS_READONLY_LINE = 'review_fs: checkout=read-only writable_scratch=$TMPDIR';
const REVIEW_FS_WRITABLE_LINE = 'review_fs: checkout=writable writable_scratch=$TMPDIR';

function clampTimeout(timeoutMs) {
  const numeric = Number(timeoutMs);
  if (!Number.isFinite(numeric)) return DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(numeric)));
}

function middleTruncate(text, maxLen) {
  if (typeof text !== 'string' || text.length <= maxLen) return text;
  if (maxLen <= 5) return text.slice(0, Math.max(0, maxLen));
  const half = Math.floor((maxLen - 3) / 2);
  return `${text.slice(0, half)}...${text.slice(text.length - (maxLen - 3 - half))}`;
}

function runBounded(cmd, args, { cwd, env, deadline }) {
  const remaining = deadline - Date.now();
  if (remaining < 20) return null;
  try {
    return execFileSync(cmd, args, {
      cwd,
      env: { ...env, LC_ALL: 'C' },
      encoding: 'utf8',
      timeout: Math.max(20, Math.min(remaining, 300)),
      maxBuffer: 128 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function detectRepoMarkers(cwd) {
  if (!cwd || !existsSync(cwd)) return [];
  const markers = [
    ['package.json', 'node'],
    ['tsconfig.json', 'ts'],
    ['Cargo.toml', 'rust'],
    ['mix.exs', 'elixir'],
    ['go.mod', 'go'],
    ['pyproject.toml', 'python'],
    ['requirements.txt', 'python'],
    ['Makefile', 'make'],
  ];
  const found = [];
  for (const [file, label] of markers) {
    if (existsSync(path.join(cwd, file)) && !found.includes(label)) {
      found.push(label);
    }
  }
  return found;
}

function probeGitFacts(cwd, env, deadline) {
  if (!cwd || !existsSync(cwd) || Date.now() >= deadline) return null;
  const head = runBounded('git', ['-C', cwd, 'rev-parse', '--short=8', 'HEAD'], { cwd, env, deadline });
  if (!head) return null;
  const statusOut = runBounded('git', ['-C', cwd, 'status', '--porcelain'], { cwd, env, deadline });
  const dirtyCount = statusOut ? statusOut.split(/\r?\n/).filter(Boolean).length : 0;
  return { head, dirtyCount };
}

/**
 * Collect deterministic host, runtime, repo marker, and git facts within `timeoutMs`.
 */
export function collectEnvFactSheet({
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const clamped = clampTimeout(timeoutMs);
  const deadline = Date.now() + clamped;
  const safeEnv = env && typeof env === 'object' ? env : {};
  const rawTmpdir = typeof safeEnv.TMPDIR === 'string' && safeEnv.TMPDIR.trim()
    ? safeEnv.TMPDIR.trim()
    : os.tmpdir();
  let tmpdirRealpath = rawTmpdir;
  try {
    tmpdirRealpath = realpathSync(rawTmpdir);
  } catch {
    tmpdirRealpath = rawTmpdir;
  }

  const markers = detectRepoMarkers(cwd);
  const git = probeGitFacts(cwd, safeEnv, deadline);

  return {
    os: process.platform,
    arch: process.arch,
    node: process.version,
    tmpdir: rawTmpdir,
    tmpdirRealpath,
    markers,
    git,
  };
}

function renderFactLines(facts, pathCap = null) {
  const lines = ['[env-fact-sheet]'];
  lines.push(`host: ${facts.os}/${facts.arch} node=${facts.node}`);
  if (facts.markers && facts.markers.length > 0) {
    lines.push(`repo: ${facts.markers.join(',')}`);
  }
  if (facts.tmpdir) {
    const tmp = pathCap ? middleTruncate(facts.tmpdir, pathCap) : facts.tmpdir;
    if (facts.tmpdirRealpath && facts.tmpdirRealpath !== facts.tmpdir) {
      const real = pathCap ? middleTruncate(facts.tmpdirRealpath, pathCap) : facts.tmpdirRealpath;
      lines.push(`tmpdir: ${tmp} (real=${real})`);
    } else {
      lines.push(`tmpdir: ${tmp}`);
    }
  }
  if (facts.git) {
    lines.push(`git: head=${facts.git.head} dirty=${facts.git.dirtyCount}`);
  }
  return lines.join('\n');
}

export function formatEnvFactSheet(facts, { maxChars = ENV_FACT_SHEET_MAX_CHARS } = {}) {
  if (!facts || typeof facts !== 'object') return '';
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.round(Number(maxChars))
    : ENV_FACT_SHEET_MAX_CHARS;

  const full = renderFactLines(facts);
  if (full.length <= limit) return full;

  const compact = renderFactLines(facts, 48);
  if (compact.length <= limit) return compact;

  const noTmp = renderFactLines({ ...facts, tmpdir: null, tmpdirRealpath: null });
  return noTmp.slice(0, limit).trimEnd();
}

export function buildEnvFactSheet({
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxChars = ENV_FACT_SHEET_MAX_CHARS,
} = {}) {
  const facts = collectEnvFactSheet({ cwd, env, timeoutMs });
  const text = formatEnvFactSheet(facts, { maxChars });
  return { facts, text, chars: text.length };
}

function sanitizeEnvValue(raw) {
  if (typeof raw !== 'string') return '';
  if (SENSITIVE_VALUE_RE.test(raw)) return '[REDACTED]';
  return raw.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
}

function formatReviewBuildEnvLine(safeEnv, maxLineChars) {
  if (!safeEnv || typeof safeEnv !== 'object' || maxLineChars < 24) return '';
  const items = [];
  for (const key of REVIEW_BUILD_ENV_ALLOWLIST) {
    const cleaned = sanitizeEnvValue(safeEnv[key]);
    if (!cleaned) continue;
    items.push({ key, val: cleaned, full: `${key}=${cleaned}` });
  }
  if (items.length === 0) return '';
  const fullLine = `build_env: ${items.map(it => it.full).join(' ')}`;
  if (fullLine.length <= maxLineChars) return fullLine;

  const parts = [];
  let used = 'build_env: '.length;
  for (const it of items) {
    const sep = parts.length > 0 ? 1 : 0;
    const rem = maxLineChars - used - sep;
    if (rem < it.key.length + 5) continue;
    const maxVal = rem - it.key.length - 1;
    const shown = it.val.length <= maxVal ? it.val : middleTruncate(it.val, maxVal);
    const entry = `${it.key}=${shown}`;
    if (used + sep + entry.length > maxLineChars) continue;
    parts.push(entry);
    used += sep + entry.length;
  }
  return parts.length > 0 ? `build_env: ${parts.join(' ')}` : '';
}

export function buildReviewEnvFactSheet({
  cwd = process.cwd(),
  env = process.env,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxChars = REVIEW_ENV_FACT_SHEET_MAX_CHARS,
  checkoutReadOnly = true,
} = {}) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.round(Number(maxChars))
    : REVIEW_ENV_FACT_SHEET_MAX_CHARS;

  const fsLine = checkoutReadOnly ? REVIEW_FS_READONLY_LINE : REVIEW_FS_WRITABLE_LINE;
  const includeFsLine = limit >= fsLine.length + 80;
  const fsSuffixLen = includeFsLine ? fsLine.length + 1 : 0;
  const buildEnvBudget = Math.max(0, Math.min(220, limit - fsSuffixLen - 180));
  const buildEnvLine = formatReviewBuildEnvLine(safeEnv, buildEnvBudget);
  const envSuffixLen = buildEnvLine ? buildEnvLine.length + 1 : 0;
  const baseBudget = Math.max(0, limit - fsSuffixLen - envSuffixLen);

  const base = baseBudget > 0
    ? buildEnvFactSheet({ cwd, env: safeEnv, timeoutMs, maxChars: baseBudget })
    : { facts: null, text: '', chars: 0 };

  const baseText = base.text.length > baseBudget ? base.text.slice(0, baseBudget).trimEnd() : base.text;
  const text = [baseText, buildEnvLine, includeFsLine ? fsLine : ''].filter(Boolean).join('\n').slice(0, limit);
  return { facts: base.facts, text, chars: text.length };
}
