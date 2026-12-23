// Minimal contract-compliant stub/mock helpers and interface assertion utilities.
// Lets Wave 1 tracks (1A–1F) build and test independently against `src/contracts/` + `schema/`.

import { createHash } from 'node:crypto';
import {
  DEFAULT_BUDGETS,
  DEFAULT_CAPABILITIES,
  DEFAULT_CONFLICT_RESOLUTION,
  ENGINE_CONTRACT_VERSION,
  SCHEMA_VERSIONS,
} from './constants.mjs';
import { matchesModelCondition, normalizeModelId } from './model-id.mjs';
import { commandMatch, globMatch, interpolateFacts } from './patterns.mjs';
import { createRegistry } from './registry.mjs';
import {
  checkRuleCapabilities,
  validateAdapterCapabilities,
  validateEvent,
  validateRecord,
  validateRulePacksForActivation,
} from './validators.mjs';

function assertFunctions(obj, methods, label) {
  if (!obj || typeof obj !== 'object') {
    throw new TypeError(`${label}: expected object`);
  }
  for (const name of methods) {
    if (typeof obj[name] !== 'function') {
      throw new TypeError(`${label}: missing required method "${name}()"`);
    }
  }
}

export function assertImplementsRegistry(obj) {
  assertFunctions(
    obj,
    [
      'registerDetector',
      'getDetector',
      'hasDetector',
      'listDetectors',
      'registerTransform',
      'getTransform',
      'hasTransform',
      'listTransforms',
      'registerFact',
      'hasFact',
      'listFacts',
      'validateDetectorParams',
      'validateTransformParams',
    ],
    'RegistryInterface',
  );
  return true;
}

export function assertImplementsEngine(obj) {
  assertFunctions(obj, ['evaluate', 'reportDelivery', 'getRecords', 'explain'], 'EngineInterface');
  if (typeof obj.version !== 'string' || !obj.version) {
    throw new TypeError('EngineInterface: missing string "version" property');
  }
  return true;
}

export function assertImplementsAdapter(obj) {
  assertFunctions(obj, ['getCapabilities', 'applyDecision'], 'AdapterInterface');
  return true;
}

export function assertImplementsRecordSink(obj) {
  assertFunctions(obj, ['write', 'readAll'], 'RecordSinkInterface');
  return true;
}

/**
 * Create a minimal schema-valid AdapterCapabilities object with optional overrides.
 */
export function createStubAdapterCapabilities(overrides = {}) {
  const merged = {
    schema_version: SCHEMA_VERSIONS.ADAPTER_CAPABILITIES,
    adapter_id: overrides.adapter_id ?? 'stub-adapter',
    adapter_version: overrides.adapter_version ?? '2.0.0',
    display_name: overrides.display_name ?? 'Contract Stub Adapter',
    capabilities: {
      ...DEFAULT_CAPABILITIES,
      ...(overrides.capabilities ?? {}),
    },
    storage: {
      artifact_dir_outside_checkout: true,
      local_records_default: true,
      ...(overrides.storage ?? {}),
    },
    budgets: {
      start: { ...DEFAULT_BUDGETS.start, ...(overrides.budgets?.start ?? {}) },
      mid_session: { ...DEFAULT_BUDGETS.mid_session, ...(overrides.budgets?.mid_session ?? {}) },
      retries: { ...DEFAULT_BUDGETS.retries, ...(overrides.budgets?.retries ?? {}) },
      parent_task_limits: {
        ...DEFAULT_BUDGETS.parent_task_limits,
        ...(overrides.budgets?.parent_task_limits ?? {}),
      },
    },
    conflict_resolution: {
      ...DEFAULT_CONFLICT_RESOLUTION,
      ...(overrides.conflict_resolution ?? {}),
    },
  };
  const check = validateAdapterCapabilities(merged);
  if (!check.ok) {
    throw new Error(`Invalid stub adapter capabilities:\n- ${check.errors.join('\n- ')}`);
  }
  return merged;
}

/**
 * Create a minimal trusted registry populated with pure representative detectors, transforms, and facts
 * for contract testing and Wave 1 isolated unit tests.
 */
export function createStubRegistry() {
  return createRegistry({
    facts: [
      'facts',
      'nearby',
      'current',
      'regressed',
      'problems',
      'file',
      'parse_error',
      'share',
      'review_brief',
    ],
    detectors: [
      {
        name: 'always',
        description: 'Always matches the event.',
        supportsExpect: false,
        run: () => true,
      },
      {
        name: 'edit_applied',
        description: 'Matches a successful native edit or write tool result.',
        events: ['tool_result'],
        run: (ev) => ['edit', 'write'].includes(ev.tool) && ev.is_error === false,
      },
      {
        name: 'edit_did_not_match',
        description: 'Matches a failed edit due to target text mismatch.',
        events: ['tool_result'],
        providesFacts: ['current'],
        run: (ev) =>
          ev.tool === 'edit' &&
          ev.is_error === true &&
          /old\s?text|exact text|did not match/i.test(ev.output_excerpt ?? ''),
      },
      {
        name: 'edit_succeeded',
        description: 'Expectation detector confirming an edit succeeded on the same file.',
        events: ['tool_result'],
        run: (ev, _st, origin) =>
          ev.tool === 'edit' &&
          ev.is_error === false &&
          Boolean(ev.path) &&
          (!origin?.path || ev.path === origin.path),
      },
      {
        name: 'rollback_verified',
        description: 'Expectation detector confirming a passing rollback test run for the edited migration revision.',
        events: ['tool_result', 'finish'],
        run: (ev) =>
          Array.isArray(ev.observations?.test_runs) &&
          ev.observations.test_runs.some((tr) => tr.passed === true && /rollback|migrate/i.test(tr.command)),
      },
      {
        name: 'path_not_found',
        description: 'Matches ENOENT / missing file errors.',
        events: ['tool_result'],
        providesFacts: ['nearby'],
        run: (ev) => ev.is_error === true && /No such file or directory|ENOENT/.test(ev.output_excerpt ?? ''),
      },
      {
        name: 'path_found',
        description: 'Expectation detector confirming a follow-up read/lookup succeeded.',
        events: ['tool_result'],
        run: (ev) => ['read', 'grep', 'find', 'ls'].includes(ev.tool) && ev.is_error === false,
      },
      {
        name: 'single_call_streak',
        description: 'Matches when consecutive single-call turns reach `min`.',
        events: ['tool_result'],
        supportsExpect: false,
        params: {
          min: { type: 'integer', required: true, min: 2, max: 50 },
        },
        run: (_ev, state, params) => (state?.singleCallStreak ?? 0) >= (params?.min ?? 4),
      },
      {
        name: 'batched_turn',
        description: 'Expectation detector confirming multiple tool calls were issued in one turn.',
        events: ['tool_call', 'tool_result'],
        run: (ev) => (ev.turn_call_count ?? 1) >= 2,
      },
      {
        name: 'output_over',
        description: 'Matches tool outputs exceeding kb or line thresholds.',
        events: ['tool_result'],
        supportsExpect: false,
        params: {
          kb: { type: 'integer', min: 1, max: 10240 },
          lines: { type: 'integer', min: 1, max: 100000 },
        },
        run: (ev, _st, params) => {
          const byteLimit = params?.kb ? params.kb * 1024 : Infinity;
          const lineLimit = params?.lines ?? Infinity;
          return (ev.output_bytes ?? 0) >= byteLimit || (ev.output_lines ?? 0) >= lineLimit;
        },
      },
      {
        name: 'broad_traversal_blocked',
        description: 'Matches overly broad directory traversal calls before execution.',
        events: ['tool_call'],
        supportsExpect: false,
        run: (ev) => ev.tool === 'find' && (ev.path === '/' || ev.path === '..'),
      },
      {
        name: 'diff_not_reviewed',
        description: 'Matches a build finish attempt whose current diff has not been reviewed.',
        events: ['finish'],
        supportsExpect: false,
        run: (ev) => ev.finish_status === 'attempt' && Boolean(ev.observations?.git?.diff_sha256) && !ev.review_result,
      },
      {
        name: 'findings_resolved',
        description: 'Expectation detector confirming review returned pass with zero blocking findings.',
        events: ['finish'],
        run: (ev) =>
          ev.review_result?.verdict === 'pass' &&
          Array.isArray(ev.review_result.findings) &&
          ev.review_result.findings.every((f) => f.severity !== 'blocking'),
      },
      {
        name: 'typecheck_passed',
        description: 'Expectation detector confirming a passing TypeScript typecheck test run.',
        events: ['tool_result', 'finish'],
        run: (ev) =>
          Array.isArray(ev.observations?.test_runs) &&
          ev.observations.test_runs.some((tr) => tr.passed === true && /\btsc\b/.test(tr.command)),
      },
      {
        name: 'unimplemented_preview_detector',
        description: 'Declared detector with no runtime implementation (for testing fail-closed activation).',
        events: ['tool_result'],
        run: null,
      },
    ],
    transforms: [
      {
        name: 'compact_output',
        description: 'Compacts repetitive shell output while preserving errors.',
        targets: ['output'],
        params: {
          max_lines: { type: 'integer', min: 10, max: 10000 },
        },
        apply: (payload) => ({ ...payload, compacted: true }),
      },
      {
        name: 'store_and_reference',
        description: 'Stores oversized output outside the checkout and returns a bounded reference.',
        targets: ['output'],
        apply: (payload) => ({ ...payload, stored: true }),
      },
      {
        name: 'widen_small_read',
        description: 'Widens overly narrow read tool inputs on small files.',
        targets: ['input'],
        params: {
          max_file_lines: { type: 'integer', min: 50, max: 10000 },
        },
        apply: (payload) => ({ ...payload, widened: true }),
      },
    ],
  });
}

/**
 * Create a minimal in-memory record sink that validates every record against record.schema.json.
 * @returns {import('./types.mjs').RecordSinkInterface}
 */
export function createMemoryRecordSink() {
  const items = new Map();
  return {
    write(record) {
      const check = validateRecord(record);
      if (!check.ok) {
        throw new Error(`Refused invalid record:\n- ${check.errors.join('\n- ')}`);
      }
      items.set(record.record_id, structuredClone(record));
    },
    readAll() {
      return structuredClone([...items.values()]);
    },
  };
}

function boundedId(prefix, ...parts) {
  const id = [prefix, ...parts].join('-');
  if (id.length <= 128) return id;
  return `${prefix}-${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;
}

function traceForEvent(event) {
  const reasons = [];
  if (event.cancelled || event.finish_status === 'cancelled') reasons.push('cancelled');
  if (event.timed_out || event.finish_status === 'timeout') reasons.push('timeout');
  if (event.truncated) reasons.push('truncated_output');
  if (event.observations?.missing_observations?.length) reasons.push('missing_observations');
  if (event.incomplete_reason && !reasons.length) reasons.push('replay_gap');
  return {
    incomplete: reasons.length > 0,
    ...(reasons.length ? { incomplete_reasons: reasons } : {}),
    redacted: Boolean(event.redacted),
    replayable: !event.redacted,
  };
}

function actionInfoForRule(rule) {
  if (Object.hasOwn(rule.do, 'refuse')) {
    return {
      action_type: 'refuse',
      target: rule.when.event === 'tool_call' ? 'call' : 'finish',
      prompt_position: 'refusal',
      template: rule.do.refuse,
    };
  }
  if (Object.hasOwn(rule.do, 'change')) {
    const transform = typeof rule.do.change === 'string' ? rule.do.change : rule.do.change.transform;
    const transform_params = typeof rule.do.change === 'string' ? undefined : rule.do.change.params;
    return {
      action_type: 'change',
      target: rule.when.event === 'tool_call' ? 'input' : 'output',
      prompt_position: 'tool_result',
      transform,
      transform_params,
    };
  }
  if (Object.hasOwn(rule.do, 'review')) {
    return {
      action_type: 'review',
      target: 'review',
      prompt_position: 'subsession',
      template: rule.do.review,
    };
  }
  return {
    action_type: 'tell',
    target: rule.when.event === 'start' ? 'start' : 'output',
    prompt_position: rule.when.event === 'start' ? 'start_prefix' : 'turn_tail',
    template: rule.do.tell,
  };
}

/**
 * Minimal contract-compliant Engine stub for Wave 1 adapter/reporter tests.
 * Validates packs and events fail-closed and produces schema-valid decisions and records.
 * For asynchronous sinks, await flushRecords() before reading the sink or ending the session.
 */
export function createStubEngine({
  packs = [],
  approvedTeamDigests = [],
  registry = createStubRegistry(),
  capabilities = createStubAdapterCapabilities(),
  mode = 'active',
  recordSink = null,
} = {}) {
  const activation = validateRulePacksForActivation(packs, {
    registry,
    capabilities,
    approvedTeamDigests,
  });
  if (!activation.ok) {
    throw new Error(`Engine activation failed:\n- ${activation.errors.join('\n- ')}`);
  }

  const records = new Map();
  const sessionModels = new Map();
  let recordCounter = 0;
  let pendingWrite;
  let sinkError;

  function saveRecord(record) {
    if (sinkError) throw sinkError;
    if (recordSink) {
      // Keep synchronous sinks immediate and serialize asynchronous snapshots in emission order.
      const write = () => {
        if (!sinkError) return recordSink.write(structuredClone(record));
      };
      const result = pendingWrite ? pendingWrite.then(write) : write();
      if (result) {
        pendingWrite = Promise.resolve(result).catch((error) => {
          sinkError = error instanceof Error ? error : new Error('Record sink failed', { cause: error });
        });
      }
    }
    records.set(record.record_id, record);
  }

  function matchesRule(rule, event, model) {
    const w = rule.when;
    if (w.event !== event.type) return false;
    if (event.type === 'finish' && event.finish_status !== 'attempt') return false;
    if (w.role) {
      const roles = Array.isArray(w.role) ? w.role : [w.role];
      if (!roles.includes(event.role)) return false;
    }
    if (w.model && !matchesModelCondition(w.model, model)) return false;
    if (w.tool && !w.tool.includes(event.tool)) return false;
    if (w.path) {
      const pats = Array.isArray(w.path) ? w.path : [w.path];
      if (!event.path || !pats.some((p) => globMatch(p, event.path))) return false;
    }
    if (w.command) {
      const pats = Array.isArray(w.command) ? w.command : [w.command];
      if (!event.command || !pats.some((p) => commandMatch(p, event.command))) return false;
    }
    if (w.verdict && event.verdict !== w.verdict) return false;
    if (w.finish_kind && event.finish_kind !== w.finish_kind) return false;
    if (w.detector) {
      const det = registry.getDetector(w.detector);
      if (!det || typeof det.run !== 'function') return false;
      const out = det.run(event, {}, w.params);
      if (typeof out === 'boolean') return out;
      return Boolean(out?.matched);
    }
    return true;
  }

  return {
    version: ENGINE_CONTRACT_VERSION,

    evaluate(event) {
      const evCheck = validateEvent(event);
      if (!evCheck.ok) {
        throw new Error(`Invalid event:\n- ${evCheck.errors.join('\n- ')}`);
      }
      if (event.model) sessionModels.set(event.session_id, event.model);
      const model = sessionModels.get(event.session_id) ?? 'unknown-model';
      const normalizedModel = normalizeModelId(model);

      const actions = [];
      const emittedRecords = [];

      for (const resolved of activation.activeRules) {
        const { rule } = resolved;
        if (!matchesRule(rule, event, model)) continue;

        const info = actionInfoForRule(rule);
        const rendered = info.template
          ? interpolateFacts(info.template, event.observations?.facts ?? {})
          : { text: undefined, bytes: 0 };

        const recordId = boundedId('rec', event.session_id, ++recordCounter);
        const action = {
          record_id: recordId,
          rule_id: rule.id,
          pack_id: resolved.pack_id,
          pack_layer: resolved.pack_layer,
          pack_version: resolved.pack_version,
          action_type: info.action_type,
          target: info.target,
          ...(rendered.text !== undefined ? { message: rendered.text } : {}),
          ...(info.transform ? { transform: info.transform } : {}),
          ...(info.transform_params ? { transform_params: structuredClone(info.transform_params) } : {}),
          prompt_position: info.prompt_position,
          proposed_bytes: rendered.bytes,
        };
        actions.push(action);

        const rec = {
          schema_version: SCHEMA_VERSIONS.RECORD,
          record_id: recordId,
          session_id: event.session_id,
          phase: event.phase,
          role: event.role,
          mode,
          opportunity: {
            event_type: event.type,
            turn: event.turn,
            seq: event.seq,
            call_id: event.call_id ?? null,
            rule_id: rule.id,
            pack_id: resolved.pack_id,
            pack_layer: resolved.pack_layer,
            pack_version: resolved.pack_version,
            pack_digest: resolved.pack_digest,
            engine_version: ENGINE_CONTRACT_VERSION,
            model,
            ...(normalizedModel ? { normalized_model: normalizedModel } : {}),
            action_type: info.action_type,
            target: info.target,
            obligation_armed: Boolean(rule.expect),
            obligation_id: rule.expect ? boundedId('obl', event.session_id, rule.id, event.seq) : null,
          },
          decision: {
            status: 'selected',
            suppression_reason: null,
          },
          delivery: {
            status: 'proposed',
            injected_bytes: 0,
            proposed_bytes: rendered.bytes,
            prompt_position: info.prompt_position,
          },
          response: {
            status: rule.expect ? 'incomplete' : 'none',
            expected_within_turns: rule.expect?.within_turns ?? null,
          },
          cost: {
            direct: {
              injected_bytes: 0,
              elapsed_ms: event.observations?.elapsed_ms ?? null,
            },
            total: null,
          },
          trace: traceForEvent(event),
        };
        const recCheck = validateRecord(rec);
        if (!recCheck.ok) {
          throw new Error(`Stub engine built invalid record:\n- ${recCheck.errors.join('\n- ')}`);
        }
        saveRecord(rec);
        emittedRecords.push(structuredClone(rec));
      }

      return {
        session_id: event.session_id,
        turn: event.turn,
        seq: event.seq,
        mode,
        actions,
        records: emittedRecords,
      };
    },

    reportDelivery(outcomes) {
      if (!Array.isArray(outcomes)) throw new TypeError('Expected an array of delivery outcomes');
      const updates = new Map();
      for (const out of outcomes) {
        let recordId = out.record_id;
        if (recordId === undefined) {
          const pending = [...records.values()].filter((r) =>
            r.opportunity.rule_id === out.rule_id && r.delivery.status === 'proposed');
          if (pending.length !== 1) throw new Error(`Expected a unique pending record for "${out.rule_id}", supply record_id`);
          recordId = pending[0].record_id;
        }
        const rec = records.get(recordId);
        if (!rec || rec.opportunity.rule_id !== out.rule_id || rec.delivery.status !== 'proposed' || updates.has(recordId)) {
          throw new Error(`No matching pending delivery for record "${recordId}"`);
        }
        const next = structuredClone(rec);
        next.delivery.status = out.status;
        next.delivery.injected_bytes = out.injected_bytes;
        next.cost.direct.injected_bytes = out.injected_bytes;
        for (const field of ['failure_reason', 'stored_artifact_path', 'input_rewrite']) {
          if (Object.hasOwn(out, field)) next.delivery[field] = structuredClone(out[field]);
        }
        const check = validateRecord(next);
        if (!check.ok) throw new Error(`Invalid delivery for "${recordId}": ${check.errors.join(', ')}`);
        updates.set(recordId, next);
      }
      for (const next of updates.values()) saveRecord(next);
    },

    async flushRecords() {
      await pendingWrite;
      if (sinkError) throw sinkError;
    },

    getRecords() {
      return structuredClone([...records.values()]);
    },

    explain() {
      return structuredClone(activation.explain);
    },
  };
}

/**
 * Minimal contract-compliant Adapter stub for Wave 1 engine tests.
 * Respects silent/replay modes, checks capabilities fail-closed, and simulates delivery failures.
 */
export function createStubAdapter({
  capabilities = createStubAdapterCapabilities(),
  failOnRuleIds = [],
} = {}) {
  const capCheck = validateAdapterCapabilities(capabilities);
  if (!capCheck.ok) {
    throw new Error(`Invalid adapter capabilities:\n- ${capCheck.errors.join('\n- ')}`);
  }
  const failSet = new Set(failOnRuleIds);
  const deliveredLog = [];

  return {
    getCapabilities() {
      return structuredClone(capabilities);
    },

    applyDecision(decision, event) {
      const outcomes = [];
      for (const action of decision.actions ?? []) {
        const identity = { record_id: action.record_id, rule_id: action.rule_id };
        if (decision.mode === 'silent' || decision.mode === 'replay') {
          outcomes.push({
            ...identity,
            status: 'proposed',
            injected_bytes: 0,
          });
          continue;
        }

        const synthRule = {
          id: action.rule_id,
          when: { event: event.type },
          do: { [action.action_type]: action.message ?? action.transform ?? 'stub' },
        };
        const check = checkRuleCapabilities(synthRule, capabilities);
        if (!check.ok) {
          outcomes.push({
            ...identity,
            status: 'failed',
            injected_bytes: 0,
            failure_reason: `Unsupported adapter capability: ${check.missing.join(', ')}`,
          });
          continue;
        }

        if (failSet.has(action.rule_id)) {
          outcomes.push({
            ...identity,
            status: 'failed',
            injected_bytes: 0,
            failure_reason: 'Simulated delivery failure',
          });
          continue;
        }

        const bytes = action.proposed_bytes ?? 0;
        deliveredLog.push({ turn: event.turn, seq: event.seq, action });
        outcomes.push({
          ...identity,
          status: 'delivered',
          injected_bytes: bytes,
        });
      }
      return outcomes;
    },

    getDeliveredLog() {
      return structuredClone(deliveredLog);
    },
  };
}
