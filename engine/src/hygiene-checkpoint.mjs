// Pre-commit hygiene inspection, non-mutating green checkpoint snapshots,
// stuck repair pivot detection, and build verification trackers.
// Pure Node.js ESM, stdlib-only, zero PathGuided coupling.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  isBlackboxVerificationCommand,
  isGitDiffInspectionCommand,
  isMutantVerificationCommand,
  isProductionCodePath,
  isTestBashCommand,
  isTestFilePath,
  normalizeGuardPath,
} from './habit-guards.mjs';

const JS_SYNTAX_EXT_RE = /\.(?:mjs|js|cjs)$/i;
const DIFF_CHECK_LINE_RE = /(?:^[^:\n]+:\d+:|leftover conflict marker|trailing whitespace|new blank line at EOF|indent with spaces)/i;
const WARNING_SUPPRESSION_RE = /#\[allow\(|eslint-disable\b|@ts-ignore\b|@ts-expect-error\b/;
const STRAY_ROOT_TMP_SCRIPT_RE = /^(?:tmp_|scratch_).*\.(?:py|mjs|js|sh|txt)$/i;

export const DEFAULT_SNAPSHOT_EXCLUDE_DIRS = Object.freeze([
  '.git',
  'node_modules',
  'target',
  '_build',
  'deps',
  'dist',
  '.cache',
]);

function runSyncSafe(file, args, { cwd, timeoutMs = 1500, env = process.env } = {}) {
  try {
    const stdout = execFileSync(file, args, {
      cwd,
      timeout: Math.max(50, Math.ceil(timeoutMs)),
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      env: { ...env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stdout: String(stdout || ''), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      status: typeof err?.status === 'number' ? err.status : null,
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || ''),
    };
  }
}

function isGitRepo(cwd, timeoutMs = 1000) {
  const res = runSyncSafe('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'], { cwd, timeoutMs });
  return res.ok && res.stdout.trim() === 'true';
}

function validBase(sha) {
  return typeof sha === 'string' && /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
}

// --- Changed line measurement --------------------------------------------------------

export function measureChangedLines({ cwd, baseSha = null, timeoutMs = 1500 } = {}) {
  if (!cwd || typeof cwd !== 'string' || !existsSync(cwd)) return { lines: 0, files: [] };
  const base = validBase(baseSha) ?? 'HEAD';
  const res = runSyncSafe('git', ['-C', cwd, 'diff', '--numstat', base, '--'], { cwd, timeoutMs });
  if (!res.ok) return { lines: 0, files: [] };
  let lines = 0;
  const files = [];
  for (const row of res.stdout.split(/\r?\n/)) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(row);
    if (!m) continue;
    if (m[1] !== '-') lines += Number(m[1]);
    if (m[2] !== '-') lines += Number(m[2]);
    files.push(m[3]);
  }
  return { lines, files };
}

// --- Pre-commit hygiene inspection ---------------------------------------------------

function parseDiffCheckOutput(rawOutput, scope) {
  const lines = String(rawOutput || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const matched = lines.filter(l => DIFF_CHECK_LINE_RE.test(l));
  return matched.slice(0, 12).map(line => {
    const fileMatch = /^([^:\s][^:]*):\d+:\s*(.*)$/.exec(line);
    const isConflict = /conflict marker/i.test(line);
    return {
      kind: isConflict ? 'conflict_marker' : 'diff_check',
      scope,
      ...(fileMatch ? { file: fileMatch[1] } : {}),
      detail: line,
    };
  });
}

function detectAddedWarningSuppressions(cwd, runGit, afterCommit) {
  const issues = [];
  const seen = new Set();
  const revSets = afterCommit ? [['HEAD~1', 'HEAD'], []] : [['--cached'], []];
  for (const revs of revSets) {
    const res = runGit(['diff', '--unified=0', '--no-color', ...revs, '--']);
    if (!res.ok || !res.stdout) continue;
    let currentFile = null;
    for (const line of res.stdout.split(/\r?\n/)) {
      if (line.startsWith('+++ b/')) {
        currentFile = normalizeGuardPath(line.slice('+++ b/'.length));
        continue;
      }
      if (line.startsWith('+++ ')) {
        currentFile = null;
        continue;
      }
      if (!currentFile || !isProductionCodePath(currentFile)) continue;
      if (!line.startsWith('+') || line.startsWith('+++')) continue;
      const match = WARNING_SUPPRESSION_RE.exec(line.slice(1));
      if (!match) continue;
      const key = `${currentFile}:${match[0]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      issues.push({
        kind: 'warning_suppression',
        file: currentFile,
        detail: `Newly added warning suppression (${match[0]}) — fix the underlying warning instead of suppressing it`,
      });
      if (issues.length >= 8) return issues;
    }
  }
  return issues;
}

function detectStrayUntrackedArtifacts(cwd, untrackedFiles) {
  const issues = [];
  for (const rel of untrackedFiles) {
    const normalized = normalizeGuardPath(rel);
    if (!normalized) continue;
    const base = basename(normalized);
    if (/\.(?:tmp|orig|rej)$/i.test(base)) {
      issues.push({ kind: 'stray_artifact', file: normalized, detail: `Untracked temporary/patch artifact ${normalized}` });
    } else if (base === 'check_worker.py') {
      issues.push({ kind: 'stray_artifact', file: normalized, detail: `Untracked harness script ${normalized} inside checkout` });
    } else if (!normalized.includes('/') && STRAY_ROOT_TMP_SCRIPT_RE.test(base)) {
      issues.push({ kind: 'stray_artifact', file: normalized, detail: `Untracked temporary script ${normalized} in checkout root` });
    }
  }
  return issues;
}

function firstSyntaxErrorLine(stderr, stdout) {
  const combined = `${stderr || ''}\n${stdout || ''}`.trim();
  if (!combined) return 'Syntax check failed';
  const lines = combined.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  return lines.find(l => /SyntaxError|Unexpected|Invalid/i.test(l)) || lines[0];
}

/**
 * Inspects workspace hygiene: JS syntax, `git diff --check`, newly added warning
 * suppressions, stray temporary files, and post-commit dirty working tree.
 */
export function inspectPreCommitHygiene({
  cwd,
  changedFiles = [],
  afterCommit = false,
  checkSyntax = true,
  checkGitDiff = true,
  checkWarningSuppressions = true,
  checkStrayArtifacts = true,
  checkPostCommitDirty = true,
  timeoutMs = 2000,
} = {}) {
  if (!cwd || typeof cwd !== 'string' || !existsSync(cwd)) {
    return { ok: true, issues: [] };
  }
  const issues = [];
  const inGit = isGitRepo(cwd, Math.min(timeoutMs, 1000));
  const runGit = args => runSyncSafe('git', ['-C', cwd, ...args], { cwd, timeoutMs });

  const candidateFiles = new Set((Array.isArray(changedFiles) ? changedFiles : []).map(f => normalizeGuardPath(f, cwd)).filter(Boolean));
  const untracked = [];

  if (inGit) {
    const revArgs = afterCommit ? [['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', 'HEAD'], ['diff', '--name-only', '-z', '--']] : [['diff', '--name-only', '-z', '--cached', '--'], ['diff', '--name-only', '-z', '--']];
    for (const args of revArgs) {
      const res = runGit(args);
      if (res.ok) {
        for (const name of res.stdout.split('\0')) {
          if (name) candidateFiles.add(normalizeGuardPath(name));
        }
      }
    }
    const others = runGit(['ls-files', '--others', '--exclude-standard', '-z']);
    if (others.ok) {
      for (const p of others.stdout.split('\0')) {
        if (p) {
          const clean = normalizeGuardPath(p);
          if (clean) {
            untracked.push(clean);
            candidateFiles.add(clean);
          }
        }
      }
    }
  }

  // 1. JS syntax check on changed/untracked JS files
  if (checkSyntax) {
    let checked = 0;
    for (const rel of candidateFiles) {
      if (checked >= 20) break;
      if (!JS_SYNTAX_EXT_RE.test(rel)) continue;
      const abs = resolve(cwd, rel);
      if (!existsSync(abs)) continue;
      try {
        if (!lstatSync(abs).isFile()) continue;
      } catch {
        continue;
      }
      checked += 1;
      const res = runSyncSafe(process.execPath, ['--check', abs], { cwd, timeoutMs: 1200, env: {} });
      if (!res.ok) {
        issues.push({
          kind: 'syntax_error',
          file: rel,
          detail: firstSyntaxErrorLine(res.stderr, res.stdout),
        });
      }
    }
  }

  if (inGit) {
    // 2. git diff --check
    if (checkGitDiff) {
      for (const [scope, args] of [['unstaged', ['diff', '--check', '--']], ['staged', ['diff', '--cached', '--check', '--']]]) {
        const res = runGit(args);
        if (!res.ok || res.stdout.trim()) {
          issues.push(...parseDiffCheckOutput(res.stdout || res.stderr, scope));
        }
      }
      if (afterCommit) {
        const res = runGit(['diff', '--check', 'HEAD~1', 'HEAD', '--']);
        if (!res.ok && res.stdout.trim()) {
          issues.push(...parseDiffCheckOutput(res.stdout, 'last_commit'));
        }
      }
    }

    // 3. Newly added warning suppressions
    if (checkWarningSuppressions) {
      issues.push(...detectAddedWarningSuppressions(cwd, runGit, afterCommit));
    }

    // 4. Stray untracked artifacts
    if (checkStrayArtifacts && untracked.length > 0) {
      issues.push(...detectStrayUntrackedArtifacts(cwd, untracked));
    }

    // 5. Dirty working tree check (post-commit or completion)
    if (checkPostCommitDirty) {
      const status = runGit(['status', '--porcelain']);
      if (status.ok && status.stdout.trim()) {
        const dirtyLines = status.stdout.split(/\r?\n/).filter(Boolean);
        const preview = dirtyLines.slice(0, 4).map(l => l.trim()).join(', ');
        issues.push({
          kind: 'dirty_tree',
          detail: `Working tree has ${dirtyLines.length} uncommitted change(s): ${preview}${dirtyLines.length > 4 ? `, +${dirtyLines.length - 4} more` : ''}`,
        });
      }
    }
  }

  return { ok: issues.length === 0, issues };
}

export function compactHygieneSummary(issues, maxChars = 900) {
  if (!Array.isArray(issues) || issues.length === 0) return '';
  const shown = issues.slice(0, 5).map(i => (i.file ? `${i.file}: ${i.detail}` : i.detail));
  const extra = issues.length > 5 ? `; +${issues.length - 5} more` : '';
  const full = `${issues.length} issue(s): ${shown.join('; ')}${extra}`;
  return full.length <= maxChars ? full : `${full.slice(0, maxChars - 3)}...`;
}

// --- Non-mutating working tree snapshot (git write-tree or digest fallback) ----------

function buildExcludePathspecs(excludeDirs) {
  const specs = [];
  for (const raw of Array.isArray(excludeDirs) ? excludeDirs : DEFAULT_SNAPSHOT_EXCLUDE_DIRS) {
    if (typeof raw !== 'string') continue;
    const clean = raw.trim().replace(/^\/+|\/+$/g, '');
    if (!clean || clean === '.' || clean === '..' || clean === '.git') continue;
    specs.push(`:(exclude)${clean}`);
    specs.push(`:(glob,exclude)**/${clean}`);
    specs.push(`:(glob,exclude)**/${clean}/**`);
  }
  return specs;
}

function captureLightweightTreeDigest(cwd, excludeDirs = DEFAULT_SNAPSHOT_EXCLUDE_DIRS) {
  const skip = new Set(excludeDirs);
  const hash = createHash('sha256');
  const walk = (absDir, relPrefix, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (skip.has(ent.name) || ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = join(absDir, ent.name);
      if (ent.isDirectory()) {
        walk(abs, rel, depth + 1);
      } else if (ent.isFile()) {
        try {
          const st = statSync(abs);
          if (st.size > 2 * 1024 * 1024) {
            hash.update(`${rel}\0size:${st.size}\0mtime:${st.mtimeMs}\n`);
          } else {
            hash.update(`${rel}\0`);
            hash.update(readFileSync(abs));
            hash.update('\n');
          }
        } catch { /* ignore unreadable */ }
      }
    }
  };
  walk(cwd, '', 0);
  return { treeSha: hash.digest('hex').slice(0, 40), kind: 'digest' };
}

/**
 * Captures a non-mutating snapshot hash of `cwd`:
 * - Inside a git repo: uses a disposable temp `GIT_INDEX_FILE` + `git add -A` + `git write-tree`
 *   (zero mutation of live `.git/index`, `HEAD`, or working tree).
 * - Outside a git repo: falls back to a deterministic SHA-256 tree digest.
 */
export function captureWorkingTreeSnapshot({
  cwd,
  excludeDirs = DEFAULT_SNAPSHOT_EXCLUDE_DIRS,
  timeoutMs = 2000,
} = {}) {
  if (!cwd || typeof cwd !== 'string' || !existsSync(cwd)) return null;
  let realCwd;
  try { realCwd = realpathSync(cwd); } catch { return null; }

  if (!isGitRepo(realCwd, Math.min(timeoutMs, 800))) {
    return captureLightweightTreeDigest(realCwd, excludeDirs);
  }

  let tempDir = null;
  try {
    const idxRes = runSyncSafe('git', ['-C', realCwd, 'rev-parse', '--git-path', 'index'], { cwd: realCwd, timeoutMs });
    const liveIndexPath = idxRes.ok && idxRes.stdout.trim()
      ? (isAbsolute(idxRes.stdout.trim()) ? idxRes.stdout.trim() : resolve(realCwd, idxRes.stdout.trim()))
      : null;

    tempDir = mkdtempSync(join(tmpdir(), 'pi-mod-tree-'));
    const tempIndex = join(tempDir, 'index');
    if (liveIndexPath && existsSync(liveIndexPath)) {
      copyFileSync(liveIndexPath, tempIndex);
    }

    const gitEnv = { ...process.env, GIT_INDEX_FILE: tempIndex };
    const excludeSpecs = buildExcludePathspecs(excludeDirs);
    const addRes = runSyncSafe('git', ['-C', realCwd, 'add', '-A', '--', '.', ...excludeSpecs], {
      cwd: realCwd,
      timeoutMs,
      env: gitEnv,
    });
    if (!addRes.ok) return captureLightweightTreeDigest(realCwd, excludeDirs);

    const writeRes = runSyncSafe('git', ['-C', realCwd, 'write-tree'], {
      cwd: realCwd,
      timeoutMs,
      env: gitEnv,
    });
    const sha = writeRes.stdout.trim();
    if (!writeRes.ok || !/^[0-9a-f]{40,64}$/i.test(sha)) {
      return captureLightweightTreeDigest(realCwd, excludeDirs);
    }
    return { treeSha: sha, kind: 'git-tree' };
  } catch {
    return captureLightweightTreeDigest(realCwd, excludeDirs);
  } finally {
    if (tempDir) {
      try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

// --- Green checkpoint tracker --------------------------------------------------------

const FAIL_MARKER_RE = /\b(?:FAIL|FAILED|error\[E\d+\]|error TS\d+|AssertionError|TypeError|ReferenceError|SyntaxError)\b|^not ok \d+/m;

export function createGreenCheckpointTracker({ cwd = '', minRegressedCycles = 2 } = {}) {
  let greenTreeSha = null;
  let greenKind = null;
  let greenTurn = 0;
  let regressedCycles = 0;
  let currentlyRegressed = false;
  let editedSinceLastTest = false;
  let testPassedAfterLastEdit = 0;

  function diffStatFromGreen() {
    if (!cwd || !greenTreeSha || greenKind !== 'git-tree') return '(working tree changed since last green)';
    const res = runSyncSafe('git', ['-C', cwd, 'diff', '--stat', greenTreeSha], { cwd, timeoutMs: 1200 });
    return res.ok && res.stdout.trim() ? res.stdout.trim().slice(0, 500) : '(working tree changed since last green)';
  }

  return {
    state() {
      return {
        greenTreeSha,
        greenTurn,
        regressedCycles,
        currentlyRegressed,
        testPassedAfterLastEdit,
      };
    },

    observeToolResult({ toolName, input = {}, text = '', isError = false, turn = 0 } = {}) {
      const norm = toolName === 'exec_command' ? 'bash' : toolName;
      if (!isError && (norm === 'edit' || norm === 'write' || norm === 'apply_patch')) {
        editedSinceLastTest = true;
        testPassedAfterLastEdit = 0;
        return { kind: 'edit' };
      }

      if (norm !== 'bash') return { kind: 'noop' };
      const cmd = String(input?.command ?? input?.cmd ?? '');
      if (!isTestBashCommand(cmd)) return { kind: 'noop' };

      const failed = isError || FAIL_MARKER_RE.test(text);
      if (!failed) {
        editedSinceLastTest = false;
        currentlyRegressed = false;
        regressedCycles = 0;
        testPassedAfterLastEdit += 1;
        const snap = captureWorkingTreeSnapshot({ cwd });
        if (snap?.treeSha) {
          greenTreeSha = snap.treeSha;
          greenKind = snap.kind;
          greenTurn = turn;
        }
        return { kind: 'green', greenTreeSha, greenTurn };
      }

      // Failing test run
      const hadEdit = editedSinceLastTest;
      editedSinceLastTest = false;
      if (greenTreeSha && hadEdit) {
        currentlyRegressed = true;
        regressedCycles += 1;
        if (regressedCycles >= minRegressedCycles) {
          return {
            kind: 'regressed_nudge',
            greenTreeSha,
            greenTurn,
            regressedCycles,
            diffStat: diffStatFromGreen(),
          };
        }
        return { kind: 'regressed', greenTreeSha, greenTurn, regressedCycles };
      }
      if (greenTreeSha && currentlyRegressed) {
        regressedCycles += 1;
        if (regressedCycles >= minRegressedCycles) {
          return {
            kind: 'regressed_nudge',
            greenTreeSha,
            greenTurn,
            regressedCycles,
            diffStat: diffStatFromGreen(),
          };
        }
      }
      return { kind: 'red' };
    },

    checkCompletion() {
      if (!currentlyRegressed || !greenTreeSha) return null;
      return {
        greenTreeSha,
        greenTurn,
        regressedCycles,
        diffStat: diffStatFromGreen(),
      };
    },
  };
}

// --- Stuck repair pivot tracker ------------------------------------------------------

export function normalizeFailureSignature(rawText) {
  const text = String(rawText ?? '');
  if (!text.trim()) return null;
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const errLine = lines.find(l => /(?:AssertionError|TypeError|ReferenceError|SyntaxError|error\[E\d+\]|error TS\d+|FAIL\b|^not ok \d+|panicked at)/i.test(l))
    ?? lines.find(l => /error:|failed/i.test(l))
    ?? lines[0];
  if (!errLine) return null;
  return errLine
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<ts>')
    .replace(/(?<![\w.-])\/(?:[A-Za-z0-9_.@+-]+\/)+[A-Za-z0-9_.@+-]*/g, '<path>')
    .replace(/:\d+(?::\d+)?/g, ':<line>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/g, '<dur>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

export function createStuckRepairTracker({ minIdenticalCycles = 3 } = {}) {
  let lastSig = null;
  let identicalCycles = 0;
  const editedSinceLastTest = new Set();
  const recentEdited = new Set();

  return {
    observeToolResult({ toolName, input = {}, text = '', isError = false } = {}) {
      const norm = toolName === 'exec_command' ? 'bash' : toolName;
      if (!isError && (norm === 'edit' || norm === 'write' || norm === 'apply_patch')) {
        const p = normalizeGuardPath(input?.path ?? input?.file_path ?? '');
        if (p) editedSinceLastTest.add(p);
        return null;
      }
      if (norm !== 'bash') return null;
      const cmd = String(input?.command ?? input?.cmd ?? '');
      if (!isTestBashCommand(cmd)) return null;

      const failed = isError || FAIL_MARKER_RE.test(text);
      if (!failed) {
        lastSig = null;
        identicalCycles = 0;
        editedSinceLastTest.clear();
        recentEdited.clear();
        return null;
      }

      const hadEdit = editedSinceLastTest.size > 0;
      const editedNow = [...editedSinceLastTest];
      editedSinceLastTest.clear();

      const sig = normalizeFailureSignature(text);
      if (!sig || sig !== lastSig) {
        lastSig = sig;
        identicalCycles = hadEdit ? 1 : 0;
        recentEdited.clear();
        for (const f of editedNow) recentEdited.add(f);
        return null;
      }
      if (!hadEdit) return null;
      identicalCycles += 1;
      for (const f of editedNow) recentEdited.add(f);

      if (identicalCycles >= minIdenticalCycles) {
        return {
          cycles: identicalCycles,
          errorSignature: sig,
          editedFiles: recentEdited.size > 0 ? [...recentEdited].slice(0, 4).join(', ') : 'the same files',
        };
      }
      return null;
    },
  };
}

// --- Cold diff audit & verification gate tracker -------------------------------------

export function createBuildVerificationTracker({ cwd = '', baseSha = null } = {}) {
  const modifiedFiles = new Set();
  const touchedTestFiles = new Set();
  const touchedProdFiles = new Set();
  let sawDiffAfterEdit = false;
  let sawBlackboxAfterEdit = false;
  let sawMutantAfterEdit = false;
  let sawGreenTestAfterEdit = false;
  let sawColdDiffNudge = false;

  return {
    state() {
      return {
        modifiedFiles: [...modifiedFiles],
        touchedTestFiles: [...touchedTestFiles],
        touchedProdFiles: [...touchedProdFiles],
        sawDiffAfterEdit,
        sawBlackboxAfterEdit,
        sawMutantAfterEdit,
        sawGreenTestAfterEdit,
      };
    },

    observeToolResult({ toolName, input = {}, text = '', isError = false } = {}) {
      const norm = toolName === 'exec_command' ? 'bash' : toolName;
      if (!isError && (norm === 'edit' || norm === 'write' || norm === 'apply_patch')) {
        const p = normalizeGuardPath(input?.path ?? input?.file_path ?? '', cwd);
        if (p) {
          modifiedFiles.add(p);
          if (isTestFilePath(p)) touchedTestFiles.add(p);
          else if (isProductionCodePath(p)) touchedProdFiles.add(p);
        }
        sawDiffAfterEdit = false;
        sawBlackboxAfterEdit = false;
        sawMutantAfterEdit = false;
        sawGreenTestAfterEdit = false;
        return { firstGreenColdDiff: false };
      }

      if (norm !== 'bash' || isError) return { firstGreenColdDiff: false };
      const cmd = String(input?.command ?? input?.cmd ?? '');

      if (isGitDiffInspectionCommand(cmd)) {
        sawDiffAfterEdit = true;
      }
      if (isBlackboxVerificationCommand(cmd)) {
        sawBlackboxAfterEdit = true;
      }
      if (isMutantVerificationCommand(cmd)) {
        sawMutantAfterEdit = true;
      }
      if (isTestBashCommand(cmd) && !FAIL_MARKER_RE.test(text)) {
        const wasFirstGreen = !sawGreenTestAfterEdit;
        sawGreenTestAfterEdit = true;
        if (wasFirstGreen && !sawDiffAfterEdit && !sawColdDiffNudge && modifiedFiles.size > 0) {
          sawColdDiffNudge = true;
          return { firstGreenColdDiff: true };
        }
      }
      return { firstGreenColdDiff: false };
    },

    measureDiff() {
      return measureChangedLines({ cwd, baseSha });
    },
  };
}
