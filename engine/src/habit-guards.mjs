// Self-contained shell parsing, checkout-relative inventory, traversal safety,
// and mid-session reactive habit guards (zero PathGuided or Pi dependencies).
// Pure Node.js ESM, stdlib-only.

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';

export const SHELL_PATCH_GUARD_TEXT =
  '[tool-guard] Shell heredoc/script file mutation detected. Do NOT write or patch repository source/test files through bash (cat >, python3 <<, sed -i, perl -i); use the built-in edit({ path, edits: [{ oldText, newText }] }) or write({ path, content }) tool directly for your next change.';

export const EDIT_ANCHOR_GUARD_TEXT =
  '[edit-anchor] Before retrying edit, verify every edits[i].oldText copies verbatim characters and whitespace from the current file and includes 3+ unique surrounding lines so each oldText matches exactly once — read the exact target line range first if not currently in view.';

const ENOENT_RE = /\bENOENT\b|No such file or directory|cannot access/i;
const EDIT_NO_MATCH_RE = /Could not find|Found \d+ occurrences|overlap|must be unique|invalid/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[A-Za-z0-9]+$|_test\.(?:go|rs|exs|py|mjs|js|ts|cjs)$|(?:^|\/)test_[^/]+\.py$/i;
const PROD_CODE_EXT_RE = /\.(?:mjs|cjs|js|ts|tsx|jsx|rs|ex|exs|py|go|rb|java|kt|c|cc|cpp|h|hpp|cs|php|swift|zig|svelte|vue)$/i;

const LOOKUP_TOOLS = new Set(['read', 'ls', 'find', 'grep']);
const SHELL_LEAD_KEYWORDS = new Set(['then', 'do', 'else', 'elif', '!', '{']);
const SHELL_WRAPPERS = new Set(['command', 'exec', 'time', 'nohup', 'setsid', 'nice', 'ionice', 'stdbuf', 'sudo']);
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '_build',
  'deps',
  'target',
  'dist',
  'build',
  'coverage',
  '.next',
  '.cache',
  '__pycache__',
]);

const SOURCE_EXT = '(?:mjs|cjs|js|ts|tsx|jsx|rs|ex|exs|py|go|html|css|json|toml|md)';
const INLINE_SHELL_PATCH_RE = new RegExp([
  String.raw`\bsed\s+-[a-zA-Z]*i\b`,
  String.raw`\bperl\s+-[a-zA-Z]*i\b`,
  String.raw`\bruby\s+-[a-zA-Z]*i\b`,
  String.raw`(?:python3?|node)\s+(?:-[ce]|(?:-\s+)?<<)[\s\S]*(?:writeFileSync|writeFile|write_text|writelines|open\s*\([^)]*['"][wa])`,
  String.raw`\bcat\s+<<[^\n]+>\s*(?!\/dev\/null|\/tmp\/)[^\s;&|]+\.${SOURCE_EXT}\b`,
  String.raw`\bcat\s+>\s*(?!\/dev\/null|\/tmp\/)[^\s;&|]+\.${SOURCE_EXT}\s+<<`,
  String.raw`\btee\s+(?:-a\s+)?(?!\/dev\/null|\/tmp\/)[^\s;&|]+\.${SOURCE_EXT}\b`,
].join('|'));

const UNIT_TEST_CMD_RE = /^(?:node\s+(?:[^\n;&|]*--test\b|[^\n;&|]*\.(?:test|spec)\.[A-Za-z0-9]+(?:\s|$))|npm\s+(?:run\s+)?test(?:\s|$)|pnpm\s+(?:run\s+)?test(?:\s|$)|yarn\s+(?:run\s+)?test(?:\s|$)|bun\s+test(?:\s|$)|vitest(?:\s|$)|jest(?:\s|$)|pytest(?:\s|$)|python3?\s+-m\s+(?:pytest|unittest)(?:\s|$)|cargo\s+test(?:\s|$)|mix\s+test(?:\s|$)|go\s+test(?:\s|$)|rspec(?:\s|$)|make\s+test(?:\s|$))/;
const TEST_CMD_RE = /(?:^|[;&|]\s*)(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*(?:node\s+(?:[^\n;&|]*--test\b|[^\n;&|]*\.(?:test|spec)\.[a-z]+)|npm\s+(?:run\s+)?test\b|pnpm\s+(?:run\s+)?test\b|yarn\s+(?:run\s+)?test\b|bun\s+test\b|vitest\b|jest\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|cargo\s+test\b|mix\s+test\b|go\s+test\b|rspec\b|make\s+test\b))/;
const GIT_OP_RE = /(?:^|[;&|]\s*)git\s+(?:status|diff|log|show|add|commit|checkout|restore|reset|branch|rev-parse|ls-files|stash|rm)\b/;
const SETUP_CMD_RE = /(?:^|[;&|]\s*)(?:npm\s+(?:install|ci|run\s+build)\b|pnpm\s+(?:install|build)\b|yarn\s+install\b|cargo\s+(?:check|build|clippy|fmt)\b|mix\s+(?:deps\.get|compile|format)\b|pip3?\s+install\b|make\b|tsc\b|eslint\b|prettier\b)/;
const SEARCH_CMD_RE = /(?:^|[;&|]\s*)(?:rg|grep|egrep|fgrep|ag|ack|fd|find)\b/;
const READ_CMD_RE = /(?:^|[;&|]\s*)(?:cat|head|tail|nl|less|more|wc|jq|sed\s+-n|awk)\b/;
const LIST_CMD_RE = /(?:^|[;&|]\s*)(?:ls|tree|pwd|stat|file|readlink|which|env|printenv)\b/;

export const LOOKUP_BASH_KINDS = Object.freeze(new Set(['SEARCH', 'READ', 'LIST']));

// --- Path classification -------------------------------------------------------------

export function normalizeGuardPath(rawPath, cwd = '') {
  if (typeof rawPath !== 'string') return '';
  let p = rawPath.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  if (!p) return '';
  if (cwd) {
    const cleanCwd = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleanCwd && p.startsWith(`${cleanCwd}/`)) {
      p = p.slice(cleanCwd.length + 1);
    }
  }
  p = p.replace(/^(?:\.\/)+/, '');
  if (!p || p === '.') return '';
  return posix.normalize(p);
}

export function isTestFilePath(filePath) {
  const p = normalizeGuardPath(filePath);
  return Boolean(p) && TEST_FILE_RE.test(p);
}

export function isProductionCodePath(filePath) {
  const p = normalizeGuardPath(filePath);
  if (!p || TEST_FILE_RE.test(p)) return false;
  return PROD_CODE_EXT_RE.test(p);
}

// --- Shell tokenization & classification ---------------------------------------------

export function stripHeredocBodies(command) {
  const text = String(command ?? '');
  let out = '';
  let i = 0;
  const pending = [];

  const consumeBodies = () => {
    while (pending.length > 0 && i < text.length) {
      const { delimiter, stripTabs } = pending.shift();
      while (i < text.length) {
        const start = i;
        while (i < text.length && text[i] !== '\n') i += 1;
        let line = text.slice(start, i).replace(/\r$/, '');
        if (i < text.length) { i += 1; out += '\n'; }
        if (stripTabs) line = line.replace(/^\t+/, '');
        if (line === delimiter) break;
      }
    }
  };

  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') {
      out += ch;
      i += 1;
      consumeBodies();
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end + 1;
      out += text.slice(i, stop);
      i = stop;
    } else if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '\\') {
      out += text.slice(i, i + 2);
      i += 2;
    } else if (ch === '<' && text[i + 1] === '<' && text[i + 2] !== '<') {
      let j = i + 2;
      const stripTabs = text[j] === '-';
      if (stripTabs) j += 1;
      while (text[j] === ' ' || text[j] === '\t') j += 1;
      let delimiter = '';
      while (j < text.length && !/[\s;|&()<>]/.test(text[j])) {
        const c = text[j];
        if (c === "'" || c === '"') {
          const end = text.indexOf(c, j + 1);
          delimiter += text.slice(j + 1, end < 0 ? text.length : end);
          j = end < 0 ? text.length : end + 1;
        } else if (c === '\\') {
          delimiter += text[j + 1] ?? '';
          j += 2;
        } else {
          delimiter += c;
          j += 1;
        }
      }
      if (delimiter) pending.push({ delimiter, stripTabs });
      out += text.slice(i, j);
      i = j;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

export function tokenizeShell(command) {
  const text = stripHeredocBodies(command);
  const tokens = [];
  let i = 0;
  const isWordEnd = c => c === undefined || ' \t\r\n;|&()'.includes(c);

  const readRedir = start => {
    let j = start;
    if (text.startsWith('&>', j)) {
      j += 2;
      if (text[j] === '>') j += 1;
      return j;
    }
    const op = text[j];
    j += 1;
    if (op === '>' && text[j] === '>') return j + 1;
    if (op === '<' && text[j] === '<') {
      j += 1;
      return text[j] === '<' || text[j] === '-' ? j + 1 : j;
    }
    if (text[j] === '&' || (op === '<' && text[j] === '>')) {
      j += 1;
      if (text[j] === '-') return j + 1;
      while (/\d/.test(text[j] ?? '')) j += 1;
    }
    return j;
  };

  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r') { i += 1; continue; }
    if (ch === '#') { while (i < text.length && text[i] !== '\n') i += 1; continue; }
    const two = text.slice(i, i + 2);
    if (ch === '\n' || two === '&&' || two === '||' || two === '|&') {
      const value = ch === '\n' ? '\n' : two;
      tokens.push({ kind: 'op', value });
      i += value.length;
      continue;
    }
    if (two === '&>' || ch === '>' || ch === '<') {
      const end = readRedir(i);
      tokens.push({ kind: 'redir', value: text.slice(i, end) });
      i = end;
      continue;
    }
    if (';|&()'.includes(ch)) { tokens.push({ kind: 'op', value: ch }); i += 1; continue; }

    let value = '';
    let quoted = false;
    let pushedRedir = false;
    while (!isWordEnd(text[i])) {
      const c = text[i];
      if (c === '>' || c === '<') {
        if (/^\d*$/.test(value)) {
          const end = readRedir(i);
          tokens.push({ kind: 'redir', value: value + text.slice(i, end) });
          value = '';
          i = end;
          pushedRedir = true;
        }
        break;
      }
      if (c === "'") {
        quoted = true;
        const end = text.indexOf("'", i + 1);
        value += text.slice(i + 1, end < 0 ? text.length : end);
        i = end < 0 ? text.length : end + 1;
      } else if (c === '"') {
        quoted = true;
        i += 1;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === '\\' && i + 1 < text.length) { value += text[i + 1]; i += 2; }
          else { value += text[i]; i += 1; }
        }
        i += 1;
      } else if (c === '\\') {
        if (text[i + 1] !== '\n') value += text[i + 1] ?? '';
        i += 2;
      } else {
        value += c;
        i += 1;
      }
    }
    if (!pushedRedir && (value || quoted)) tokens.push({ kind: 'word', value, quoted });
  }
  return tokens;
}

export function splitCommands(tokens) {
  const commands = [[]];
  for (const tok of tokens) {
    if (tok.kind === 'op') commands.push([]);
    else commands[commands.length - 1].push(tok);
  }
  return commands.filter(cmd => cmd.length > 0);
}

export function commandAndArgs(tokens) {
  const words = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.kind === 'redir') {
      if (!/[<>]&(?:\d+|-)$/.test(tok.value) && tokens[i + 1]?.kind === 'word') i += 1;
    } else if (tok.kind === 'word') {
      words.push(tok);
    }
  }
  let idx = 0;
  const skipOptions = valueFlags => {
    while (idx < words.length && words[idx].value.startsWith('-')) {
      idx += valueFlags.has(words[idx].value) ? 2 : 1;
    }
  };
  while (idx < words.length) {
    const { value, quoted } = words[idx];
    if (quoted) break;
    if (SHELL_LEAD_KEYWORDS.has(value) || ENV_ASSIGN_RE.test(value)) { idx += 1; continue; }
    if (value === 'env') {
      idx += 1;
      while (idx < words.length && (words[idx].value.startsWith('-') || ENV_ASSIGN_RE.test(words[idx].value))) {
        idx += ['-u', '-C', '-S'].includes(words[idx].value) ? 2 : 1;
      }
      continue;
    }
    if (value === 'timeout') {
      idx += 1;
      skipOptions(new Set(['-k', '-s', '--signal', '--kill-after']));
      idx += 1;
      continue;
    }
    if (SHELL_WRAPPERS.has(value)) {
      idx += 1;
      skipOptions(new Set(['-n', '-u']));
      continue;
    }
    break;
  }
  if (idx >= words.length) return null;
  return { cmd: basename(words[idx].value), args: words.slice(idx + 1).map(w => w.value) };
}

function stripLeadingCdAndEnv(command) {
  let s = String(command ?? '').trim();
  for (let i = 0; i < 6; i += 1) {
    const next = s
      .replace(/^cd\s+(?:'[^']*'|"[^"]*"|\S+)\s*(?:&&|;)\s*/, '')
      .replace(/^env\s+/, '')
      .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, '')
      .replace(/^time(?:\s+-p)?\s+/, '')
      .replace(/^timeout\s+(?:(?:--preserve-status|--foreground|--verbose|-v)\s+|(?:--kill-after|--signal|-k|-s)(?:=|\s+)\S+\s+)*\d+(?:\.\d+)?[smhd]?\s+/, '')
      .trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

function splitShellSegments(rawCmd) {
  const cleaned = stripHeredocBodies(rawCmd);
  return cleaned
    .split(/(?:&&|\|\||;|\n)/)
    .map(s => stripLeadingCdAndEnv(s))
    .filter(Boolean);
}

export function classifyBashCommand(command) {
  const raw = String(command ?? '');
  const stripped = stripLeadingCdAndEnv(raw);
  if (INLINE_SHELL_PATCH_RE.test(raw)) return 'INLINE_SHELL_PATCH';
  if (TEST_CMD_RE.test(stripped)) return 'TEST_RUN';
  if (GIT_OP_RE.test(stripped)) return 'GIT_OP';
  if (SETUP_CMD_RE.test(stripped)) return 'SETUP';
  if (SEARCH_CMD_RE.test(stripped)) return 'SEARCH';
  if (READ_CMD_RE.test(stripped)) return 'READ';
  if (LIST_CMD_RE.test(stripped)) return 'LIST';
  return 'OTHER';
}

export function isTestBashCommand(command) {
  for (const seg of splitShellSegments(command)) {
    if (/^node\s/.test(seg) && /\s(?:--check|-c)(?:\s|$)/.test(seg)) continue;
    if (UNIT_TEST_CMD_RE.test(seg)) return true;
  }
  return false;
}

export function isGitCommitCommand(command) {
  for (const seg of splitShellSegments(command)) {
    if (/^git(?:\s+(?:-C\s+\S+|--no-pager|-c\s+\S+|--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+))*\s+commit(?:\s|$)/.test(seg)) {
      return true;
    }
  }
  return false;
}

export function isGitDiffInspectionCommand(command) {
  for (const seg of splitShellSegments(command)) {
    const m = /^git(?:\s+(?:-C\s+\S+|--no-pager|-c\s+\S+|--git-dir(?:=|\s+)\S+|--work-tree(?:=|\s+)\S+))*\s+diff(?:\s+([\s\S]*))?$/.exec(seg);
    if (!m) continue;
    const rest = String(m[1] || '');
    if (/(?:^|\s)(?:-s|--(?:no-patch|check|name-only|name-status|numstat|shortstat|quiet))(?:\s|$)/.test(rest)) continue;
    if (/(?:^|\s)--stat(?:\s|$)/.test(rest) && !/(?:^|\s)(?:-p|--patch)(?:\s|$)/.test(rest)) continue;
    return true;
  }
  return false;
}

export function isBlackboxVerificationCommand(command) {
  for (const seg of splitShellSegments(command)) {
    if (UNIT_TEST_CMD_RE.test(seg)) continue;
    if (/^(?:['"]?(?:[^\s'"]*\/)?target\/(?:debug|release)\/[A-Za-z0-9._-]+['"]?|cargo\s+run(?:\s|$))/.test(seg)) return true;
    if (/^python3?\s+(?:-c\b|-\s*<<|<<)/.test(seg)) return true;
    if (/^node\s+(?:[^\n]*\s)?(?:-e|--eval|-p|--print|--input-type=module)(?:\s|$)/.test(seg)) return true;
    if (/^(?:\.\/)?(?:bin|scripts|dist)\/[A-Za-z0-9._/-]+(?:\s|$)/.test(seg)) {
      const first = seg.split(/\s+/)[0];
      if (!TEST_FILE_RE.test(first)) return true;
    }
  }
  return false;
}

export function isMutantVerificationCommand(command) {
  const text = String(command ?? '');
  if (!/\bmktemp\b|\$TMPDIR\b|\$\{TMPDIR\}|\/tmp\/|mkdtemp(?:Sync)?\b|TemporaryDirectory\b/.test(text)) return false;
  const segs = splitShellSegments(text);
  const mutates = segs.some(seg =>
    /^(?:sed|perl)\s+(?:\S+\s+)*-[a-zA-Z]*i/.test(seg)
    || /^patch(?:\s|$)/.test(seg)
    || (/^(?:node|python3?)\s/.test(seg) && /\b(?:writeFile(?:Sync)?|write_text|write_bytes|mutate)\s*\(/.test(text)));
  const runsTests = segs.some(seg => UNIT_TEST_CMD_RE.test(seg));
  return mutates && runsTests;
}

// --- Broad-traversal safety ----------------------------------------------------------

function recursiveTargets(cmd, args) {
  const positional = args.filter(a => !a.startsWith('-'));
  if (cmd === 'find' || cmd === 'fd' || cmd === 'tree' || cmd === 'du') {
    const firstOption = args.findIndex(a => a.startsWith('-') && !['-H', '-L', '-P'].includes(a));
    const before = (firstOption < 0 ? args : args.slice(0, firstOption)).filter(a => !a.startsWith('-'));
    if (cmd === 'fd') return positional.slice(1, 2).length ? positional.slice(1, 2) : ['.'];
    return before.length ? before : ['.'];
  }
  if (cmd === 'rg' || cmd === 'ag' || cmd === 'ack') {
    const hasPatternFlag = args.some(a => a === '-e' || a === '--regexp' || a.startsWith('--regexp=') || a === '-f' || a === '--file');
    const targets = hasPatternFlag ? positional : positional.slice(1);
    return targets.length ? targets : ['.'];
  }
  if (cmd === 'grep' || cmd === 'egrep' || cmd === 'fgrep') {
    const recursive = args.some(a => a === '--recursive' || a === '--dereference-recursive' || /^-[a-zA-Z]*[rR]/.test(a));
    if (!recursive) return [];
    const targets = positional.slice(1);
    return targets.length ? targets : ['.'];
  }
  if (cmd === 'ls') {
    const recursive = args.some(a => a === '--recursive' || /^-[a-zA-Z]*R/.test(a));
    return recursive ? (positional.length ? positional : ['.']) : [];
  }
  return [];
}

function containsOrIs(dir, targetPath) {
  const rel = relative(dir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isBroadTarget(target, cwd, home) {
  const abs = resolve(cwd, target.replace(/^~(?=\/|$)/, home));
  return abs === '/' || containsOrIs(abs, home) || (abs !== resolve(cwd) && containsOrIs(abs, cwd));
}

/**
 * Returns refusal reason if a recursive traversal would scan `/`, `$HOME`, or a strict
 * ancestor of `cwd`.
 */
export function broadTraversalRefusal(toolName, input, cwd, home = homedir()) {
  if (!cwd) return null;
  let targets = [];
  if (toolName === 'bash') {
    for (const tokens of splitCommands(tokenizeShell(input?.command ?? ''))) {
      const parsed = commandAndArgs(tokens);
      if (parsed) targets.push(...recursiveTargets(parsed.cmd, parsed.args));
    }
  } else if (toolName === 'grep' || toolName === 'find') {
    targets = typeof input?.path === 'string' && input.path ? [input.path] : [];
  }
  const broad = targets.find(t => !t.includes('$') && isBroadTarget(t, cwd, home));
  return broad
    ? `[safety] Refused broad recursive traversal of ${JSON.stringify(broad)}. Restrict searches to the project directory.`
    : null;
}

// --- Checkout-relative inventory -----------------------------------------------------

export function sanitizeCheckoutRelativePath(raw) {
  if (typeof raw !== 'string' || /[\p{Cc}\u2028\u2029]/u.test(raw)) return null;
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!trimmed) return null;
  if (trimmed.startsWith('/') || isAbsolute(trimmed) || /^[A-Za-z]:\//.test(trimmed)) return null;
  const normalized = posix.normalize(trimmed);
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return null;
  }
  const firstSeg = normalized.split('/')[0];
  if (SKIP_DIRS.has(firstSeg)) return null;
  return normalized;
}

function listViaGit(checkoutDir) {
  try {
    const entries = execFileSync('git', ['-C', checkoutDir, 'ls-files', '-t', '-z',
      '--cached', '--deleted', '--others', '--exclude-standard'], {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const files = new Set();
    const deleted = new Set();
    for (const entry of entries.split('\0')) {
      const p = entry.slice(2);
      if (!p || sanitizeCheckoutRelativePath(p) !== p) continue;
      if (entry.startsWith('R ')) deleted.add(p);
      else if (!entry.startsWith('S ')) files.add(p);
    }
    return [...files].filter(p => !deleted.has(p)).sort();
  } catch (error) {
    return String(error?.stderr ?? '').includes('not a git repository') ? null : null;
  }
}

function listViaWalk(checkoutDir, { maxDepth = 5, maxFiles = 400 } = {}) {
  const results = [];
  const walk = (absDir, relPrefix, depth) => {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let entries;
    try { entries = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (results.length >= maxFiles) break;
      if (!ent.name || ent.name.startsWith('.') || SKIP_DIRS.has(ent.name)) continue;
      if (ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        walk(join(absDir, ent.name), rel, depth + 1);
      } else if (ent.isFile()) {
        const clean = sanitizeCheckoutRelativePath(rel);
        if (clean === rel) results.push(rel);
      }
    }
  };
  walk(checkoutDir, '', 0);
  return results.sort();
}

export function collectCheckoutInventory(checkoutDir) {
  if (!checkoutDir || typeof checkoutDir !== 'string' || !existsSync(checkoutDir)) {
    return { allFiles: [], testFiles: [] };
  }
  const files = listViaGit(checkoutDir) ?? listViaWalk(checkoutDir);
  const testFiles = files.filter(f => TEST_FILE_RE.test(f));
  return { allFiles: files, testFiles };
}

export function selectNearbyCheckoutFiles(allFiles, rawTarget, maxNearby = 30) {
  if (!Array.isArray(allFiles) || allFiles.length === 0) return [];
  const targetStr = typeof rawTarget === 'string' ? rawTarget.trim().replace(/\\/g, '/') : '';
  const cleanRel = sanitizeCheckoutRelativePath(targetStr);
  const targetDir = cleanRel ? (dirname(cleanRel) === '.' ? '' : dirname(cleanRel)) : '';
  const topSeg = cleanRel ? cleanRel.split('/')[0] : '';
  const rawBase = targetStr ? targetStr.split('/').filter(Boolean).pop() ?? '' : '';
  const stem = rawBase.replace(/\.(?:test|spec)\.[A-Za-z0-9]+$|\.[A-Za-z0-9]+$/, '').toLowerCase();

  const scored = allFiles.map(file => {
    let score = 0;
    const fDir = dirname(file) === '.' ? '' : dirname(file);
    if (targetDir && fDir === targetDir) score += 100;
    else if (targetDir && (fDir.startsWith(`${targetDir}/`) || targetDir.startsWith(`${fDir}/`))) score += 60;
    if (topSeg && file.startsWith(`${topSeg}/`)) score += 30;
    if (stem && stem.length >= 3 && file.toLowerCase().includes(stem)) score += 40;
    return { file, score };
  });
  scored.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
  return scored.slice(0, maxNearby).map(s => s.file);
}

export function formatMissingPathInventoryGuard({ testFiles = [], nearbyFiles = [] } = {}) {
  const testsLine = testFiles.length > 0 ? testFiles.slice(0, 25).join(', ') : '(none yet)';
  const nearbyLine = nearbyFiles.length > 0 ? nearbyFiles.slice(0, 30).join(', ') : '(none)';
  return [
    '[path-inventory] Use checkout-relative paths ONLY:',
    `- Existing test files: ${testsLine}`,
    `- Existing checkout files near target: ${nearbyLine}`,
    '- Rule: Only pass verified checkout-relative paths listed above (or returned by ls/find) to read/edit.',
  ].join('\n');
}

export function formatSerialLookupInventoryStop({ checkoutFiles = [], declaredWrites = [] } = {}) {
  const top = checkoutFiles.slice(0, 40);
  const filesLine = top.length > 0 ? top.join(', ') : '(empty checkout)';
  const writesLine = Array.isArray(declaredWrites) && declaredWrites.length > 0
    ? declaredWrites.join(', ')
    : '(none declared)';
  return [
    `[env] Checkout files (relative paths): ${filesLine}`,
    `Target files: ${writesLine}`,
    '[batching-stop] STOP single-call lookup turns — existing checkout files are listed above. Batch 2+ parallel read/grep calls in your next turn, OR proceed directly to editing or running tests.',
  ].join('\n');
}

// --- Turn streak helpers -------------------------------------------------------------

export function isLookupCall(toolName, input) {
  const normalized = toolName === 'exec_command' ? 'bash' : toolName;
  if (LOOKUP_TOOLS.has(normalized)) return true;
  return normalized === 'bash' && LOOKUP_BASH_KINDS.has(classifyBashCommand(input?.command ?? input?.cmd));
}

/**
 * Consecutive turns with exactly 1 non-mutating / non-test lookup tool call.
 */
export function nextSerialStreak(streak, toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length !== 1) return 0;
  const [{ name, input }] = toolCalls;
  const normalized = name === 'exec_command' ? 'bash' : name;
  if (['edit', 'write', 'apply_patch'].includes(normalized)) return 0;
  if (normalized === 'bash' && ['INLINE_SHELL_PATCH', 'TEST_RUN', 'SETUP'].includes(classifyBashCommand(input?.command ?? input?.cmd))) {
    return 0;
  }
  return streak + 1;
}

/**
 * Consecutive turns with exactly 1 tool call of any kind (used by `parallelize_serial_tools`).
 */
export function nextSingleCallToolStreak(streak, toolCalls) {
  if (!Array.isArray(toolCalls) || toolCalls.length !== 1) return 0;
  return streak + 1;
}

// --- Stateful trigger helper used by src/engine.mjs ----------------------------------

function extractMissingTargetHint(toolName, input, text) {
  const direct = input?.path ?? input?.file_path ?? null;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  if (toolName === 'bash') {
    const quoted = /['"`]([^'"`\n]+)['"`]/.exec(String(text ?? ''));
    if (quoted?.[1]) return quoted[1];
  }
  return '';
}

export function createHabitGuards({ cwd = null, declaredWrites = [] } = {}) {
  let cachedInventory = null;
  let cachedTurn = -1;

  const getInventory = turn => {
    if (cachedInventory && cachedTurn === turn) return cachedInventory;
    cachedInventory = collectCheckoutInventory(cwd);
    cachedTurn = turn;
    return cachedInventory;
  };

  return {
    getInventory,

    checkShellPatch({ toolName, input = {} }) {
      const norm = toolName === 'exec_command' ? 'bash' : toolName;
      if (norm !== 'bash') return null;
      const cmd = String(input?.command ?? input?.cmd ?? '');
      if (classifyBashCommand(cmd) !== 'INLINE_SHELL_PATCH') return null;
      return {
        commandPreview: cmd.replace(/\s+/g, ' ').trim().slice(0, 80) || 'shell file mutation',
        defaultText: SHELL_PATCH_GUARD_TEXT,
      };
    },

    checkMissingPath({ toolName, input = {}, text = '', isError = false, turn = 0 }) {
      const norm = toolName === 'exec_command' ? 'bash' : toolName;
      if (!isError || !['read', 'edit', 'bash'].includes(norm) || !ENOENT_RE.test(text)) return null;
      const inv = getInventory(turn);
      const missingPath = extractMissingTargetHint(norm, input, text) || '(unknown path)';
      const nearby = selectNearbyCheckoutFiles(inv.allFiles, missingPath, 30);
      return {
        missingPath,
        nearbyFiles: nearby,
        testFiles: inv.testFiles,
        relativeSiblings: (nearby.length > 0 ? nearby : inv.testFiles).slice(0, 20).join(', ') || '(none)',
        defaultText: formatMissingPathInventoryGuard({ testFiles: inv.testFiles, nearbyFiles: nearby }),
      };
    },

    checkEditAnchor({ toolName, input = {}, text = '', isError = false }) {
      if (!isError || toolName !== 'edit' || ENOENT_RE.test(text) || !EDIT_NO_MATCH_RE.test(text)) return null;
      return {
        path: typeof input?.path === 'string' ? input.path : '(unknown file)',
        defaultText: EDIT_ANCHOR_GUARD_TEXT,
      };
    },

    checkSerialLookup({ toolName, input = {}, serialStreak = 0, minStreak = 3, turn = 0 }) {
      if (serialStreak < minStreak || !isLookupCall(toolName, input)) return null;
      const inv = getInventory(turn);
      return {
        streakCount: serialStreak,
        defaultText: formatSerialLookupInventoryStop({ checkoutFiles: inv.allFiles, declaredWrites }),
      };
    },

    checkParallelizeSerial({ singleCallStreak = 0, minStreak = 4 }) {
      if (singleCallStreak < minStreak) return null;
      return {
        streakCount: singleCallStreak,
        defaultText: `[batching tip] Last ${singleCallStreak} turns issued one tool call at a time. Batch independent file reads, grep searches, or checks in one turn to cut round-trip latency.`,
      };
    },
  };
}
