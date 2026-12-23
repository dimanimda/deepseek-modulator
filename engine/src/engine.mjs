// Pure-ESM, Pi-free modulation engine for @pathguided/pi-modulator.
// Interprets strictly declarative `pathguided-modulator-profile/v1` JSON profiles
// across `ambient`, `build`, `review`, and `off` roles with zero PathGuided coupling.

import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEditMismatchHelper,
  createSmallFileReadWidener,
  normalizeOverlappingEdits,
} from './edit-ergonomics.mjs';
import {
  buildEnvFactSheet,
  buildReviewEnvFactSheet,
  ENV_FACT_SHEET_MAX_CHARS,
  REVIEW_ENV_FACT_SHEET_MAX_CHARS,
} from './env-fact-sheet.mjs';
import {
  broadTraversalRefusal,
  createHabitGuards,
  isGitCommitCommand,
  isProductionCodePath,
  nextSerialStreak,
  nextSingleCallToolStreak,
} from './habit-guards.mjs';
import {
  compactHygieneSummary,
  createBuildVerificationTracker,
  createGreenCheckpointTracker,
  createStuckRepairTracker,
  inspectPreCommitHygiene,
} from './hygiene-checkpoint.mjs';
import {
  evaluateDoneDoneGate,
  evaluatePreEditGate,
  writeProtocolArtifact,
} from './junior-protocol.mjs';
import { createPartialWriteRecovery } from './partial-write.mjs';
import {
  evaluateReviewInspectionNudges,
  evaluateReviewVerdictGates,
  isReviewExecutionCommand,
} from './review-gates.mjs';

export const ROLES = Object.freeze(['ambient', 'build', 'review', 'off']);

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(b => b && b.type === 'text')
      .map(b => String(b.text ?? ''))
      .join('\n');
  }
  return content == null ? '' : String(content);
}

function interpolateTemplate(template, vars = {}) {
  if (typeof template !== 'string' || !template.trim()) return null;
  return template.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_match, key) => {
    if (Object.hasOwn(vars, key) && vars[key] !== undefined && vars[key] !== null) {
      return String(vars[key]);
    }
    return '';
  });
}

function renderRuleTemplate(rule, key, vars = {}) {
  const tpl = rule?.templates?.[key];
  return interpolateTemplate(tpl, vars);
}

function renderRuleCompletion(rule, vars = {}) {
  const direct = renderRuleTemplate(rule, 'completion_refusal', vars);
  if (direct) return direct;
  const reason = renderRuleTemplate(rule, 'completion_reason', vars) || renderRuleTemplate(rule, 'reason', vars);
  const remedy = renderRuleTemplate(rule, 'completion_remedy', vars) || renderRuleTemplate(rule, 'remedy', vars);
  if (reason && remedy) return `${reason}\n${remedy}`;
  return reason || remedy || null;
}

function estimateTokens(text, declared) {
  if (Number.isFinite(Number(declared)) && Number(declared) > 0) return Number(declared);
  return Math.ceil(String(text || '').length / 4);
}

function ruleMatchesContext(rule, { role, difficulty, languageRuntime }) {
  if (!rule || typeof rule !== 'object') return false;
  if (role === 'off') return false;

  if (role === 'ambient') {
    if (rule.mode !== 'ambient') return false;
    if (rule.role !== 'ambient' && rule.role !== 'build' && rule.role !== 'all') return false;
  } else if (role === 'build') {
    if (rule.role !== 'build' && rule.role !== 'ambient' && rule.role !== 'all') return false;
  } else if (role === 'review') {
    if (rule.role !== 'review' && rule.role !== 'all') return false;
  }

  const when = rule.when;
  if (when && typeof when === 'object') {
    if (difficulty && Array.isArray(when.difficulties) && when.difficulties.length > 0) {
      if (!when.difficulties.includes(difficulty)) return false;
    }
    if (languageRuntime && Array.isArray(when.language_runtimes) && when.language_runtimes.length > 0) {
      if (!when.language_runtimes.includes(languageRuntime)) return false;
    }
  }
  return true;
}

/**
 * Creates a pure-ESM, Pi-free modulation session.
 */
export function createModulatorSession({
  cwd = process.cwd(),
  scratchDir = null,
  role = 'ambient',
  profile = null,
  spec = null,
  languageRuntime = null,
  difficulty = null,
  shadowMode = false,
  home,
  env = process.env,
  baseSha = null,
} = {}) {
  if (!ROLES.includes(role)) {
    throw new Error(`Unknown modulator role ${JSON.stringify(role)}; expected one of ${ROLES.join(', ')}`);
  }

  const effectiveScratchDir = scratchDir || join(tmpdir(), `pi-modulator-scratch-${process.pid}`);
  const effectiveDifficulty = difficulty ?? spec?.difficulty ?? null;
  const composition = profile?.composition ?? {};
  const maxTurn0Tokens = Number.isFinite(Number(composition.max_turn0_tokens))
    ? Number(composition.max_turn0_tokens)
    : 350;
  const maxNudgesPerTurn = Number.isFinite(Number(composition.max_nudges_per_turn))
    ? Number(composition.max_nudges_per_turn)
    : 2;
  const sharedCompletionRefusalsCap = Number.isFinite(Number(composition.shared_completion_refusals))
    ? Number(composition.shared_completion_refusals)
    : 1;

  const activeRules = (role !== 'off' && Array.isArray(profile?.rules))
    ? profile.rules
        .filter(rule => ruleMatchesContext(rule, { role, difficulty: effectiveDifficulty, languageRuntime }))
        .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0))
    : [];

  const rulesByPrimitive = new Map();
  for (const rule of activeRules) {
    if (!rulesByPrimitive.has(rule.primitive)) rulesByPrimitive.set(rule.primitive, []);
    rulesByPrimitive.get(rule.primitive).push(rule);
  }
  const firstRule = primitive => rulesByPrimitive.get(primitive)?.[0] ?? null;
  const allRules = primitive => rulesByPrimitive.get(primitive) ?? [];

  // Per-rule firing counters and cooldown timestamps
  const ruleState = new Map();
  for (const rule of activeRules) {
    ruleState.set(rule.id, { count: 0, lastTurn: -1000 });
  }

  // Telemetry maps
  const acted = {};
  const wouldHaveFired = {};
  const recordedArtifacts = [];
  const bump = (map, key) => { map[key] = (map[key] ?? 0) + 1; };

  let turn = 0;
  let totalTurns = 0;
  let singleCallTurns = 0;
  let serialStreak = 0;
  let singleCallStreak = 0;
  let nudgesThisTurn = 0;
  let completionRefusals = 0;
  let settleNudgeSent = false;
  let completed = false;
  let frozenTurn1;

  // Review inspection counters
  let reviewToolCallCount = 0;
  let reviewExecCommandCount = 0;

  // Junior protocol pre-edit refusal state
  const juniorState = { preEditRefusals: 0 };

  // Sub-trackers
  const editRule = firstRule('edit_ergonomics');
  const plumbingRules = allRules('runtime_plumbing');
  const widenRule = plumbingRules.find(r => r.params?.widen_small_reads || r.id === 'widen_small_reads');
  const greenRule = firstRule('green_checkpoint_guard');
  const stuckRule = firstRule('stuck_repair_pivot');

  const editMismatchHelper = createEditMismatchHelper({
    cwd,
    contextRadius: Number(editRule?.params?.excerpt_radius_lines ?? editRule?.params?.context_lines ?? 20),
  });
  const readWidener = widenRule
    ? createSmallFileReadWidener({
        cwd,
        maxFileLines: Number(widenRule.params?.max_file_lines ?? 400),
        narrowLimit: Number(widenRule.params?.narrow_limit ?? 120),
        minNarrowReads: Number(widenRule.params?.min_narrow_reads ?? 2),
      })
    : null;
  const partialWriteDetector = createPartialWriteRecovery(cwd);
  const habitGuards = createHabitGuards({
    cwd,
    declaredWrites: Array.isArray(spec?.targetFiles) ? spec.targetFiles : [],
  });
  const greenTracker = createGreenCheckpointTracker({
    cwd,
    minRegressedCycles: Number(greenRule?.params?.min_regressed_cycles ?? 2),
  });
  const stuckTracker = createStuckRepairTracker({
    minIdenticalCycles: Number(stuckRule?.params?.min_identical_cycles ?? 3),
  });
  const verificationTracker = createBuildVerificationTracker({ cwd, baseSha });

  function canFireRule(rule, { ignoreTurnBudget = false } = {}) {
    if (!rule) return false;
    const st = ruleState.get(rule.id) ?? { count: 0, lastTurn: -1000 };
    const maxDoses = Number.isFinite(Number(rule.max_doses)) ? Number(rule.max_doses) : Infinity;
    const cooldown = Number.isFinite(Number(rule.cooldown_turns)) ? Number(rule.cooldown_turns) : 0;
    if (st.count >= maxDoses) return false;
    if (cooldown > 0 && turn - st.lastTurn < cooldown) return false;
    if (!ignoreTurnBudget && nudgesThisTurn >= maxNudgesPerTurn) return false;
    return true;
  }

  function markRuleFired(rule, { consumeTurnBudget = true } = {}) {
    const st = ruleState.get(rule.id) ?? { count: 0, lastTurn: -1000 };
    st.count += 1;
    st.lastTurn = turn;
    ruleState.set(rule.id, st);
    if (consumeTurnBudget && !shadowMode) {
      nudgesThisTurn += 1;
    }
  }

  function emitNudge(notes, events, rule, text, extra = {}) {
    if (!text) return false;
    markRuleFired(rule, { consumeTurnBudget: true });
    if (shadowMode) {
      bump(wouldHaveFired, rule.id);
      events.push({ ruleId: rule.id, primitive: rule.primitive, action: 'would_have_fired', ...extra });
      return false;
    }
    bump(acted, rule.id);
    notes.push(text);
    events.push({ ruleId: rule.id, primitive: rule.primitive, action: 'nudge', ...extra });
    return true;
  }

  function emitGateRefusal(events, ruleId, primitive, message, extra = {}) {
    if (shadowMode) {
      bump(wouldHaveFired, ruleId);
      events.push({ ruleId, primitive, action: 'would_have_fired', ...extra });
      completed = true;
      return { ok: true, events };
    }
    completionRefusals += 1;
    bump(acted, ruleId);
    events.push({ ruleId, primitive, action: 'refuse_completion', ...extra });
    return { ok: false, refusal: message, events };
  }

  return {
    role,
    profile,
    spec,

    /** 1. Target thinking level from profile.compute_bounds for current role. */
    targetThinking() {
      if (role === 'off' || !profile?.compute_bounds) return null;
      const bounds = profile.compute_bounds;
      if (role === 'ambient') return bounds.ambient_thinking ?? null;
      if (role === 'build') return bounds.build_thinking ?? null;
      if (role === 'review') return bounds.review_thinking ?? null;
      return null;
    },

    /** 2. Cache-friendly Turn-0 system prompt sections, capped by composition.max_turn0_tokens. */
    systemSections() {
      if (role === 'off' || !profile) return {};
      const turn0Rules = allRules('turn0_rule');
      if (turn0Rules.length === 0) return {};

      const sections = {};
      let usedTokens = 0;
      for (const rule of turn0Rules) {
        const text = renderRuleTemplate(rule, 'text', {
          spec_title: spec?.title ?? '',
          spec_path: spec?.path ?? '',
        });
        if (!text) continue;
        const tok = estimateTokens(text, rule.params?.estimated_tokens);
        if (usedTokens + tok > maxTurn0Tokens && Object.keys(sections).length > 0) continue;
        if (usedTokens + tok > maxTurn0Tokens && maxTurn0Tokens > 0) {
          // Hard cap even on the first section
          const maxChars = Math.max(0, maxTurn0Tokens * 4);
          if (maxChars === 0) continue;
          if (shadowMode) {
            bump(wouldHaveFired, rule.id);
            continue;
          }
          const sectionId = rule.params?.section_id || `modulator_${rule.id}`;
          sections[sectionId] = text.slice(0, maxChars).trimEnd();
          usedTokens += maxTurn0Tokens;
          bump(acted, rule.id);
          continue;
        }
        if (shadowMode) {
          bump(wouldHaveFired, rule.id);
          continue;
        }
        const sectionId = rule.params?.section_id || `modulator_${rule.id}`;
        sections[sectionId] = text;
        usedTokens += tok;
        bump(acted, rule.id);
      }
      return shadowMode ? {} : sections;
    },

    /** 3. Frozen Turn-1 env_fact_sheet or review_env_fact_sheet (<=480c build, <=640c review, <=400ms). */
    turn1Message() {
      if (role === 'off' || !profile) return null;
      if (frozenTurn1 !== undefined) return shadowMode ? null : frozenTurn1;

      const envRule = firstRule('env_fact_sheet');
      if (!envRule) {
        frozenTurn1 = null;
        return null;
      }

      const params = envRule.params ?? {};
      const isReview = role === 'review' || params.enable_review_env_fact_sheet === true || envRule.id === 'review_env_fact_sheet';
      const defaultMax = isReview ? REVIEW_ENV_FACT_SHEET_MAX_CHARS : ENV_FACT_SHEET_MAX_CHARS;
      const maxChars = Math.min(
        defaultMax,
        Number.isFinite(Number(params.max_chars)) && Number(params.max_chars) > 0
          ? Number(params.max_chars)
          : defaultMax,
      );
      const timeoutMs = Math.min(
        400,
        Number.isFinite(Number(params.timeout_ms)) && Number(params.timeout_ms) > 0
          ? Number(params.timeout_ms)
          : 400,
      );

      const sheet = isReview
        ? buildReviewEnvFactSheet({ cwd, env, timeoutMs, maxChars, checkoutReadOnly: true })
        : buildEnvFactSheet({ cwd, env, timeoutMs, maxChars });

      frozenTurn1 = sheet?.text || null;
      if (frozenTurn1) {
        markRuleFired(envRule, { consumeTurnBudget: false });
        if (shadowMode) {
          bump(wouldHaveFired, envRule.id);
          return null;
        }
        bump(acted, envRule.id);
      }
      return frozenTurn1;
    },

    /** 4. Start of turn: increments turn counter and resets per-turn nudge budget. */
    startTurn() {
      turn += 1;
      nudgesThisTurn = 0;
    },

    /** 5. Pre-tool hook: overlap folding, read widening, traversal safety, pre-edit matrix block. */
    toolCall(toolName, input = {}) {
      const events = [];
      if (role === 'off') return { events };

      const normTool = toolName === 'exec_command' ? 'bash' : toolName;

      // Broad traversal safety
      const traversalReason = broadTraversalRefusal(normTool, input, cwd, home);
      if (traversalReason) {
        if (shadowMode) {
          bump(wouldHaveFired, 'broad_traversal_guard');
          events.push({ ruleId: 'broad_traversal_guard', primitive: 'safety', action: 'would_have_fired' });
        } else {
          bump(acted, 'broad_traversal_guard');
          events.push({ ruleId: 'broad_traversal_guard', primitive: 'safety', action: 'block' });
          return { block: { reason: traversalReason }, events };
        }
      }

      // Edit ergonomics: fold connected overlapping multi-hunk edits in place
      if (normTool === 'edit' && editRule && editRule.params?.normalize_overlapping_edits !== false) {
        if (shadowMode) {
          // Non-mutating check in shadowMode
          const copy = { ...input, edits: Array.isArray(input?.edits) ? input.edits.map(e => ({ ...e })) : input?.edits };
          const res = normalizeOverlappingEdits(copy, { cwd });
          if (res.merged) {
            bump(wouldHaveFired, editRule.id);
            events.push({ ruleId: editRule.id, primitive: 'edit_ergonomics', action: 'would_have_fired', folded: res.originalCount });
          }
        } else {
          const res = normalizeOverlappingEdits(input, { cwd });
          if (res.merged) {
            bump(acted, editRule.id);
            events.push({ ruleId: editRule.id, primitive: 'edit_ergonomics', action: 'normalize_overlapping_edits', folded: res.originalCount });
            return { input, events };
          }
        }
      }

      // Runtime plumbing: widen repeated narrow small-file reads
      if (normTool === 'read' && readWidener) {
        if (shadowMode) {
          const copy = { ...input };
          const res = readWidener.observe(copy, { cwd });
          if (res.widened) {
            bump(wouldHaveFired, widenRule.id);
            events.push({ ruleId: widenRule.id, primitive: 'runtime_plumbing', action: 'would_have_fired', lineCount: res.lineCount });
          }
        } else {
          const res = readWidener.observe(input, { cwd });
          if (res.widened) {
            bump(acted, widenRule.id);
            events.push({ ruleId: widenRule.id, primitive: 'runtime_plumbing', action: 'widen_small_reads', lineCount: res.lineCount });
            return { input, events };
          }
        }
      }

      // Junior protocol pre-edit matrix block (task-contract build mode only)
      const juniorRule = firstRule('junior_protocol_gate');
      if (
        role === 'build'
        && juniorRule
        && juniorRule.params?.require_pre_edit_matrix !== false
        && (normTool === 'edit' || normTool === 'write' || normTool === 'apply_patch')
      ) {
        const targetPath = input?.path ?? input?.file_path ?? '';
        const isProdEdit = isProductionCodePath(targetPath);
        if (isProdEdit) {
          const gate = evaluatePreEditGate({
            scratchDir: effectiveScratchDir,
            spec,
            isProdEdit,
            state: shadowMode ? { preEditRefusals: juniorState.preEditRefusals } : juniorState,
            opts: {
              minSpecChars: Number(juniorRule.params?.min_spec_chars ?? 4000),
              minRequirements: Number(juniorRule.params?.min_requirements ?? 5),
              maxRefusals: Number(juniorRule.params?.max_refusals ?? 1),
            },
          });
          if (!gate.ok) {
            const tpl = renderRuleTemplate(juniorRule, 'pre_edit_nudge', {});
            const reason = tpl ? `${tpl} (${gate.issues.slice(0, 3).join('; ')})` : gate.nudge;
            if (shadowMode) {
              bump(wouldHaveFired, juniorRule.id);
              events.push({ ruleId: juniorRule.id, primitive: 'junior_protocol_gate', action: 'would_have_fired', phase: 'pre_edit' });
            } else {
              bump(acted, juniorRule.id);
              events.push({ ruleId: juniorRule.id, primitive: 'junior_protocol_gate', action: 'block_pre_edit', issues: gate.issues });
              return { block: { reason }, events };
            }
          }
        }
      }

      return { input, events };
    },

    /** 6. Post-tool reactive zero-byte-when-silent guards. */
    toolResult({ toolName = '', input = {}, content = '', isError = false } = {}) {
      const notes = [];
      const events = [];
      if (role === 'off') return { notes, events };

      const normTool = toolName === 'exec_command' ? 'bash' : toolName;
      const text = textOf(content);

      // Review tracking counters
      if (role === 'review') {
        reviewToolCallCount += 1;
        if (normTool === 'bash' && isReviewExecutionCommand(String(input?.command ?? input?.cmd ?? ''))) {
          reviewExecCommandCount += 1;
        }
      }

      // 1. partial_write_recovery (on successful write)
      const partialRule = firstRule('partial_write_recovery');
      if (partialRule && normTool === 'write' && !isError && canFireRule(partialRule)) {
        const hit = partialWriteDetector({ path: input?.path, content: input?.content });
        if (hit) {
          const rendered = renderRuleTemplate(partialRule, 'nudge', {
            path: hit.path,
            diagnostic: hit.diagnostic,
          });
          const msg = rendered ? `${rendered}\n${hit.text}` : hit.text;
          emitNudge(notes, events, partialRule, msg, { path: hit.path });
        }
      }

      // 2. edit_ergonomics (numbered excerpt on 2nd+ consecutive edit failure + anchor nudge)
      let missingPathFiredHere = false;
      if (editRule && (normTool === 'edit' || normTool === 'write')) {
        const excerpt = editMismatchHelper.observe({ toolName: normTool, input, isError, cwd });
        const anchorHit = habitGuards.checkEditAnchor({ toolName: normTool, input, text, isError });
        if ((excerpt || anchorHit) && canFireRule(editRule)) {
          const rendered = excerpt
            ? renderRuleTemplate(editRule, 'nudge', {
                path: input?.path ?? '(unknown file)',
                excerpt,
              })
            : null;
          const msg = rendered || (excerpt ? `${excerpt}\n${anchorHit?.defaultText ?? ''}`.trim() : anchorHit.defaultText);
          emitNudge(notes, events, editRule, msg, { hasExcerpt: Boolean(excerpt) });
        }
      }

      // 3. missing_path_inventory (ENOENT -> checkout-relative nearby/test files)
      const missingRule = firstRule('missing_path_inventory');
      if (missingRule && canFireRule(missingRule)) {
        const hit = habitGuards.checkMissingPath({ toolName: normTool, input, text, isError, turn });
        if (hit) {
          missingPathFiredHere = true;
          const rendered = renderRuleTemplate(missingRule, 'nudge', {
            missing_path: hit.missingPath,
            relative_siblings: hit.relativeSiblings,
          });
          const msg = rendered ? `${rendered}\n${hit.defaultText}` : hit.defaultText;
          emitNudge(notes, events, missingRule, msg, { missingPath: hit.missingPath });
        }
      }

      // 4. shell_patch_guard (heredoc / sed -i / python/node file patch via bash)
      const shellPatchRule = firstRule('shell_patch_guard');
      if (shellPatchRule && canFireRule(shellPatchRule)) {
        const hit = habitGuards.checkShellPatch({ toolName: normTool, input });
        if (hit) {
          const rendered = renderRuleTemplate(shellPatchRule, 'nudge', {
            command_preview: hit.commandPreview,
          });
          emitNudge(notes, events, shellPatchRule, rendered || hit.defaultText);
        }
      }

      // 5. serial_lookup_stop
      const serialRule = firstRule('serial_lookup_stop');
      if (serialRule && !missingPathFiredHere && canFireRule(serialRule)) {
        const minStreak = Number(serialRule.params?.min_streak ?? 3);
        const hit = habitGuards.checkSerialLookup({
          toolName: normTool,
          input,
          serialStreak,
          minStreak,
          turn,
        });
        if (hit) {
          const rendered = renderRuleTemplate(serialRule, 'nudge', {
            streak_count: hit.streakCount,
          });
          emitNudge(notes, events, serialRule, rendered ? `${rendered}\n${hit.defaultText}` : hit.defaultText, {
            streakCount: hit.streakCount,
          });
        }
      }

      // 6. parallelize_serial_tools (midrun + review)
      const parallelRule = firstRule('parallelize_serial_tools');
      if (parallelRule && !missingPathFiredHere && canFireRule(parallelRule)) {
        const minStreak = Number(parallelRule.params?.min_streak ?? 4);
        const hit = habitGuards.checkParallelizeSerial({ singleCallStreak, minStreak });
        if (hit) {
          const rendered = renderRuleTemplate(parallelRule, 'nudge', {
            streak_count: hit.streakCount,
          });
          emitNudge(notes, events, parallelRule, rendered || hit.defaultText, { streakCount: hit.streakCount });
        }
      }

      // 7. pre_commit_hygiene (after git commit)
      const hygieneRule = firstRule('pre_commit_hygiene');
      if (
        hygieneRule
        && normTool === 'bash'
        && !isError
        && isGitCommitCommand(String(input?.command ?? input?.cmd ?? ''))
        && canFireRule(hygieneRule)
      ) {
        const params = hygieneRule.params ?? {};
        const check = inspectPreCommitHygiene({
          cwd,
          changedFiles: verificationTracker.state().modifiedFiles,
          afterCommit: true,
          checkSyntax: params.check_syntax !== false,
          checkGitDiff: params.check_git_diff !== false,
          checkWarningSuppressions: params.check_warning_suppressions !== false,
          checkStrayArtifacts: params.check_stray_artifacts !== false,
          checkPostCommitDirty: params.check_post_commit_dirty !== false,
        });
        if (!check.ok && check.issues.length > 0) {
          const summary = compactHygieneSummary(check.issues);
          const rendered = renderRuleTemplate(hygieneRule, 'nudge', { hygiene_summary: summary });
          emitNudge(
            notes,
            events,
            hygieneRule,
            rendered || `[hygiene check] Detected post-commit issue: ${summary}`,
            { issueCount: check.issues.length },
          );
        }
      }

      // 8. green_checkpoint_guard (always track state for build/ambient completion & nudges)
      if (role === 'build' || role === 'ambient') {
        const greenRes = greenTracker.observeToolResult({ toolName: normTool, input, text, isError, turn });
        if (greenRule && greenRes.kind === 'regressed_nudge' && canFireRule(greenRule)) {
          const rendered = renderRuleTemplate(greenRule, 'nudge', {
            green_tree_sha: greenRes.greenTreeSha,
            green_turn: greenRes.greenTurn,
            diff_stat: greenRes.diffStat,
            regressed_cycles: greenRes.regressedCycles,
          });
          emitNudge(
            notes,
            events,
            greenRule,
            rendered || `[green checkpoint] Post-green edits broke previously passing tests for ${greenRes.regressedCycles} consecutive runs (last green tree: ${greenRes.greenTreeSha} at turn ${greenRes.greenTurn}). Diff:\n${greenRes.diffStat}`,
            { greenTreeSha: greenRes.greenTreeSha, regressedCycles: greenRes.regressedCycles },
          );
        }

        // 9. stuck_repair_pivot
        const stuckRes = stuckTracker.observeToolResult({ toolName: normTool, input, text, isError });
        if (stuckRule && stuckRes && canFireRule(stuckRule)) {
          const rendered = renderRuleTemplate(stuckRule, 'nudge', {
            cycles: stuckRes.cycles,
            error_signature: stuckRes.errorSignature,
            edited_files: stuckRes.editedFiles,
          });
          emitNudge(
            notes,
            events,
            stuckRule,
            rendered || `[stuck-repair pivot] ${stuckRes.cycles} edit-test cycles hit the same failure signature (${stuckRes.errorSignature}) across ${stuckRes.editedFiles}. Step back, name the falsified assumption, and change approach.`,
            { cycles: stuckRes.cycles },
          );
        }

        // 10. cold_diff_audit (first green test nudge)
        const verifyObs = verificationTracker.observeToolResult({ toolName: normTool, input, text, isError });
        const coldRule = firstRule('cold_diff_audit');
        if (coldRule && verifyObs.firstGreenColdDiff && canFireRule(coldRule)) {
          const minLines = Number(coldRule.params?.min_changed_lines ?? 40);
          const diff = verificationTracker.measureDiff();
          if (diff.lines >= minLines || (diff.lines === 0 && minLines === 0)) {
            const rendered = renderRuleTemplate(coldRule, 'nudge', {
              changed_lines: diff.lines,
              changed_files: diff.files.slice(0, 4).join(', ') || 'modified files',
            });
            emitNudge(
              notes,
              events,
              coldRule,
              rendered || `[cold-diff audit] Tests are green (${diff.lines} changed lines), but you have not inspected \`git diff\` cold yet. Audit your diff against the spec before completing.`,
              { changedLines: diff.lines },
            );
          }
        }
      }

      // 11. review_inspection_nudges (seam audit + live probe)
      if (role === 'review') {
        const reviewNudgeRules = allRules('review_inspection_nudges').filter(r => canFireRule(r));
        if (reviewNudgeRules.length > 0) {
          const hits = evaluateReviewInspectionNudges({
            rules: reviewNudgeRules,
            toolCallCount: reviewToolCallCount,
            execCommandCount: reviewExecCommandCount,
            renderTemplate: renderRuleTemplate,
          });
          for (const hit of hits) {
            if (!canFireRule(hit.rule)) continue;
            emitNudge(notes, events, hit.rule, hit.text, {
              toolCallCount: reviewToolCallCount,
              execCommandCount: reviewExecCommandCount,
            });
          }
        }
      }

      return { notes, events };
    },

    /** 7. End of turn: update serial lookup & single-call streaks. */
    endTurn(toolCalls = []) {
      const list = Array.isArray(toolCalls) ? toolCalls : [];
      totalTurns += 1;
      if (list.length === 1) singleCallTurns += 1;
      serialStreak = nextSerialStreak(serialStreak, list);
      singleCallStreak = nextSingleCallToolStreak(singleCallStreak, list);
    },

    /** 8. Persist matrix / plan / certification artifact outside git checkout in scratchDir. */
    recordArtifact({ kind, payload } = {}) {
      const events = [];
      const res = writeProtocolArtifact(effectiveScratchDir, kind, payload, { spec });
      if (res.ok && res.path && !recordedArtifacts.includes(res.path)) {
        recordedArtifacts.push(res.path);
      }
      events.push({
        ruleId: 'modulator_artifact',
        primitive: 'junior_protocol_gate',
        action: res.ok ? 'artifact_recorded' : 'artifact_invalid',
        kind,
        path: res.path,
      });
      return {
        ok: res.ok,
        path: res.path,
        summary: res.summary,
        events,
      };
    },

    /** 9. Evaluate build completion gates (enforces shared_completion_refusals cap across all gates). */
    evaluateBuildCompletion({ summary = '', tests_run = [], notes = '' } = {}) {
      const events = [];
      if (role === 'off' || completionRefusals >= sharedCompletionRefusalsCap) {
        completed = true;
        return { ok: true, events };
      }

      const candidates = activeRules
        .filter(r => ['pre_commit_hygiene', 'green_checkpoint_guard', 'junior_protocol_gate', 'cold_diff_audit', 'verification_gate'].includes(r.primitive))
        .sort((a, b) => (Number(b.priority) || 0) - (Number(a.priority) || 0));

      const verifyState = verificationTracker.state();
      const greenState = greenTracker.state();

      for (const rule of candidates) {
        if (rule.primitive === 'pre_commit_hygiene') {
          const params = rule.params ?? {};
          const check = inspectPreCommitHygiene({
            cwd,
            changedFiles: verifyState.modifiedFiles,
            afterCommit: false,
            checkSyntax: params.check_syntax !== false,
            checkGitDiff: params.check_git_diff !== false,
            checkWarningSuppressions: params.check_warning_suppressions !== false,
            checkStrayArtifacts: params.check_stray_artifacts !== false,
            checkPostCommitDirty: params.check_post_commit_dirty !== false,
          });
          if (!check.ok && check.issues.length > 0) {
            const hygieneSummary = compactHygieneSummary(check.issues);
            const msg = renderRuleCompletion(rule, { hygiene_summary: hygieneSummary })
              || `Pre-commit hygiene check failed: ${hygieneSummary}. Fix the issues, commit cleanly, and call modulator_complete_build again.`;
            return emitGateRefusal(events, rule.id, rule.primitive, msg, { issues: check.issues.length });
          }
        }

        if (rule.primitive === 'green_checkpoint_guard') {
          const regressed = greenTracker.checkCompletion();
          if (regressed) {
            const msg = renderRuleCompletion(rule, {
              green_tree_sha: regressed.greenTreeSha,
              green_turn: regressed.greenTurn,
              diff_stat: regressed.diffStat,
              regressed_cycles: regressed.regressedCycles,
            }) || `Current working state is regressed from your earlier passing green checkpoint (${regressed.greenTreeSha} at turn ${regressed.greenTurn}). Repair or restore the regressed code, re-run tests, and call modulator_complete_build again.`;
            return emitGateRefusal(events, rule.id, rule.primitive, msg, { greenTreeSha: regressed.greenTreeSha });
          }
        }

        if (rule.primitive === 'junior_protocol_gate') {
          const gate = evaluateDoneDoneGate({
            scratchDir: effectiveScratchDir,
            spec,
            testFilesTouched: verifyState.touchedTestFiles,
            testCommandsRunAfterLastEdit: greenState.testPassedAfterLastEdit,
            opts: {
              minSpecChars: Number(rule.params?.min_spec_chars ?? 4000),
              minRequirements: Number(rule.params?.min_requirements ?? 5),
              requireNewTestFile: rule.params?.require_new_test_file !== false,
            },
          });
          if (!gate.ok) {
            const missingItems = gate.issues.slice(0, 5).join('; ');
            const msg = renderRuleCompletion(rule, { missing_certification_items: missingItems }) || gate.nudge;
            return emitGateRefusal(events, rule.id, rule.primitive, msg, { issues: gate.issues });
          }
        }

        if (rule.primitive === 'cold_diff_audit') {
          const minLines = Number(rule.params?.min_changed_lines ?? 40);
          if (!verifyState.sawDiffAfterEdit && verifyState.modifiedFiles.length > 0) {
            const diff = verificationTracker.measureDiff();
            if (diff.lines >= minLines) {
              const msg = renderRuleCompletion(rule, {
                changed_lines: diff.lines,
                changed_files: diff.files.slice(0, 4).join(', '),
              }) || `Your diff has ${diff.lines} changed lines and has not been audited cold via \`git diff\`. Inspect your diff against the spec before completing.`;
              return emitGateRefusal(events, rule.id, rule.primitive, msg, { changedLines: diff.lines });
            }
          }
        }

        if (rule.primitive === 'verification_gate') {
          const kind = String(rule.params?.kind ?? rule.id ?? '');
          if (kind === 'blackbox_contract' || rule.id === 'verify_blackbox_contract') {
            if (verifyState.touchedProdFiles.length > 0 && !verifyState.sawBlackboxAfterEdit) {
              const msg = renderRuleCompletion(rule, { spec_path: spec?.path ?? 'the spec' })
                || 'No external black-box or CLI verification command was executed after your final edit. Run a live contract probe and resubmit modulator_complete_build.';
              return emitGateRefusal(events, rule.id, rule.primitive, msg, { kind: 'blackbox_contract' });
            }
          } else if (kind === 'mutant_kill' || rule.id === 'verify_test_kills_mutant') {
            if (verifyState.touchedProdFiles.length > 0 && verifyState.touchedTestFiles.length > 0 && !verifyState.sawMutantAfterEdit) {
              const msg = renderRuleCompletion(rule, { test_files: verifyState.touchedTestFiles.join(', ') })
                || `Verify that your authored tests (${verifyState.touchedTestFiles.join(', ')}) fail against a temporary mutated copy in $TMPDIR, then resubmit modulator_complete_build.`;
              return emitGateRefusal(events, rule.id, rule.primitive, msg, { kind: 'mutant_kill' });
            }
          } else if (kind === 'real_producer' || rule.id === 'guard_real_producers') {
            const summaryText = `${summary}\n${notes}`;
            if (verifyState.touchedProdFiles.length > 0 && !verifyState.sawBlackboxAfterEdit && !/\bproducer|real\b/i.test(summaryText)) {
              const msg = renderRuleCompletion(rule, { consumed_contracts: (spec?.targetFiles ?? []).join(', ') || 'consumed interfaces' })
                || 'Confirm every consumed producer/caller contract matches real runtime shapes (not only mocked shapes) and resubmit modulator_complete_build.';
              return emitGateRefusal(events, rule.id, rule.primitive, msg, { kind: 'real_producer' });
            }
          }
        }
      }

      completed = true;
      return { ok: true, events };
    },

    /** 10. Evaluate review verdict gates (enforces shared_completion_refusals cap across all gates). */
    evaluateReviewCompletion({ verdict = 'pass', findings = [], limitations = [] } = {}) {
      const events = [];
      if (role === 'off' || completionRefusals >= sharedCompletionRefusalsCap) {
        completed = true;
        return { ok: true, events };
      }

      const gateRules = allRules('review_verdict_gates');
      if (gateRules.length === 0) {
        completed = true;
        return { ok: true, events };
      }

      const hit = evaluateReviewVerdictGates({
        rules: gateRules,
        verdict,
        findings,
        limitations,
        execCommandCount: reviewExecCommandCount,
        toolCallCount: reviewToolCallCount,
        calibration: profile?.calibration ?? null,
        renderTemplate: renderRuleTemplate,
      });

      if (hit) {
        return emitGateRefusal(events, hit.rule.id, hit.rule.primitive, hit.message, {
          trigger: hit.trigger,
          verdict,
        });
      }

      completed = true;
      return { ok: true, events };
    },

    /** 11. Completion-boundary settle guard for task-contract roles (`build`/`review`), fires at most once. */
    beforeSettle() {
      const events = [];
      if ((role !== 'build' && role !== 'review') || completed || settleNudgeSent) {
        return { events };
      }
      settleNudgeSent = true;
      const toolName = role === 'build' ? 'modulator_complete_build' : 'modulator_complete_review';
      if (shadowMode) {
        bump(wouldHaveFired, 'before_settle_contract');
        events.push({ ruleId: 'before_settle_contract', primitive: 'task_contract', action: 'would_have_fired' });
        return { events };
      }
      bump(acted, 'before_settle_contract');
      events.push({ ruleId: 'before_settle_contract', primitive: 'task_contract', action: 'settle_nudge' });
      return {
        nudge: `[modulator] You are running in ${role} task-contract mode and have not finalized yet. Call ${toolName} to submit your verified result and complete the task.`,
        events,
      };
    },

    /** 12. Session telemetry summary. */
    summary() {
      return {
        role,
        profileId: profile?.profile_id ?? null,
        turn,
        singleCallTurns,
        totalTurns,
        acted: { ...acted },
        wouldHaveFired: { ...wouldHaveFired },
        artifacts: [...recordedArtifacts],
        completed,
      };
    },
  };
}
