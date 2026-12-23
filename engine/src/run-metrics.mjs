// Parses `pi --mode json` JSONL event streams (or in-memory Pi session event arrays)
// into structured run metrics: turns, tool calls, tokens, cache hit share, cost,
// modulator intervention vs artifact counts, injected byte breakdowns, and
// build/review task-contract completion status.

export const INJECTED_BYTES_DEFINITION = Object.freeze({
  summary:
    'UTF-8 byte length of modulator guidance text captured in Pi JSONL events, split into startInjectedBytes and midSessionInjectedBytes.',
  startInjectedBytes:
    'Session-start custom messages recorded in JSONL (modulator-env-facts, modulator-start-text, modulator-turn0). Static systemPromptOptions.sections not emitted into Pi JSONL are not included unless explicitly logged as a start-text event.',
  midSessionInjectedBytes:
    'Mid-session messages delivered during turns: appended tool-result notes, blocked tool_call refusal messages, completion-gate refusal messages, and deduplicated modulator-settle nudges.',
  excludedFromInjectedBytes:
    'Shadow would_have_fired telemetry, zero-byte input rewrites and checkpoints, and artifact records (modulator_artifact / artifact_recorded / artifact_invalid / record_artifact).',
  interventionActionsVsArtifacts:
    'acted / interventionCount counts only behavioral interventions and gates; artifactRecords / artifactRecordCount counts modulator_artifact storage events separately.',
  cacheHitShare:
    'cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens), or null when total prompt tokens are 0.',
});

export function textBlocks(content) {
  if (typeof content === 'string') return content ? [content] : [];
  if (!Array.isArray(content)) return content == null ? [] : [String(content)];
  return content
    .filter(b => b && b.type === 'text')
    .map(b => String(b.text ?? ''));
}

export function isShadowAction(action) {
  return action === 'would_have_fired' || action === 'would have fired';
}

export function isArtifactAction(action, ruleId = null) {
  return (
    action === 'artifact_recorded'
    || action === 'artifact_invalid'
    || action === 'record_artifact'
    || ruleId === 'modulator_artifact'
  );
}

export function isNonNoteAction(action, ruleId = null) {
  return (
    isShadowAction(action)
    || isArtifactAction(action, ruleId)
    || action === 'normalize_overlapping_edits'
    || action === 'widen_small_reads'
    || action === 'fold_edits'
    || action === 'normalize_input'
    || action === 'rewrite_input'
    || action === 'checkpoint'
  );
}

export function inferBlockedRuleId(firstText) {
  if (!firstText) return null;
  if (firstText.startsWith('[safety] Refused broad recursive traversal')) {
    return 'broad_traversal_guard';
  }
  if (
    firstText.startsWith('[junior-protocol pre-edit matrix]')
    || firstText.startsWith('[junior-protocol pre-edit gate]')
  ) {
    return 'structured_junior_protocol';
  }
  return null;
}

export function computeCacheHitShare({
  inputTokens = 0,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
} = {}) {
  const input = Math.max(0, Number(inputTokens) || 0);
  const cacheRead = Math.max(0, Number(cacheReadTokens) || 0);
  const cacheWrite = Math.max(0, Number(cacheWriteTokens) || 0);
  const denom = input + cacheRead + cacheWrite;
  if (denom <= 0) return null;
  return Math.round((cacheRead / denom) * 10000) / 10000;
}

export function sumCounterMap(map) {
  if (!map || typeof map !== 'object') return 0;
  let total = 0;
  for (const val of Object.values(map)) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) total += n;
  }
  return total;
}

/**
 * Separate modulator artifact storage records (e.g. `modulator_artifact`) from
 * behavioral intervention actions (`acted`), handling both reconciled and legacy
 * v0.1 `result.json` payloads.
 */
export function splitActedAndArtifacts(rawActed = {}, rawArtifacts = null) {
  const acted = {};
  const artifactRecords = {};

  if (rawArtifacts && typeof rawArtifacts === 'object') {
    for (const [key, val] of Object.entries(rawArtifacts)) {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) {
        artifactRecords[key] = (artifactRecords[key] ?? 0) + n;
      }
    }
  }

  if (rawActed && typeof rawActed === 'object') {
    for (const [key, val] of Object.entries(rawActed)) {
      const n = Number(val);
      if (!Number.isFinite(n) || n <= 0) continue;
      if (isArtifactAction(key, key)) {
        if (!rawArtifacts || !(key in rawArtifacts)) {
          artifactRecords[key] = (artifactRecords[key] ?? 0) + n;
        }
      } else {
        acted[key] = (acted[key] ?? 0) + n;
      }
    }
  }

  return {
    acted,
    artifactRecords,
    interventionCount: sumCounterMap(acted),
    artifactRecordCount: sumCounterMap(artifactRecords),
  };
}

// The extension appends one trailing text block per nudge. Other blocks belong to
// the tool itself, even when an input rewrite or shadow event was also recorded.
function toolInterventions(msg) {
  const toolName = String(msg.toolName ?? 'tool');
  const events = msg.details?.modulator;
  if (!Array.isArray(events) || !events.length) {
    if (!msg.isError) return [];
    const text = textBlocks(msg.content)[0] ?? '';
    const ruleId = inferBlockedRuleId(text);
    return ruleId ? [{ ruleId, primitive: ruleId, action: 'block', toolName, text }] : [];
  }
  const blocks = textBlocks(msg.content);
  const refusal = msg.isError && ['modulator_complete_build', 'modulator_complete_review'].includes(toolName);
  const entries = events.filter(e => e?.ruleId || e?.id).map(e => ({
    ruleId: String(e.ruleId ?? e.id),
    primitive: e.primitive ? String(e.primitive) : null,
    action: String(e.action ?? 'nudge'),
    toolName,
    text: '',
  }));
  const notes = entries.filter(e => !isNonNoteAction(e.action, e.ruleId));
  const gate = notes.find(e => e.action === 'refuse_completion') ?? (refusal ? notes[0] : null);
  if (gate) {
    gate.text = blocks.join('\n\n');
  } else {
    const appended = blocks.slice(Math.max(1, blocks.length - notes.length));
    for (const [index, text] of appended.entries()) notes[index].text = text;
  }
  return entries;
}

const START_RULES = new Map([
  ['modulator-env-facts', 'env_fact_sheet'],
  ['modulator-start-text', 'start_text'],
  ['modulator-turn0', 'turn0_rule'],
]);

/**
 * Aggregate metrics from an iterable of parsed Pi JSONL event objects.
 *
 * @param {Iterable<object>} events
 */
export function metricsFromEvents(events, { onEvent, onIntervention } = {}) {
  const m = {
    turns: 0,
    singleCallTurns: 0,
    toolCalls: 0,
    errors: 0,
    lastStopReason: null,
    lastErrorMessage: null,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cacheHitShare: null,
    costUsd: 0,
    acted: {},
    interventionCount: 0,
    artifactRecords: {},
    artifactRecordCount: 0,
    wouldHaveFired: {},
    injectedBytes: 0,
    startInjectedBytes: 0,
    midSessionInjectedBytes: 0,
    injectedMessages: 0,
    startMessages: 0,
    midSessionMessages: 0,
    reviewVerdict: null,
    reviewFindingsCount: 0,
    buildCompleted: false,
  };

  const add = (map, id) => {
    if (!id) return;
    map[id] = (map[id] ?? 0) + 1;
  };

  function record({ ruleId, primitive = ruleId, action, toolName = null, text }, start = false) {
    const shadow = isShadowAction(action);
    const isArtifact = !shadow && isArtifactAction(action, ruleId);
    const phase = shadow ? 'shadow' : isArtifact ? 'artifact' : start ? 'start' : 'mid_session';
    add(shadow ? m.wouldHaveFired : isArtifact ? m.artifactRecords : m.acted, ruleId);
    const bytes = Buffer.byteLength(text, 'utf8');
    m.injectedBytes += bytes;
    if (bytes) {
      m.injectedMessages += 1;
      if (start) {
        m.startInjectedBytes += bytes;
        m.startMessages += 1;
      } else {
        m.midSessionInjectedBytes += bytes;
        m.midSessionMessages += 1;
      }
    }
    onIntervention?.({ ruleId, primitive, action, phase, shadow, isArtifact, toolName, bytes, text });
  }

  const seenSettleTextsInTurn = new Set();
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    onEvent?.(event);
    if (event.type === 'turn_end') {
      m.turns += 1;
      seenSettleTextsInTurn.clear();
      continue;
    }
    const msg = event.type === 'message_end' ? event.message : null;
    const custom = msg?.role === 'custom' ? msg
      : event.type === 'entry_appended' && event.entry?.type === 'custom_message' ? event.entry : null;
    if (custom?.customType === 'modulator-settle') {
      const text = textBlocks(custom.content).join('\n\n');
      if (!seenSettleTextsInTurn.has(text)) {
        seenSettleTextsInTurn.add(text);
        record({ ruleId: 'before_settle_contract', action: 'settle_nudge', text });
      }
    }
    if (!msg) continue;
    if (msg.role === 'custom' && START_RULES.has(msg.customType)) {
      record({ ruleId: START_RULES.get(msg.customType), action: 'inject', text: textBlocks(msg.content).join('\n\n') }, true);
    }

    if (msg.role === 'assistant') {
      const content = Array.isArray(msg.content) ? msg.content : [];
      const calls = content.filter(b => b?.type === 'toolCall').length;
      m.toolCalls += calls;
      if (calls === 1) m.singleCallTurns += 1;
      if (typeof msg.stopReason === 'string' && msg.stopReason) {
        m.lastStopReason = msg.stopReason;
      }
      if (msg.stopReason === 'error') {
        m.errors += 1;
        if (typeof msg.errorMessage === 'string' && msg.errorMessage) {
          m.lastErrorMessage = msg.errorMessage;
        }
      }
      const u = msg.usage ?? {};
      m.inputTokens += Number(u.input ?? 0);
      m.outputTokens += Number(u.output ?? 0);
      m.cacheReadTokens += Number(u.cacheRead ?? 0);
      m.cacheWriteTokens += Number(u.cacheWrite ?? 0);
      m.costUsd += Number(u.cost?.total ?? 0);
      continue;
    }

    if (msg.role === 'toolResult') {
      for (const entry of toolInterventions(msg)) record(entry);
      const { toolName, isError, details } = msg;
      if (toolName === 'modulator_complete_build' && !isError && details?.ok === true) {
        m.buildCompleted = true;
      }
      if (toolName === 'modulator_complete_review' && !isError && details?.ok === true) {
        if (typeof details.verdict === 'string' && details.verdict) {
          m.reviewVerdict = details.verdict;
        }
        if (Array.isArray(details.findings)) {
          m.reviewFindingsCount = details.findings.length;
        }
      }
    }
  }

  m.costUsd = Math.round(m.costUsd * 1e6) / 1e6;
  m.cacheHitShare = computeCacheHitShare(m);
  m.interventionCount = sumCounterMap(m.acted);
  m.artifactRecordCount = sumCounterMap(m.artifactRecords);
  return m;
}

export function* parseJsonl(jsonl) {
  for (const line of String(jsonl ?? '').split('\n')) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line);
    } catch {
      // Ignore partial or non-JSON diagnostic lines.
    }
  }
}

export function metricsFromJsonl(jsonl, options) {
  return metricsFromEvents(parseJsonl(jsonl), options);
}

export function classifyExitReason({
  code = 0,
  signal = null,
  timedOut = false,
  lastStopReason = null,
} = {}) {
  if (timedOut) return 'timeout';
  if (signal || code === 143 || code === 137) {
    return 'signal_terminated';
  }
  if (code != null && code !== 0) return 'nonzero_exit';
  if (lastStopReason === 'error') return 'api_error';
  if (lastStopReason === 'aborted' || lastStopReason === 'length') return lastStopReason;
  return 'completed';
}

// Both the summary and the timeline must use the same source of truth. Older
// runs may have no log, or may record artifacts only in the legacy acted map.
export function reconcileRunMetrics(result, events) {
  const legacy = splitActedAndArtifacts(result.acted, result.artifactRecords);
  const split = splitActedAndArtifacts(
    events?.acted ?? legacy.acted,
    events?.artifactRecordCount ? events.artifactRecords : legacy.artifactRecords,
  );
  const normalized = { ...result, ...split };
  for (const field of [
    'injectedBytes', 'startInjectedBytes', 'midSessionInjectedBytes',
    'injectedMessages', 'startMessages', 'midSessionMessages',
  ]) {
    normalized[field] = Number(events?.[field] ?? result[field] ?? 0);
  }
  normalized.wouldHaveFired = events?.wouldHaveFired ?? result.wouldHaveFired ?? {};
  normalized.timedOut = Boolean(result.timedOut);
  normalized.infraError = !normalized.timedOut && Boolean(result.infraError);
  normalized.exitReason = result.exitReason ?? classifyExitReason({
    code: result.piExitCode, signal: result.piSignal,
    timedOut: normalized.timedOut, lastStopReason: result.lastStopReason,
  });
  if (normalized.timedOut || normalized.infraError || normalized.exitReason !== 'completed') {
    normalized.pass = false;
  }
  if (result.cacheHitShare === undefined) normalized.cacheHitShare = computeCacheHitShare(result);
  return normalized;
}

// Only project phase metrics and outcome fields into shareable summaries.
export function normalizePhases(rawPhases) {
  if (!rawPhases || typeof rawPhases !== 'object') return null;
  const out = {};
  for (const stage of ['build', 'review', 'repair']) {
    const p = rawPhases[stage];
    if (!p || typeof p !== 'object') continue;
    const inputTokens = Number(p.inputTokens ?? 0);
    const outputTokens = Number(p.outputTokens ?? 0);
    const cacheReadTokens = Number(p.cacheReadTokens ?? 0);
    const cacheWriteTokens = Number(p.cacheWriteTokens ?? 0);
    out[stage] = {
      wallMs: Number(p.wallMs ?? 0),
      budgetMs: p.budgetMs != null ? Number(p.budgetMs) : null,
      turns: Number(p.turns ?? 0),
      toolCalls: Number(p.toolCalls ?? 0),
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      cacheHitShare: p.cacheHitShare !== undefined
        ? p.cacheHitShare
        : computeCacheHitShare({ inputTokens, cacheReadTokens, cacheWriteTokens }),
      costUsd: Number(p.costUsd ?? 0),
      injectedBytes: Number(p.injectedBytes ?? 0),
      startInjectedBytes: Number(p.startInjectedBytes ?? 0),
      midSessionInjectedBytes: Number(p.midSessionInjectedBytes ?? 0),
      exitCode: p.exitCode ?? null,
      signal: p.signal ?? null,
      timedOut: Boolean(p.timedOut),
      exitReason: p.exitReason ?? (p.skipped ? 'skipped' : p.timedOut ? 'timeout' : 'completed'),
      skipped: Boolean(p.skipped),
      skippedReason: p.skippedReason ?? null,
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}
