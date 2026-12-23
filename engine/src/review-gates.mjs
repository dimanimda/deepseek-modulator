// Standalone Review inspection nudges and Review completion verdict gates.
// Pure Node.js ESM, stdlib-only, zero PathGuided dependencies.

import { commandAndArgs, splitCommands, tokenizeShell } from './habit-guards.mjs';

const REVIEW_READONLY_COMMANDS = new Set([
  'git', 'rg', 'ag', 'grep', 'egrep', 'fgrep', 'ack', 'fd', 'find', 'locate',
  'cat', 'head', 'tail', 'less', 'more', 'nl', 'bat', 'ls', 'll', 'la', 'dir', 'tree',
  'pwd', 'cd', 'pushd', 'popd', 'wc', 'stat', 'file', 'which', 'whereis', 'type',
  'echo', 'printf', 'true', 'false', 'test', '[', '[[', 'basename', 'dirname',
  'realpath', 'readlink', 'sed', 'awk', 'gawk', 'mawk', 'cut', 'sort', 'uniq', 'tr',
  'diff', 'comm', 'cmp', 'jq', 'yq', 'du', 'df', 'date', 'uname', 'whoami', 'id', 'printenv',
]);

const REVIEW_EXEC_COMMANDS = new Set([
  'node', 'nodejs', 'npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'bun', 'bunx', 'deno',
  'tsx', 'ts-node', 'tsc', 'eslint', 'oxlint', 'biome', 'vitest', 'jest', 'mocha',
  'playwright', 'cypress', 'vite', 'esbuild', 'prettier',
  'mix', 'elixir', 'elixirc', 'iex', 'erl',
  'cargo', 'rustc',
  'pytest', 'python', 'python3', 'mypy', 'pyright', 'ruff', 'flake8', 'uv',
  'ruby', 'rake', 'rspec', 'bundle', 'rubocop',
  'make', 'cmake', 'ninja', 'just', 'gradle', 'mvn', 'javac', 'java',
  'swift', 'dotnet', 'php', 'phpunit', 'perl', 'prove', 'gcc', 'g++', 'clang', 'zig',
]);

const REVIEW_VERSION_HELP_FLAGS = new Set(['-V', '--version', '-h', '--help']);
const REVIEW_GO_EXEC_SUBCOMMANDS = new Set(['test', 'run', 'build', 'vet', 'generate', 'tool']);
const REVIEW_PKG_MGR_READONLY = new Set(['ls', 'list', 'root', 'prefix', 'view', 'info', 'config', 'help', 'why', 'outdated', 'version', 'whoami', 'bin']);
const REVIEW_SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

const TEST_ONLY_PATH_RE = /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[A-Za-z0-9]+$|_test\.(?:go|rs|exs|py|mjs|js|ts|cjs)$|(?:^|\/)test_[^/]+\.py$/i;
const TS_DECLARATION_FILE_RE = /\.d\.[cm]?ts$/i;
const TS_SOURCE_FILE_RE = /\.[cm]?tsx?$/i;
const EXECUTABLE_CODE_EXT_RE = /\.(?:[cm]?js|[cm]?ts|tsx|jsx|vue|svelte|astro|ex|exs|rs|go|py|rb|sh|bash|zsh|php|pl|lua|c|cc|cpp|h|hpp|zig|swift|kt|java|cs|dart|sql)$/i;

const STATIC_TS_TYPE_ONLY_RE = /\b(?:export\s+(?:type|interface)|import\s+type|type-only|type\s+alias|type\s+definition|type\s+annotation|exported\s+(?:type|interface))\b|\.d\.[cm]?ts\b/i;
const RUNTIME_BEHAVIOR_CLAIM_RE = /\b(?:runtime|throws?|crash(?:es)?|exception|TypeError|ReferenceError|SyntaxError|returns?\s+(?:wrong|null|undefined|false|true)|fails?\s+to|wrong\s+(?:output|result|value|status|exit\s+code)|when\s+(?:called|invoked|executed))\b/i;

const DEMOTED_LIMITATION_PATTERNS = [
  /(?<!\b(?:no|without|zero)\s+)\b(?:spec|contract)\s+(?:tension|ambiguity|mismatch|discrepancy|deviation)\b/i,
  /\bnot\s+(?:an?\s+)?actionable\s+(?:defect|finding|blocker|bug)\b/i,
  /\b(?:recorded|noted|treated|classified|set aside)\s+as\s+(?:an?\s+)?(?:(?:spec|contract)\s+ambiguity|advisory|non-blocking|minor\s+(?:defect|drift|deviation|discrepancy))\b/i,
  /\bno\s+(?:current\s+)?(?:caller|consumer)s?\s+(?:is|are)\s+affected\b/i,
  /\bnot\s+filed\s+as\s+(?:an?\s+)?(?:actionable|blocking|finding|defect)\b/i,
];

const EDGE_CASE_RE = /\b(?:null|undefined|empty|malformed|invalid[\s-]input|surrogate|utf-?16|non-?utf-?8|edge[\s-]case|hypothetical|if\s+(?:a\s+)?caller\s+passes|could\s+be\s+passed|what\s+if|out[\s-]of[\s-]range|boundary|race\s+condition|concurrent(?:ly)?|untrusted\s+input|injection|NaN|Infinity)\b/i;
const WITNESS_RE = /\b(?:called\s+(?:by|from)|invoked\s+(?:by|from)|entry[\s-]?point|reachable\s+(?:from|via)|call[\s-]?chain|caller\s+at|via\s+[A-Za-z0-9_./-]+\.[a-z]{1,4}:\d+|reproduced\s+(?:by|with)|test\s+case\s+in)\b/i;

export const DEFAULT_SEAM_AUDIT_NUDGE =
  '[Review seam audit] Inspect the changed symbols\' parent wrappers, callers, and upstream producers (outside the diff if needed). Batch any missing reads in one turn. Check for wrappers that expose extra actions, drop fields, or override explicit spec literals.';

export const DEFAULT_LIVE_PROBE_NUDGE =
  '[Review live probe] No execution check has run yet. Re-running only the author\'s tests does not verify unexercised spec clauses. Run an independent read-only probe (e.g., `node -e`, focused test, or compiler/runtime check) covering untested boundary and fault paths across the changed modules before finalizing your verdict.';

export const DEFAULT_TRACE_PROD_MESSAGE =
  'All actionable findings cite only test or evidence files. Trace the production code path exercised by that test gap to ensure no underlying production defect was missed; if you already verified the production path and found no defect, resubmit immediately.';

export const DEFAULT_VERIFY_RUNTIME_MESSAGE =
  'Not accepted yet. You submitted needs-fix asserting a runtime/semantic defect without running any verification or reproduction command in the checkout. Run a concrete command (e.g., `node -e` or focused test probe) to verify the claimed defect fails against the code on disk, then resubmit.';

/**
 * Classifies reviewer bash commands into execution/verification commands (interpreters,
 * test runners, compilers, linters, local scripts) vs read-only inspection (`git diff`, `rg`, `cat`, `ls`).
 */
export function isReviewExecutionCommand(command, depth = 0) {
  if (typeof command !== 'string' || !command.trim() || depth > 4) return false;
  for (const tokens of splitCommands(tokenizeShell(command))) {
    const parsed = commandAndArgs(tokens);
    if (!parsed) continue;
    const base = parsed.cmd.toLowerCase();
    const args = parsed.args;

    if (REVIEW_SHELL_INTERPRETERS.has(base)) {
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i];
        if (/^-[A-Za-z]*c$/.test(a) && typeof args[i + 1] === 'string') {
          if (isReviewExecutionCommand(args[i + 1], depth + 1)) return true;
          break;
        }
        if (!a.startsWith('-')) return true;
      }
      continue;
    }

    if (REVIEW_READONLY_COMMANDS.has(base)) continue;
    if (args.length > 0 && args.every(a => REVIEW_VERSION_HELP_FLAGS.has(a))) continue;
    if (args.length === 1 && args[0] === '-v') continue;

    if (base === 'go') {
      if (REVIEW_GO_EXEC_SUBCOMMANDS.has((args[0] || '').toLowerCase())) return true;
      continue;
    }
    if (base === 'npm' || base === 'pnpm' || base === 'yarn' || base === 'bun') {
      const sub = args.find(a => !a.startsWith('-'))?.toLowerCase() ?? '';
      if (!sub) {
        if (args.includes('-e') || args.includes('--eval')) return true;
        continue;
      }
      if (!REVIEW_PKG_MGR_READONLY.has(sub)) return true;
      continue;
    }
    if (REVIEW_EXEC_COMMANDS.has(base)) return true;
    const rawFirst = tokens.find(t => t.kind === 'word')?.value ?? '';
    if (/^(?:\.\.?\/|scripts\/|bin\/|node_modules\/\.bin\/)/.test(rawFirst)) return true;
  }
  return false;
}

export function isExecutableReviewFile(file) {
  if (typeof file !== 'string') return false;
  const trimmed = file.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!trimmed) return false;
  const base = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  if (!base || TS_DECLARATION_FILE_RE.test(base)) return false;
  if (EXECUTABLE_CODE_EXT_RE.test(base)) return true;
  return /^(?:bin|scripts)\/[^./]+$/.test(trimmed);
}

function isStaticTypeOnlyFinding(finding) {
  const file = typeof finding?.file === 'string' ? finding.file.trim() : '';
  if (!file || !TS_SOURCE_FILE_RE.test(file)) return false;
  if (TS_DECLARATION_FILE_RE.test(file)) return true;
  const text = [finding?.symbol, finding?.summary, finding?.detail, finding?.explanation]
    .filter(v => typeof v === 'string' && v.trim())
    .join(' ');
  if (!text || RUNTIME_BEHAVIOR_CLAIM_RE.test(text)) return false;
  return STATIC_TS_TYPE_ONLY_RE.test(text);
}

export function hasRunnableReviewFinding(findings) {
  if (!Array.isArray(findings)) return false;
  const actionable = findings.filter(f => f && f.actionable !== false);
  return actionable.some(f => isExecutableReviewFile(f.file) && !isStaticTypeOnlyFinding(f));
}

export function isEvidenceOnlyRejection(findings) {
  if (!Array.isArray(findings)) return false;
  const actionable = findings.filter(f => f && f.actionable !== false);
  if (actionable.length === 0) return false;
  return actionable.every(f => {
    const category = String(f.category || '').trim().toLowerCase();
    const file = typeof f.file === 'string' ? f.file.trim() : '';
    return category === 'evidence' || !file || TEST_ONLY_PATH_RE.test(file);
  });
}

export function findDemotedLimitationCaveats(limitations) {
  if (!Array.isArray(limitations)) return [];
  const matches = [];
  for (const item of limitations) {
    if (typeof item !== 'string') continue;
    const text = item.replace(/\s+/g, ' ').trim();
    if (text && DEMOTED_LIMITATION_PATTERNS.some(re => re.test(text))) {
      matches.push(text);
    }
  }
  return matches;
}

export function formatDemotedFindingIntercept(nonActionableFindings, demotedLimitations = []) {
  const list = Array.isArray(nonActionableFindings) ? nonActionableFindings : [];
  const lims = (Array.isArray(demotedLimitations) ? demotedLimitations : [])
    .map(item => (typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : ''))
    .filter(Boolean);

  const bullets = list.map(f => {
    const id = f?.id ?? 'F?';
    const sev = String(f?.severity ?? 'LOW').toUpperCase();
    const file = f?.file ?? '(unknown file)';
    const desc = String(f?.explanation ?? f?.summary ?? f?.detail ?? f?.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 280);
    return `- ${id} (${sev}, actionable: false, ${file}): ${desc}`;
  });
  for (const text of lims) {
    bullets.push(`- limitation caveat: ${text.slice(0, 280)}`);
  }

  const parts = [];
  if (list.length > 0) parts.push(`records ${list.length} finding(s) as not actionable`);
  if (lims.length > 0) parts.push(`records ${lims.length} spec/contract caveat(s) in limitations`);
  return [
    `Not accepted yet. Your submission has verdict pass and ${parts.join(' and ')}:`,
    ...bullets,
    'In a pass verdict, non-actionable findings and limitation caveats never trigger repair — whatever they describe ships as-is. If any item violates a stated spec/contract requirement, promote it to an actionable finding and resubmit needs-fix; keep pass only if every item is benign or out of scope.',
  ].join('\n');
}

export function findUnwitnessedEdgeCaseFindings(findings) {
  const actionable = (Array.isArray(findings) ? findings : []).filter(f => f && f.actionable !== false);
  const flagged = [];
  for (const f of actionable) {
    const blob = [f.title, f.summary, f.detail, f.description, f.explanation, f.message, f.evidence, f.repro]
      .filter(v => typeof v === 'string' && v.trim())
      .join(' ');
    if (blob && EDGE_CASE_RE.test(blob) && !WITNESS_RE.test(blob)) {
      flagged.push(String(f.title || f.summary || f.id || blob).trim().slice(0, 120));
    }
  }
  return flagged;
}

function ruleGateKind(rule) {
  return String(rule?.params?.gate ?? rule?.params?.kind ?? rule?.id ?? '');
}

/**
 * Evaluates active `review_inspection_nudges` rules during review tool_result events.
 * Returns matching rule hits: `{ rule, text }[]`.
 */
export function evaluateReviewInspectionNudges({
  rules = [],
  toolCallCount = 0,
  execCommandCount = 0,
  renderTemplate,
} = {}) {
  const hits = [];
  for (const rule of rules) {
    const kind = ruleGateKind(rule);
    const params = rule.params ?? {};
    const isSeamAudit = kind === 'seam_audit' || kind === 'audit_caller_and_producer_seams' || rule.id === 'audit_caller_and_producer_seams';
    const isLiveProbe = kind === 'live_probe' || kind === 'verify_review_with_live_probe' || rule.id === 'verify_review_with_live_probe';

    if (isSeamAudit) {
      const minCalls = Number(params.min_tool_calls ?? 2);
      if (toolCallCount >= minCalls) {
        const text = renderTemplate?.(rule, 'nudge', {})
          || renderTemplate?.(rule, 'tool_result_nudge', {})
          || renderTemplate?.(rule, 'text', {})
          || DEFAULT_SEAM_AUDIT_NUDGE;
        hits.push({ rule, text });
      }
    } else if (isLiveProbe) {
      const minCalls = Number(params.min_tool_calls ?? 4);
      if (toolCallCount >= minCalls && execCommandCount === 0) {
        const text = renderTemplate?.(rule, 'nudge', {})
          || renderTemplate?.(rule, 'tool_result_nudge', {})
          || renderTemplate?.(rule, 'text', {})
          || DEFAULT_LIVE_PROBE_NUDGE;
        hits.push({ rule, text });
      }
    }
  }
  return hits;
}

function renderCompletionRefusal(renderTemplate, rule, vars) {
  if (typeof renderTemplate !== 'function') return null;
  const direct = renderTemplate(rule, 'completion_refusal', vars);
  if (direct) return direct;
  const reason = renderTemplate(rule, 'reason', vars) || renderTemplate(rule, 'completion_reason', vars);
  const remedy = renderTemplate(rule, 'remedy', vars) || renderTemplate(rule, 'completion_remedy', vars);
  if (reason && remedy) return `${reason}\n${remedy}`;
  return reason || remedy || null;
}

/**
 * Evaluates active `review_verdict_gates` rules in priority order on review completion.
 * Returns the first triggered gate `{ rule, trigger, message }` or `null`.
 */
export function evaluateReviewVerdictGates({
  rules = [],
  verdict,
  findings = [],
  limitations = [],
  execCommandCount = 0,
  toolCallCount = 0,
  calibration = null,
  renderTemplate,
} = {}) {
  const list = Array.isArray(findings) ? findings : [];
  const actionable = list.filter(f => f && f.actionable !== false);
  const nonActionable = list.filter(f => f && f.actionable === false);
  const sorted = [...rules].sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0));

  for (const rule of sorted) {
    const kind = ruleGateKind(rule);
    const params = rule.params ?? {};

    // 1. escalate_demoted_finding (pass with non-actionable findings or defect-like limitations)
    if (kind === 'escalate_demoted_finding' || rule.id === 'escalate_demoted_finding') {
      if (verdict !== 'pass') continue;
      const demotedLims = findDemotedLimitationCaveats(limitations);
      if (nonActionable.length === 0 && demotedLims.length === 0) continue;
      const summary = [
        ...nonActionable.map(f => `${f.id ?? 'F?'} (${f.file ?? 'unknown'}): ${String(f.summary ?? f.explanation ?? f.title ?? '').slice(0, 120)}`),
        ...demotedLims.map(l => `limitation: ${l.slice(0, 120)}`),
      ].slice(0, 4).join('; ');
      const tpl = renderCompletionRefusal(renderTemplate, rule, { demoted_summary: summary });
      return {
        rule,
        trigger: 'escalate_demoted_finding',
        message: tpl || formatDemotedFindingIntercept(nonActionable, demotedLims),
      };
    }

    // 2. triage_blocking_findings (needs-fix with > max_blocking blockers)
    if (kind === 'triage_blocking_findings' || rule.id === 'triage_blocking_findings') {
      if (verdict !== 'needs-fix') continue;
      const maxBlocking = Number(params.max_blocking ?? 3);
      if (actionable.length <= maxBlocking) continue;
      const tpl = renderCompletionRefusal(renderTemplate, rule, {
        blocking_count: actionable.length,
        max_blocking: maxBlocking,
      });
      return {
        rule,
        trigger: 'triage_blocking_findings',
        message: tpl || `You submitted ${actionable.length} actionable blocking findings (target <= ${maxBlocking} distinct root causes). Merge duplicate symptoms and demote advisory nits to LOW (actionable: false). Keep every distinct actionable defect even above the target and resubmit.`,
      };
    }

    // 3. verify_runtime_claim (needs-fix citing runnable code with 0 exec commands)
    if (kind === 'verify_runtime_claim' || rule.id === 'verify_runtime_claim') {
      if (verdict !== 'needs-fix' || execCommandCount > 0 || !hasRunnableReviewFinding(actionable)) continue;
      const claimSummary = actionable.slice(0, 3).map(f => f.summary || f.title || f.file || 'claimed defect').join('; ');
      const tpl = renderCompletionRefusal(renderTemplate, rule, { claim_summary: claimSummary });
      return {
        rule,
        trigger: 'verify_runtime_claim',
        message: tpl || DEFAULT_VERIFY_RUNTIME_MESSAGE,
      };
    }

    // 4. require_reachable_witness (needs-fix alleging edge-case defect without reachable witness)
    if (kind === 'require_reachable_witness' || rule.id === 'require_reachable_witness') {
      if (verdict !== 'needs-fix') continue;
      const unwitnessed = findUnwitnessedEdgeCaseFindings(actionable);
      if (unwitnessed.length === 0) continue;
      const summary = unwitnessed.slice(0, 3).join('; ');
      const tpl = renderCompletionRefusal(renderTemplate, rule, { finding_summary: summary });
      return {
        rule,
        trigger: 'require_reachable_witness',
        message: tpl || `Not accepted yet. You filed needs-fix alleging an edge-case/boundary failure (${summary}) without citing a reachable caller or entry point in this repository. Trace the concrete entry point and call chain (file:line), or retract the finding and resubmit.`,
      };
    }

    // 5. trace_prod_from_test_flaw (needs-fix citing only test/evidence files)
    if (kind === 'trace_prod_from_test_flaw' || rule.id === 'trace_prod_from_test_flaw') {
      if (verdict !== 'needs-fix' || !isEvidenceOnlyRejection(actionable)) continue;
      const tpl = renderCompletionRefusal(renderTemplate, rule, {});
      return {
        rule,
        trigger: 'trace_prod_from_test_flaw',
        message: tpl || DEFAULT_TRACE_PROD_MESSAGE,
      };
    }

    // 6. calibration_over_pass_or_reject (`counter_over_pass` / `counter_pedantic_over_reject`)
    if (
      kind === 'calibration_over_pass_or_reject'
      || kind === 'counter_over_pass'
      || kind === 'counter_pedantic_over_reject'
      || rule.id === 'counter_over_pass'
      || rule.id === 'counter_pedantic_over_reject'
    ) {
      const direction = params.direction
        || (rule.id === 'counter_pedantic_over_reject' || kind === 'counter_pedantic_over_reject' ? 'over-reject' : 'over-pass');
      const devRecord = calibration?.review_dev_record ?? 'Recheck this verdict carefully against the stated requirements.';
      const tendency = calibration?.review_tendency ?? direction;
      if (direction === 'over-pass' && verdict === 'pass') {
        if (params.effort_gated_silence && toolCallCount === 0) continue;
        const tpl = renderCompletionRefusal(renderTemplate, rule, { dev_record: devRecord, tendency });
        return {
          rule,
          trigger: 'calibration_over_pass',
          message: tpl || `Not accepted yet. ${devRecord} Known tendency: ${tendency}. Re-verify changed production paths and resubmit.`,
        };
      }
      if (direction === 'over-reject' && verdict === 'needs-fix' && actionable.length > 0) {
        const tpl = renderCompletionRefusal(renderTemplate, rule, { dev_record: devRecord, tendency });
        return {
          rule,
          trigger: 'calibration_over_reject',
          message: tpl || `Not accepted yet. ${devRecord} Known tendency: ${tendency}. Verify each blocker is a real in-scope defect and resubmit.`,
        };
      }
    }
  }

  return null;
}
