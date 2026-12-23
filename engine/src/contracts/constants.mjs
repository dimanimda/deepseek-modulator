// Shared constants, enums, error codes, and frozen defaults for Pi Modulator v2 contracts.
// Pure ESM, zero external dependencies.

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

export const ENGINE_CONTRACT_VERSION = '2.0.0';

export const SCHEMA_VERSIONS = deepFreeze({
  EVENT: 'pathguided-modulator-event/v2',
  RULE_PACK: 'pathguided-modulator-rule-pack/v2',
  RECORD: 'pathguided-modulator-record/v2',
  ADAPTER_CAPABILITIES: 'pathguided-modulator-adapter-capabilities/v2',
});

export const ROLES = deepFreeze(['chat', 'build', 'review']);
export const ROLE_SET = new Set(ROLES);

export const CANONICAL_PHASES = deepFreeze(['chat', 'build', 'review', 'repair']);

export const EVENT_TYPES = deepFreeze(['start', 'tool_call', 'tool_result', 'finish']);
export const EVENT_TYPE_SET = new Set(EVENT_TYPES);

export const FINISH_STATUSES = deepFreeze(['attempt', 'accepted', 'cancelled', 'timeout']);
export const FINISH_STATUS_SET = new Set(FINISH_STATUSES);

export const FINISH_KINDS = deepFreeze(['reply', 'completion_tool', 'stop', 'review_verdict']);
export const FINISH_KIND_SET = new Set(FINISH_KINDS);

export const REVIEW_VERDICTS = deepFreeze(['pass', 'needs-fix']);
export const REVIEW_VERDICT_SET = new Set(REVIEW_VERDICTS);

export const REVIEW_OUTCOME_VERDICTS = deepFreeze(['pass', 'needs-fix', 'failed', 'cancelled', 'timeout']);
export const REVIEW_OUTCOME_VERDICT_SET = new Set(REVIEW_OUTCOME_VERDICTS);

export const FINDING_SEVERITIES = deepFreeze(['blocking', 'minor', 'advisory']);
export const FINDING_SEVERITY_SET = new Set(FINDING_SEVERITIES);

export const PACK_LAYERS = deepFreeze(['universal', 'stack', 'team']);
export const PACK_LAYER_SET = new Set(PACK_LAYERS);

/** Precedence order from highest priority to lowest priority. */
export const PACK_PRECEDENCE = deepFreeze(['team', 'stack', 'universal']);

export const ACTION_TYPES = deepFreeze(['tell', 'change', 'refuse', 'review']);
export const ACTION_TYPE_SET = new Set(ACTION_TYPES);

/** Strict compatibility matrix from event type to allowed rule actions. */
export const ALLOWED_ACTIONS_BY_EVENT = deepFreeze({
  start: ['tell'],
  tool_call: ['tell', 'change', 'refuse'],
  tool_result: ['tell', 'change'],
  finish: ['refuse', 'review'],
});

export const ACTION_TARGETS = deepFreeze(['start', 'input', 'output', 'call', 'finish', 'review']);
export const ACTION_TARGET_SET = new Set(ACTION_TARGETS);

export const TRANSFORM_TARGETS = deepFreeze(['input', 'output']);
export const TRANSFORM_TARGET_SET = new Set(TRANSFORM_TARGETS);

export const CAPABILITY_FLAGS = deepFreeze([
  'tell',
  'change_input',
  'change_output',
  'refuse_call',
  'refuse_finish',
  'isolated_review',
  'cancel_observation',
]);
export const CAPABILITY_FLAG_SET = new Set(CAPABILITY_FLAGS);

export const RUN_MODES = deepFreeze(['active', 'silent', 'off']);
export const RUN_MODE_SET = new Set(RUN_MODES);

export const RECORD_MODES = deepFreeze(['active', 'silent', 'replay']);
export const RECORD_MODE_SET = new Set(RECORD_MODES);

export const DECISION_STATUSES = deepFreeze(['selected', 'suppressed']);
export const DECISION_STATUS_SET = new Set(DECISION_STATUSES);

export const SUPPRESSION_REASONS = deepFreeze([
  'cooldown',
  'session_limit',
  'turn_budget_exhausted',
  'start_budget_exhausted',
  'retry_limit_exhausted',
  'cost_budget_exhausted',
  'time_budget_exhausted',
  'conflict_refusal_precedence',
  'conflict_single_change_per_target',
  'conflict_combined_finish_refusal',
  'conflict_recursive_review',
  'rule_disabled',
  'adapter_off',
  'unapproved_pack',
]);
export const SUPPRESSION_REASON_SET = new Set(SUPPRESSION_REASONS);

export const DELIVERY_STATUSES = deepFreeze(['proposed', 'delivered', 'failed', 'not_attempted']);
export const DELIVERY_STATUS_SET = new Set(DELIVERY_STATUSES);

export const PROMPT_POSITIONS = deepFreeze([
  'start_prefix',
  'turn_tail',
  'tool_result',
  'refusal',
  'subsession',
]);
export const PROMPT_POSITION_SET = new Set(PROMPT_POSITIONS);

export const RESPONSE_STATUSES = deepFreeze([
  'within_window',
  'late_pass',
  'miss',
  'incomplete',
  'unknown',
  'unmeasured',
  'none',
]);
export const RESPONSE_STATUS_SET = new Set(RESPONSE_STATUSES);

export const INCOMPLETE_TRACE_REASONS = deepFreeze([
  'cancelled',
  'timeout',
  'truncated_output',
  'missing_observations',
  'unclosed_tool_call',
  'redacted',
  'adapter_crash',
  'replay_gap',
]);
export const INCOMPLETE_TRACE_REASON_SET = new Set(INCOMPLETE_TRACE_REASONS);

export const CONTRACT_ERROR_CODES = deepFreeze({
  UNKNOWN_KEY: 'UNKNOWN_KEY',
  MISSING_REQUIRED: 'MISSING_REQUIRED',
  INVALID_TYPE: 'INVALID_TYPE',
  INVALID_ENUM: 'INVALID_ENUM',
  INVALID_FORMAT: 'INVALID_FORMAT',
  INVALID_RANGE: 'INVALID_RANGE',
  INCOMPATIBLE_EVENT_FIELD: 'INCOMPATIBLE_EVENT_FIELD',
  INCOMPATIBLE_EVENT_ACTION: 'INCOMPATIBLE_EVENT_ACTION',
  INCOMPATIBLE_ROLE_ACTION: 'INCOMPATIBLE_ROLE_ACTION',
  MISSING_EXPECT_FOR_IF_IGNORED: 'MISSING_EXPECT_FOR_IF_IGNORED',
  INVALID_EXPECT_CHECK: 'INVALID_EXPECT_CHECK',
  UNKNOWN_DETECTOR: 'UNKNOWN_DETECTOR',
  UNSUPPORTED_EXPECT_DETECTOR: 'UNSUPPORTED_EXPECT_DETECTOR',
  INVALID_DETECTOR_PARAM: 'INVALID_DETECTOR_PARAM',
  UNKNOWN_TRANSFORM: 'UNKNOWN_TRANSFORM',
  INCOMPATIBLE_TRANSFORM_TARGET: 'INCOMPATIBLE_TRANSFORM_TARGET',
  INVALID_TRANSFORM_PARAM: 'INVALID_TRANSFORM_PARAM',
  UNKNOWN_FACT: 'UNKNOWN_FACT',
  MALFORMED_PLACEHOLDER: 'MALFORMED_PLACEHOLDER',
  UNSUPPORTED_CAPABILITY: 'UNSUPPORTED_CAPABILITY',
  DUPLICATE_RULE_ID: 'DUPLICATE_RULE_ID',
  LAYER_MISMATCH: 'LAYER_MISMATCH',
  INVALID_DIGEST: 'INVALID_DIGEST',
  UNAPPROVED_PACK: 'UNAPPROVED_PACK',
  INVALID_RECORD_INVARIANT: 'INVALID_RECORD_INVARIANT',
});

export const MAX_INTERPOLATED_FACT_BYTES = 2048;

export const DEFAULT_CAPABILITIES = deepFreeze({
  tell: true,
  change_input: true,
  change_output: true,
  refuse_call: true,
  refuse_finish: true,
  isolated_review: true,
  cancel_observation: true,
});

export const DEFAULT_BUDGETS = deepFreeze({
  start: {
    max_bytes: 8192,
    max_tokens: 2000,
    max_messages: 8,
    stable_prefix: true,
  },
  mid_session: {
    max_messages_per_turn: 2,
    max_bytes_per_turn: 4096,
    default_cooldown_turns: 5,
    append_at_turn_tail: true,
  },
  retries: {
    max_tool_refusals_per_session: 5,
    max_finish_refusals_per_session: 3,
    max_refusals_per_unresolved_state: 1,
    max_review_passes_per_session: 1,
    max_review_depth: 1,
  },
  parent_task_limits: {
    max_elapsed_ms: null,
    max_spend_usd: null,
    charge_reviews_and_retries: true,
  },
});

export const DEFAULT_CONFLICT_RESOLUTION = deepFreeze({
  action_precedence: ['refuse', 'change', 'review', 'tell'],
  combine_finish_refusals: true,
  finish_refusals_before_review: true,
  max_changes_per_target: 1,
  pack_precedence: ['team', 'stack', 'universal'],
  tie_breaker: 'stable_rule_id',
  message_cap_exempts_refusal: true,
  message_cap_exempts_obligation_arming: true,
  fail_closed_on_missing_capability: true,
});
