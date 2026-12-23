// Pure zero-dependency fail-closed validators matching all four Pi Modulator v2 JSON Schemas,
// plus cross-field invariants, registry checks, adapter capability checks, and pack resolution.

import {
  ACTION_TARGET_SET,
  ACTION_TYPE_SET,
  ALLOWED_ACTIONS_BY_EVENT,
  CAPABILITY_FLAGS,
  CONTRACT_ERROR_CODES,
  DECISION_STATUS_SET,
  DELIVERY_STATUS_SET,
  EVENT_TYPE_SET,
  FINDING_SEVERITY_SET,
  FINISH_KIND_SET,
  FINISH_STATUS_SET,
  INCOMPLETE_TRACE_REASON_SET,
  PACK_LAYER_SET,
  PACK_LAYERS,
  PACK_PRECEDENCE,
  PROMPT_POSITION_SET,
  RECORD_MODE_SET,
  RESPONSE_STATUS_SET,
  REVIEW_OUTCOME_VERDICT_SET,
  REVIEW_VERDICT_SET,
  ROLE_SET,
  RUN_MODE_SET,
  SCHEMA_VERSIONS,
  SUPPRESSION_REASON_SET,
} from './constants.mjs';
import { computePackDigest, extractTemplatePlaceholders } from './patterns.mjs';
import { createRegistry } from './registry.mjs';

const RE_SLUG = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const RE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const RE_PHASE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const RE_SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$/;
const RE_SHA256_PREFIXED = /^sha256:[0-9a-f]{64}$/;
const RE_GIT_SHA = /^[0-9a-f]{7,40}$/;
const RE_IDENT = /^[a-z][a-z0-9_]{0,63}$/;
const RE_TAG = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const RE_RFC3339 = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$/;

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function addIssue(issues, code, path, message, ruleId) {
  issues.push({
    code,
    path,
    message,
    ...(ruleId ? { rule_id: ruleId } : {}),
  });
}

function makeResult(issues) {
  return {
    ok: issues.length === 0,
    errors: issues.map((i) => i.message),
    issues,
  };
}

function checkUnknownKeys(obj, allowedSet, pathPrefix, issues, ruleId) {
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      addIssue(
        issues,
        CONTRACT_ERROR_CODES.UNKNOWN_KEY,
        `${pathPrefix}.${key}`,
        `${pathPrefix}: unknown property "${key}"`,
        ruleId,
      );
    }
  }
}

function checkRequiredKeys(obj, requiredKeys, pathPrefix, issues, ruleId) {
  for (const key of requiredKeys) {
    if (!Object.hasOwn(obj, key)) {
      addIssue(
        issues,
        CONTRACT_ERROR_CODES.MISSING_REQUIRED,
        `${pathPrefix}.${key}`,
        `${pathPrefix}: missing required property "${key}"`,
        ruleId,
      );
    }
  }
}

function checkIntRange(val, min, max, path, issues, ruleId) {
  if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < min || val > max) {
    addIssue(
      issues,
      CONTRACT_ERROR_CODES.INVALID_RANGE,
      path,
      `${path}: expected integer in [${min}, ${max}]`,
      ruleId,
    );
  }
}

function checkNonEmptyString(val, maxLen, path, issues, ruleId) {
  if (typeof val !== 'string' || val.trim().length === 0 || val.length > maxLen) {
    addIssue(
      issues,
      CONTRACT_ERROR_CODES.INVALID_TYPE,
      path,
      `${path}: expected non-empty string (<= ${maxLen} chars)`,
      ruleId,
    );
    return false;
  }
  return true;
}

function checkPatternString(val, re, desc, path, issues, ruleId) {
  if (typeof val !== 'string' || !re.test(val)) {
    addIssue(
      issues,
      CONTRACT_ERROR_CODES.INVALID_FORMAT,
      path,
      `${path}: expected ${desc}`,
      ruleId,
    );
    return false;
  }
  return true;
}

function checkNullableNumber(val, min, max, integerOnly, path, issues, ruleId) {
  if (val === null) return;
  if (typeof val !== 'number' || !Number.isFinite(val)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, path, `${path}: expected number or null`, ruleId);
    return;
  }
  if (integerOnly && !Number.isSafeInteger(val)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, path, `${path}: expected integer or null`, ruleId);
    return;
  }
  if (val < min || val > max) {
    addIssue(
      issues,
      CONTRACT_ERROR_CODES.INVALID_RANGE,
      path,
      `${path}: expected value in [${min}, ${max}]`,
      ruleId,
    );
  }
}

function checkParamMapObject(obj, path, issues, ruleId) {
  if (!isPlainObject(obj)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, path, `${path}: expected plain object`, ruleId);
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    const p = `${path}.${k}`;
    if (!RE_IDENT.test(k)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_FORMAT, p, `${p}: invalid parameter key "${k}"`, ruleId);
      continue;
    }
    const validScalar =
      (typeof v === 'string' && v.trim().length > 0 && v.length <= 1000) ||
      (typeof v === 'number' && Number.isFinite(v)) ||
      typeof v === 'boolean';
    const validArray =
      Array.isArray(v) &&
      v.length >= 1 &&
      v.length <= 64 &&
      v.every((item) => typeof item === 'string' && item.trim().length > 0 && item.length <= 256);
    if (!validScalar && !validArray) {
      addIssue(
        issues,
        CONTRACT_ERROR_CODES.INVALID_TYPE,
        p,
        `${p}: parameter value must be a non-empty string, finite number, boolean, or non-empty string array`,
        ruleId,
      );
    }
  }
}

function checkTemplateFacts(template, path, registry, issues, ruleId) {
  const { placeholders, malformed } = extractTemplatePlaceholders(template);
  for (const bad of malformed) {
    addIssue(
      issues,
      CONTRACT_ERROR_CODES.MALFORMED_PLACEHOLDER,
      path,
      `${path}: malformed fact placeholder ${JSON.stringify(bad)}`,
      ruleId,
    );
  }
  if (registry) {
    for (const factName of placeholders) {
      if (!registry.hasFact(factName)) {
        addIssue(
          issues,
          CONTRACT_ERROR_CODES.UNKNOWN_FACT,
          path,
          `${path}: unknown fact placeholder "{${factName}}"`,
          ruleId,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Event Validator (schema/event.schema.json)
// ---------------------------------------------------------------------------

const EVENT_REQUIRED = ['schema_version', 'session_id', 'phase', 'role', 'turn', 'seq', 'type'];
const EVENT_ALLOWED = new Set([
  ...EVENT_REQUIRED,
  'model',
  'call_id',
  'start',
  'tool',
  'input',
  'path',
  'command',
  'call_index',
  'turn_call_count',
  'is_error',
  'exit_code',
  'output_excerpt',
  'output_bytes',
  'output_lines',
  'truncated',
  'cancelled',
  'timed_out',
  'finish_status',
  'finish_kind',
  'verdict',
  'review_result',
  'reason',
  'observations',
  'usage',
  'timestamp',
  'redacted',
  'incomplete_reason',
]);

const FORBIDDEN_BY_EVENT_TYPE = {
  start: [
    'tool', 'input', 'path', 'command', 'call_index', 'turn_call_count',
    'is_error', 'exit_code', 'output_excerpt', 'output_bytes', 'output_lines',
    'truncated', 'cancelled', 'timed_out', 'finish_status', 'finish_kind',
    'verdict', 'review_result',
  ],
  tool_call: [
    'start', 'is_error', 'exit_code', 'output_excerpt', 'output_bytes',
    'output_lines', 'truncated', 'cancelled', 'timed_out', 'finish_status',
    'finish_kind', 'verdict', 'review_result', 'reason',
  ],
  tool_result: [
    'start', 'input', 'finish_status', 'finish_kind', 'verdict', 'review_result', 'reason',
  ],
  finish: [
    'start', 'tool', 'input', 'path', 'command', 'call_index', 'turn_call_count',
    'is_error', 'exit_code', 'output_excerpt', 'output_bytes', 'output_lines',
    'truncated', 'cancelled', 'timed_out',
  ],
};

const START_PAYLOAD_ALLOWED = new Set(['mode', 'task_id', 'parent_session_id', 'review_depth', 'prompt_prefix_sha256']);
const USAGE_ALLOWED = new Set(['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'elapsed_ms', 'spend_usd']);
const OBSERVATIONS_ALLOWED = new Set([
  'elapsed_ms',
  'budget_elapsed_share',
  'file_excerpts',
  'directory_listings',
  'git',
  'test_runs',
  'facts',
  'missing_observations',
]);
const FILE_EXCERPT_ALLOWED = new Set([
  'path', 'start_line', 'end_line', 'content', 'truncated', 'parse_ok', 'parse_error', 'content_sha256',
]);
const DIR_LISTING_ALLOWED = new Set(['path', 'entries', 'truncated']);
const GIT_OBS_ALLOWED = new Set([
  'head_sha', 'branch', 'dirty', 'changed_files', 'untracked_files',
  'diff_lines', 'diff_sha256', 'diff_read_sha256', 'problems',
]);
const TEST_RUN_ALLOWED = new Set([
  'command', 'passed', 'exit_code', 'target', 'revision_sha256', 'failed_cases', 'passed_cases',
]);
const REVIEW_RESULT_ALLOWED = new Set(['reviewer_session_id', 'verdict', 'findings', 'summary', 'error', 'usage']);
const REVIEW_FINDING_ALLOWED = new Set(['id', 'severity', 'summary', 'path', 'line']);

function validateUsageObject(usage, path, issues) {
  if (!isPlainObject(usage)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, path, `${path}: expected plain object`);
    return;
  }
  checkUnknownKeys(usage, USAGE_ALLOWED, path, issues);
  for (const field of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'elapsed_ms']) {
    if (Object.hasOwn(usage, field)) {
      checkNullableNumber(usage[field], 0, Number.MAX_SAFE_INTEGER, true, `${path}.${field}`, issues);
    }
  }
  if (Object.hasOwn(usage, 'spend_usd')) {
    checkNullableNumber(usage.spend_usd, 0, Number.MAX_VALUE, false, `${path}.spend_usd`, issues);
  }
}

function validateObservations(obs, path, issues) {
  if (!isPlainObject(obs)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, path, `${path}: expected plain object`);
    return;
  }
  checkUnknownKeys(obs, OBSERVATIONS_ALLOWED, path, issues);
  if (Object.hasOwn(obs, 'elapsed_ms')) {
    checkIntRange(obs.elapsed_ms, 0, Number.MAX_SAFE_INTEGER, `${path}.elapsed_ms`, issues);
  }
  if (Object.hasOwn(obs, 'budget_elapsed_share')) {
    if (typeof obs.budget_elapsed_share !== 'number' || !Number.isFinite(obs.budget_elapsed_share) || obs.budget_elapsed_share < 0) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RANGE, `${path}.budget_elapsed_share`, `${path}.budget_elapsed_share: expected finite number >= 0`);
    }
  }
  if (Object.hasOwn(obs, 'file_excerpts')) {
    if (!Array.isArray(obs.file_excerpts)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${path}.file_excerpts`, `${path}.file_excerpts: expected array`);
    } else {
      obs.file_excerpts.forEach((ex, i) => {
        const ep = `${path}.file_excerpts[${i}]`;
        if (!isPlainObject(ex)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, ep, `${ep}: expected object`);
          return;
        }
        checkRequiredKeys(ex, ['path', 'content'], ep, issues);
        checkUnknownKeys(ex, FILE_EXCERPT_ALLOWED, ep, issues);
        if (Object.hasOwn(ex, 'path')) checkNonEmptyString(ex.path, 4096, `${ep}.path`, issues);
        if (Object.hasOwn(ex, 'content') && (typeof ex.content !== 'string' || ex.content.length > 32768)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${ep}.content`, `${ep}.content: expected string <= 32768 chars`);
        }
        if (Object.hasOwn(ex, 'start_line')) checkIntRange(ex.start_line, 1, Number.MAX_SAFE_INTEGER, `${ep}.start_line`, issues);
        if (Object.hasOwn(ex, 'end_line')) checkIntRange(ex.end_line, 1, Number.MAX_SAFE_INTEGER, `${ep}.end_line`, issues);
        if (Object.hasOwn(ex, 'truncated') && typeof ex.truncated !== 'boolean') {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${ep}.truncated`, `${ep}.truncated: expected boolean`);
        }
        if (Object.hasOwn(ex, 'parse_ok') && typeof ex.parse_ok !== 'boolean') {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${ep}.parse_ok`, `${ep}.parse_ok: expected boolean`);
        }
        if (Object.hasOwn(ex, 'parse_error') && ex.parse_error !== null && (typeof ex.parse_error !== 'string' || ex.parse_error.length > 2000)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${ep}.parse_error`, `${ep}.parse_error: expected string or null`);
        }
        if (Object.hasOwn(ex, 'content_sha256')) {
          checkPatternString(ex.content_sha256, RE_SHA256_PREFIXED, 'sha256:<64-hex>', `${ep}.content_sha256`, issues);
        }
      });
    }
  }
  if (Object.hasOwn(obs, 'directory_listings')) {
    if (!Array.isArray(obs.directory_listings)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${path}.directory_listings`, `${path}.directory_listings: expected array`);
    } else {
      obs.directory_listings.forEach((dir, i) => {
        const dp = `${path}.directory_listings[${i}]`;
        if (!isPlainObject(dir)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, dp, `${dp}: expected object`);
          return;
        }
        checkRequiredKeys(dir, ['path', 'entries'], dp, issues);
        checkUnknownKeys(dir, DIR_LISTING_ALLOWED, dp, issues);
        if (Object.hasOwn(dir, 'path')) checkNonEmptyString(dir.path, 4096, `${dp}.path`, issues);
        if (Object.hasOwn(dir, 'entries')) {
          if (!Array.isArray(dir.entries) || dir.entries.length > 500 || !dir.entries.every((e) => typeof e === 'string' && e.length > 0 && e.length <= 512)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${dp}.entries`, `${dp}.entries: expected array of <= 500 non-empty strings`);
          }
        }
        if (Object.hasOwn(dir, 'truncated') && typeof dir.truncated !== 'boolean') {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${dp}.truncated`, `${dp}.truncated: expected boolean`);
        }
      });
    }
  }
  if (Object.hasOwn(obs, 'git')) {
    const gp = `${path}.git`;
    const g = obs.git;
    if (!isPlainObject(g)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, gp, `${gp}: expected object`);
    } else {
      checkUnknownKeys(g, GIT_OBS_ALLOWED, gp, issues);
      if (Object.hasOwn(g, 'head_sha')) checkPatternString(g.head_sha, RE_GIT_SHA, 'git SHA hex', `${gp}.head_sha`, issues);
      if (Object.hasOwn(g, 'branch') && (typeof g.branch !== 'string' || g.branch.length > 256)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${gp}.branch`, `${gp}.branch: expected string <= 256 chars`);
      }
      if (Object.hasOwn(g, 'dirty') && typeof g.dirty !== 'boolean') {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${gp}.dirty`, `${gp}.dirty: expected boolean`);
      }
      for (const [arrField, maxLen] of [['changed_files', 4096], ['untracked_files', 4096], ['problems', 1000]]) {
        if (Object.hasOwn(g, arrField)) {
          if (!Array.isArray(g[arrField]) || !g[arrField].every((s) => typeof s === 'string' && s.length > 0 && s.length <= maxLen)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${gp}.${arrField}`, `${gp}.${arrField}: expected array of non-empty strings up to ${maxLen} characters`);
          }
        }
      }
      if (Object.hasOwn(g, 'diff_lines')) checkIntRange(g.diff_lines, 0, Number.MAX_SAFE_INTEGER, `${gp}.diff_lines`, issues);
      if (Object.hasOwn(g, 'diff_sha256')) checkPatternString(g.diff_sha256, RE_SHA256_PREFIXED, 'sha256:<64-hex>', `${gp}.diff_sha256`, issues);
      if (Object.hasOwn(g, 'diff_read_sha256') && g.diff_read_sha256 !== null) {
        checkPatternString(g.diff_read_sha256, RE_SHA256_PREFIXED, 'sha256:<64-hex> or null', `${gp}.diff_read_sha256`, issues);
      }
    }
  }
  if (Object.hasOwn(obs, 'test_runs')) {
    if (!Array.isArray(obs.test_runs)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${path}.test_runs`, `${path}.test_runs: expected array`);
    } else {
      obs.test_runs.forEach((tr, i) => {
        const tp = `${path}.test_runs[${i}]`;
        if (!isPlainObject(tr)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, tp, `${tp}: expected object`);
          return;
        }
        checkRequiredKeys(tr, ['command', 'passed'], tp, issues);
        checkUnknownKeys(tr, TEST_RUN_ALLOWED, tp, issues);
        if (Object.hasOwn(tr, 'command')) checkNonEmptyString(tr.command, 4096, `${tp}.command`, issues);
        if (Object.hasOwn(tr, 'passed') && typeof tr.passed !== 'boolean') {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${tp}.passed`, `${tp}.passed: expected boolean`);
        }
        if (Object.hasOwn(tr, 'exit_code') && tr.exit_code !== null && !Number.isSafeInteger(tr.exit_code)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${tp}.exit_code`, `${tp}.exit_code: expected integer or null`);
        }
        if (Object.hasOwn(tr, 'target') && (typeof tr.target !== 'string' || tr.target.length > 4096)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${tp}.target`, `${tp}.target: expected string <= 4096 chars`);
        }
        if (Object.hasOwn(tr, 'revision_sha256')) {
          checkPatternString(tr.revision_sha256, RE_SHA256_PREFIXED, 'sha256:<64-hex>', `${tp}.revision_sha256`, issues);
        }
        for (const f of ['failed_cases', 'passed_cases']) {
          if (Object.hasOwn(tr, f) && (!Array.isArray(tr[f]) || !tr[f].every((s) => typeof s === 'string' && s.length > 0 && s.length <= 512))) {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${tp}.${f}`, `${tp}.${f}: expected array of non-empty strings`);
          }
        }
      });
    }
  }
  if (Object.hasOwn(obs, 'facts')) {
    const fp = `${path}.facts`;
    if (!isPlainObject(obs.facts)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, fp, `${fp}: expected plain object`);
    } else {
      for (const [k, v] of Object.entries(obs.facts)) {
        if (!RE_IDENT.test(k)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_FORMAT, `${fp}.${k}`, `${fp}.${k}: invalid fact key`);
          continue;
        }
        const okVal =
          (typeof v === 'string' && v.length <= 16384) ||
          (typeof v === 'number' && Number.isFinite(v)) ||
          typeof v === 'boolean' ||
          (Array.isArray(v) && v.length <= 200 && v.every((s) => typeof s === 'string' && s.length <= 1024));
        if (!okVal) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${fp}.${k}`, `${fp}.${k}: invalid fact value`);
        }
      }
    }
  }
  if (Object.hasOwn(obs, 'missing_observations')) {
    if (
      !Array.isArray(obs.missing_observations) ||
      !obs.missing_observations.every((s) => typeof s === 'string' && s.trim().length > 0 && s.length <= 256)
    ) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${path}.missing_observations`, `${path}.missing_observations: expected array of non-empty strings`);
    }
  }
}

export function validateEvent(event) {
  const issues = [];
  if (!isPlainObject(event)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'event', 'event: expected plain JSON object');
    return makeResult(issues);
  }

  checkRequiredKeys(event, EVENT_REQUIRED, 'event', issues);
  checkUnknownKeys(event, EVENT_ALLOWED, 'event', issues);

  if (event.schema_version !== SCHEMA_VERSIONS.EVENT) {
    addIssue(
      issues,
      CONTRACT_ERROR_CODES.INVALID_ENUM,
      'event.schema_version',
      `event.schema_version: expected "${SCHEMA_VERSIONS.EVENT}"`,
    );
  }
  if (Object.hasOwn(event, 'session_id')) {
    checkPatternString(event.session_id, RE_SESSION_ID, 'valid session_id', 'event.session_id', issues);
  }
  if (Object.hasOwn(event, 'phase')) {
    checkPatternString(event.phase, RE_PHASE, 'valid phase identifier', 'event.phase', issues);
  }
  if (Object.hasOwn(event, 'role') && !ROLE_SET.has(event.role)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, 'event.role', `event.role: expected one of chat, build, review`);
  }
  if (Object.hasOwn(event, 'turn')) {
    checkIntRange(event.turn, 0, Number.MAX_SAFE_INTEGER, 'event.turn', issues);
  }
  if (Object.hasOwn(event, 'seq')) {
    checkIntRange(event.seq, 0, Number.MAX_SAFE_INTEGER, 'event.seq', issues);
  }
  const validType = typeof event.type === 'string' && EVENT_TYPE_SET.has(event.type);
  if (Object.hasOwn(event, 'type') && !validType) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, 'event.type', `event.type: expected start, tool_call, tool_result, or finish`);
  }

  if (Object.hasOwn(event, 'model')) {
    checkNonEmptyString(event.model, 200, 'event.model', issues);
  }

  if (validType) {
    for (const forbidden of FORBIDDEN_BY_EVENT_TYPE[event.type]) {
      if (Object.hasOwn(event, forbidden)) {
        addIssue(
          issues,
          CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_FIELD,
          `event.${forbidden}`,
          `event.${forbidden}: property "${forbidden}" is not allowed on "${event.type}" events`,
        );
      }
    }

    if (event.type === 'start') {
      if (!Object.hasOwn(event, 'model')) {
        addIssue(issues, CONTRACT_ERROR_CODES.MISSING_REQUIRED, 'event.model', 'event.model: required on "start" events');
      }
      if (Object.hasOwn(event, 'call_id') && event.call_id !== null) {
        addIssue(issues, CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_FIELD, 'event.call_id', 'event.call_id: must be null or omitted on "start" events');
      }
      if (Object.hasOwn(event, 'start')) {
        if (!isPlainObject(event.start)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'event.start', 'event.start: expected object');
        } else {
          checkUnknownKeys(event.start, START_PAYLOAD_ALLOWED, 'event.start', issues);
          if (Object.hasOwn(event.start, 'mode') && !RUN_MODE_SET.has(event.start.mode)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, 'event.start.mode', 'event.start.mode: expected active, silent, or off');
          }
          if (Object.hasOwn(event.start, 'task_id')) checkNonEmptyString(event.start.task_id, 128, 'event.start.task_id', issues);
          if (Object.hasOwn(event.start, 'parent_session_id') && event.start.parent_session_id !== null) {
            checkNonEmptyString(event.start.parent_session_id, 128, 'event.start.parent_session_id', issues);
          }
          if (Object.hasOwn(event.start, 'review_depth')) checkIntRange(event.start.review_depth, 0, 10, 'event.start.review_depth', issues);
          if (Object.hasOwn(event.start, 'prompt_prefix_sha256')) {
            checkPatternString(event.start.prompt_prefix_sha256, RE_SHA256_PREFIXED, 'sha256:<64-hex>', 'event.start.prompt_prefix_sha256', issues);
          }
        }
      }
    }

    if (event.type === 'tool_call' || event.type === 'tool_result') {
      checkRequiredKeys(event, ['call_id', 'tool'], 'event', issues);
      if (Object.hasOwn(event, 'call_id')) checkNonEmptyString(event.call_id, 128, 'event.call_id', issues);
      if (Object.hasOwn(event, 'tool')) checkNonEmptyString(event.tool, 128, 'event.tool', issues);
      if (Object.hasOwn(event, 'path') && (typeof event.path !== 'string' || event.path.length > 4096)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'event.path', 'event.path: expected string <= 4096 chars');
      }
      if (Object.hasOwn(event, 'command') && (typeof event.command !== 'string' || event.command.length > 32768)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'event.command', 'event.command: expected string <= 32768 chars');
      }
      if (Object.hasOwn(event, 'call_index')) checkIntRange(event.call_index, 0, Number.MAX_SAFE_INTEGER, 'event.call_index', issues);
      if (Object.hasOwn(event, 'turn_call_count')) checkIntRange(event.turn_call_count, 1, Number.MAX_SAFE_INTEGER, 'event.turn_call_count', issues);
    }

    if (event.type === 'tool_call' && Object.hasOwn(event, 'input') && !isPlainObject(event.input)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'event.input', 'event.input: expected plain object');
    }

    if (event.type === 'tool_result') {
      checkRequiredKeys(event, ['is_error'], 'event', issues);
      if (Object.hasOwn(event, 'is_error') && typeof event.is_error !== 'boolean') {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'event.is_error', 'event.is_error: expected boolean');
      }
      if (Object.hasOwn(event, 'exit_code') && event.exit_code !== null && !Number.isSafeInteger(event.exit_code)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'event.exit_code', 'event.exit_code: expected integer or null');
      }
      if (Object.hasOwn(event, 'output_excerpt') && (typeof event.output_excerpt !== 'string' || event.output_excerpt.length > 65536)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'event.output_excerpt', 'event.output_excerpt: expected string <= 65536 chars');
      }
      if (Object.hasOwn(event, 'output_bytes')) checkIntRange(event.output_bytes, 0, Number.MAX_SAFE_INTEGER, 'event.output_bytes', issues);
      if (Object.hasOwn(event, 'output_lines')) checkIntRange(event.output_lines, 0, Number.MAX_SAFE_INTEGER, 'event.output_lines', issues);
      for (const bf of ['truncated', 'cancelled', 'timed_out']) {
        if (Object.hasOwn(event, bf) && typeof event[bf] !== 'boolean') {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `event.${bf}`, `event.${bf}: expected boolean`);
        }
      }
    }

    if (event.type === 'finish') {
      checkRequiredKeys(event, ['finish_status'], 'event', issues);
      if (Object.hasOwn(event, 'call_id') && event.call_id !== null) {
        addIssue(issues, CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_FIELD, 'event.call_id', 'event.call_id: must be null or omitted on "finish" events');
      }
      if (Object.hasOwn(event, 'finish_status') && !FINISH_STATUS_SET.has(event.finish_status)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, 'event.finish_status', 'event.finish_status: expected attempt, accepted, cancelled, or timeout');
      }
      if (Object.hasOwn(event, 'finish_kind') && !FINISH_KIND_SET.has(event.finish_kind)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, 'event.finish_kind', 'event.finish_kind: expected reply, completion_tool, stop, or review_verdict');
      }
      if (Object.hasOwn(event, 'verdict') && !REVIEW_VERDICT_SET.has(event.verdict)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, 'event.verdict', 'event.verdict: expected pass or needs-fix');
      }
      if (Object.hasOwn(event, 'review_result')) {
        const rr = event.review_result;
        const rp = 'event.review_result';
        if (!isPlainObject(rr)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, rp, `${rp}: expected object`);
        } else {
          checkRequiredKeys(rr, ['reviewer_session_id', 'verdict', 'findings'], rp, issues);
          checkUnknownKeys(rr, REVIEW_RESULT_ALLOWED, rp, issues);
          if (Object.hasOwn(rr, 'reviewer_session_id')) checkNonEmptyString(rr.reviewer_session_id, 128, `${rp}.reviewer_session_id`, issues);
          if (Object.hasOwn(rr, 'verdict') && !REVIEW_OUTCOME_VERDICT_SET.has(rr.verdict)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${rp}.verdict`, `${rp}.verdict: invalid review outcome verdict`);
          }
          if (Object.hasOwn(rr, 'findings')) {
            if (!Array.isArray(rr.findings)) {
              addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${rp}.findings`, `${rp}.findings: expected array`);
            } else {
              rr.findings.forEach((f, idx) => {
                const fp = `${rp}.findings[${idx}]`;
                if (!isPlainObject(f)) {
                  addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, fp, `${fp}: expected object`);
                  return;
                }
                checkRequiredKeys(f, ['severity', 'summary'], fp, issues);
                checkUnknownKeys(f, REVIEW_FINDING_ALLOWED, fp, issues);
                if (Object.hasOwn(f, 'id')) checkNonEmptyString(f.id, 128, `${fp}.id`, issues);
                if (Object.hasOwn(f, 'severity') && !FINDING_SEVERITY_SET.has(f.severity)) {
                  addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${fp}.severity`, `${fp}.severity: expected blocking, minor, or advisory`);
                }
                if (Object.hasOwn(f, 'summary')) checkNonEmptyString(f.summary, 4000, `${fp}.summary`, issues);
                if (Object.hasOwn(f, 'path') && (typeof f.path !== 'string' || f.path.length > 4096)) {
                  addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${fp}.path`, `${fp}.path: expected string <= 4096 chars`);
                }
                if (Object.hasOwn(f, 'line')) checkIntRange(f.line, 1, Number.MAX_SAFE_INTEGER, `${fp}.line`, issues);
              });
            }
          }
          if (Object.hasOwn(rr, 'summary') && (typeof rr.summary !== 'string' || rr.summary.length > 8000)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${rp}.summary`, `${rp}.summary: expected string <= 8000 chars`);
          }
          if (Object.hasOwn(rr, 'error') && rr.error !== null && (typeof rr.error !== 'string' || rr.error.length > 2000)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${rp}.error`, `${rp}.error: expected string or null`);
          }
          if (Object.hasOwn(rr, 'usage')) validateUsageObject(rr.usage, `${rp}.usage`, issues);
        }
      }
    }
  }

  if (Object.hasOwn(event, 'reason') && (typeof event.reason !== 'string' || event.reason.length > 4000)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'event.reason', 'event.reason: expected string <= 4000 chars');
  }
  if (Object.hasOwn(event, 'observations')) {
    validateObservations(event.observations, 'event.observations', issues);
  }
  if (Object.hasOwn(event, 'usage')) {
    validateUsageObject(event.usage, 'event.usage', issues);
  }
  if (Object.hasOwn(event, 'timestamp')) {
    checkPatternString(event.timestamp, RE_RFC3339, 'RFC 3339 timestamp', 'event.timestamp', issues);
  }
  if (Object.hasOwn(event, 'redacted') && typeof event.redacted !== 'boolean') {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'event.redacted', 'event.redacted: expected boolean');
  }
  if (Object.hasOwn(event, 'incomplete_reason')) {
    checkNonEmptyString(event.incomplete_reason, 500, 'event.incomplete_reason', issues);
  }

  return makeResult(issues);
}

// ---------------------------------------------------------------------------
// 2. Capability Mapping & Rule / Pack Validators (schema/rule-pack.schema.json)
// ---------------------------------------------------------------------------

/**
 * Determine the exact adapter capability flags required to activate a rule.
 * Guarantee 2: never silently downgrade a refusal or unsupported action into advice.
 *
 * @param {import('./types.mjs').RuleDefinition} rule
 * @returns {import('./types.mjs').CapabilityFlag[]}
 */
export function requiredCapabilitiesForRule(rule) {
  const needed = new Set();
  if (!isPlainObject(rule) || !isPlainObject(rule.when) || !isPlainObject(rule.do)) {
    return [];
  }
  const event = rule.when.event;
  if (Object.hasOwn(rule.do, 'tell')) {
    needed.add('tell');
  }
  if (Object.hasOwn(rule.do, 'change')) {
    if (event === 'tool_call') needed.add('change_input');
    else if (event === 'tool_result') needed.add('change_output');
  }
  if (Object.hasOwn(rule.do, 'refuse')) {
    if (event === 'tool_call') needed.add('refuse_call');
    else if (event === 'finish') needed.add('refuse_finish');
  }
  if (Object.hasOwn(rule.do, 'review')) {
    needed.add('isolated_review');
  }
  if (isPlainObject(rule.if_ignored) && Object.hasOwn(rule.if_ignored, 'refuse')) {
    needed.add('refuse_finish');
  }
  return [...needed];
}

/**
 * Check whether an adapter's capability map supports a rule.
 * @param {import('./types.mjs').RuleDefinition} rule
 * @param {import('./types.mjs').AdapterCapabilities | Record<string, boolean>} adapterCapabilities
 */
export function checkRuleCapabilities(rule, adapterCapabilities) {
  const caps = isPlainObject(adapterCapabilities?.capabilities)
    ? adapterCapabilities.capabilities
    : adapterCapabilities;
  const required = requiredCapabilitiesForRule(rule);
  const missing = [];
  const issues = [];
  const ruleId = typeof rule?.id === 'string' ? rule.id : undefined;

  for (const cap of required) {
    if (!isPlainObject(caps) || !Object.hasOwn(caps, cap) || caps[cap] !== true) {
      missing.push(cap);
      addIssue(
        issues,
        CONTRACT_ERROR_CODES.UNSUPPORTED_CAPABILITY,
        `rule.${ruleId ?? '<unknown>'}.do`,
        `rule "${ruleId ?? '<unknown>'}": requires adapter capability "${cap}" which is unsupported (fail-closed; refusing to downgrade)`,
        ruleId,
      );
    }
  }
  return { ok: missing.length === 0, required, missing, issues };
}

const RULE_ALLOWED = new Set([
  'id', 'pack', 'enabled', 'description', 'when', 'do', 'expect', 'if_ignored', 'limit', 'tags',
]);
const WHEN_ALLOWED = new Set([
  'event', 'role', 'model', 'detector', 'params', 'tool', 'path', 'command', 'verdict', 'finish_kind',
]);
const MODEL_COND_ALLOWED = new Set(['include', 'exclude']);
const CHANGE_OBJ_ALLOWED = new Set(['transform', 'params']);
const EXPECT_ALLOWED = new Set(['detector', 'params', 'command', 'within_turns']);
const IF_IGNORED_ALLOWED = new Set(['refuse']);
const LIMIT_ALLOWED = new Set(['per_session', 'cooldown_turns']);

function validateModelCondition(cond, path, issues, ruleId) {
  if (typeof cond === 'string') {
    checkNonEmptyString(cond, 200, path, issues, ruleId);
    return;
  }
  if (!isPlainObject(cond)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, path, `${path}: expected model pattern string or { include?, exclude? } object`, ruleId);
    return;
  }
  checkUnknownKeys(cond, MODEL_COND_ALLOWED, path, issues, ruleId);
  const keys = Object.keys(cond);
  if (keys.length === 0) {
    addIssue(issues, CONTRACT_ERROR_CODES.MISSING_REQUIRED, path, `${path}: model condition must specify at least one of "include" or "exclude"`, ruleId);
    return;
  }
  for (const field of ['include', 'exclude']) {
    if (!Object.hasOwn(cond, field)) continue;
    const arr = cond[field];
    if (!Array.isArray(arr) || arr.length === 0 || arr.length > 64) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${path}.${field}`, `${path}.${field}: expected non-empty array of <= 64 model patterns`, ruleId);
    } else {
      arr.forEach((p, idx) => checkNonEmptyString(p, 200, `${path}.${field}[${idx}]`, issues, ruleId));
    }
  }
}

function validateStringOrStringArray(val, maxLen, maxItems, path, issues, ruleId) {
  if (typeof val === 'string') {
    checkNonEmptyString(val, maxLen, path, issues, ruleId);
    return;
  }
  if (Array.isArray(val) && val.length >= 1 && val.length <= maxItems) {
    val.forEach((item, idx) => checkNonEmptyString(item, maxLen, `${path}[${idx}]`, issues, ruleId));
    return;
  }
  addIssue(
    issues,
    CONTRACT_ERROR_CODES.INVALID_TYPE,
    path,
    `${path}: expected non-empty string or array of 1..${maxItems} non-empty strings`,
    ruleId,
  );
}

/**
 * Validate a single rule definition.
 * @param {unknown} rule
 * @param {{
 *   pathPrefix?: string,
 *   packLayer?: string,
 *   requirePackField?: boolean,
 *   registry?: import('./types.mjs').RegistryInterface,
 *   requireDetectorImpl?: boolean,
 *   requireTransformImpl?: boolean,
 *   capabilities?: import('./types.mjs').AdapterCapabilities | Record<string, boolean>,
 * }} [options]
 */
export function validateRule(rule, options = {}) {
  const issues = [];
  const pathPrefix = options.pathPrefix ?? 'rule';
  const registry = options.registry ?? null;
  const requireDetectorImpl = options.requireDetectorImpl === true;

  if (!isPlainObject(rule)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, pathPrefix, `${pathPrefix}: expected plain JSON object`);
    return makeResult(issues);
  }

  const ruleId = typeof rule.id === 'string' && rule.id.trim() ? rule.id : undefined;

  checkRequiredKeys(rule, ['id', 'when', 'do'], pathPrefix, issues, ruleId);
  if (options.requirePackField && !Object.hasOwn(rule, 'pack')) {
    addIssue(issues, CONTRACT_ERROR_CODES.MISSING_REQUIRED, `${pathPrefix}.pack`, `${pathPrefix}.pack: required on standalone rules`, ruleId);
  }
  checkUnknownKeys(rule, RULE_ALLOWED, pathPrefix, issues, ruleId);

  if (Object.hasOwn(rule, 'id')) {
    checkPatternString(rule.id, RE_SLUG, 'slug matching ^[a-z0-9][a-z0-9._-]{1,63}$', `${pathPrefix}.id`, issues, ruleId);
  }
  if (Object.hasOwn(rule, 'pack')) {
    if (!PACK_LAYER_SET.has(rule.pack)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${pathPrefix}.pack`, `${pathPrefix}.pack: expected universal, stack, or team`, ruleId);
    } else if (options.packLayer && rule.pack !== options.packLayer) {
      addIssue(
        issues,
        CONTRACT_ERROR_CODES.LAYER_MISMATCH,
        `${pathPrefix}.pack`,
        `${pathPrefix}.pack: rule pack "${rule.pack}" does not match parent pack layer "${options.packLayer}"`,
        ruleId,
      );
    }
  }
  if (Object.hasOwn(rule, 'enabled') && typeof rule.enabled !== 'boolean') {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${pathPrefix}.enabled`, `${pathPrefix}.enabled: expected boolean`, ruleId);
  }
  if (Object.hasOwn(rule, 'description') && (typeof rule.description !== 'string' || rule.description.length > 500)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${pathPrefix}.description`, `${pathPrefix}.description: expected string <= 500 chars`, ruleId);
  }
  if (Object.hasOwn(rule, 'tags')) {
    if (!Array.isArray(rule.tags) || rule.tags.length > 16 || new Set(rule.tags).size !== rule.tags.length) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${pathPrefix}.tags`, `${pathPrefix}.tags: expected <= 16 unique tag strings`, ruleId);
    } else {
      rule.tags.forEach((tag, idx) => checkPatternString(tag, RE_TAG, 'valid tag', `${pathPrefix}.tags[${idx}]`, issues, ruleId));
    }
  }

  // when
  let eventType = null;
  let whenRoles = null;
  if (Object.hasOwn(rule, 'when')) {
    const wp = `${pathPrefix}.when`;
    const w = rule.when;
    if (!isPlainObject(w)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, wp, `${wp}: expected plain object`, ruleId);
    } else {
      checkRequiredKeys(w, ['event'], wp, issues, ruleId);
      checkUnknownKeys(w, WHEN_ALLOWED, wp, issues, ruleId);

      if (Object.hasOwn(w, 'event')) {
        if (!EVENT_TYPE_SET.has(w.event)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${wp}.event`, `${wp}.event: expected start, tool_call, tool_result, or finish`, ruleId);
        } else {
          eventType = w.event;
        }
      }

      if (Object.hasOwn(w, 'role')) {
        if (typeof w.role === 'string') {
          if (!ROLE_SET.has(w.role)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${wp}.role`, `${wp}.role: expected chat, build, or review`, ruleId);
          } else {
            whenRoles = [w.role];
          }
        } else if (Array.isArray(w.role) && w.role.length >= 1 && w.role.length <= 3 && new Set(w.role).size === w.role.length && w.role.every((r) => ROLE_SET.has(r))) {
          whenRoles = w.role;
        } else {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${wp}.role`, `${wp}.role: expected role or unique non-empty array of roles`, ruleId);
        }
      }

      if (Object.hasOwn(w, 'model')) {
        validateModelCondition(w.model, `${wp}.model`, issues, ruleId);
      }

      if (Object.hasOwn(w, 'params') && !Object.hasOwn(w, 'detector')) {
        addIssue(
          issues,
          CONTRACT_ERROR_CODES.MISSING_REQUIRED,
          `${wp}.detector`,
          `${wp}.params: cannot specify detector params without when.detector`,
          ruleId,
        );
      }

      if (Object.hasOwn(w, 'detector')) {
        const validIdent = checkPatternString(w.detector, RE_IDENT, 'valid detector identifier', `${wp}.detector`, issues, ruleId);
        if (validIdent && registry) {
          const det = registry.getDetector(w.detector);
          if (!det) {
            addIssue(
              issues,
              CONTRACT_ERROR_CODES.UNKNOWN_DETECTOR,
              `${wp}.detector`,
              `${wp}.detector: unknown detector "${w.detector}" for rule "${ruleId ?? '<unknown>'}"`,
              ruleId,
            );
          } else {
            if (requireDetectorImpl && typeof det.run !== 'function') {
              addIssue(
                issues,
                CONTRACT_ERROR_CODES.UNKNOWN_DETECTOR,
                `${wp}.detector`,
                `${wp}.detector: detector "${w.detector}" has no executable implementation`,
                ruleId,
              );
            }
            if (det.events && eventType && !det.events.includes(eventType)) {
              addIssue(
                issues,
                CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_FIELD,
                `${wp}.detector`,
                `${wp}.detector: detector "${w.detector}" does not support event "${eventType}"`,
                ruleId,
              );
            }
            const paramIssues = registry.validateDetectorParams(w.detector, w.params, `${wp}.params`, ruleId);
            issues.push(...paramIssues);
          }
        }
      }

      if (Object.hasOwn(w, 'params')) {
        checkParamMapObject(w.params, `${wp}.params`, issues, ruleId);
      }

      // Event-scoped field constraints
      if (eventType === 'start') {
        for (const f of ['tool', 'path', 'command', 'verdict', 'finish_kind']) {
          if (Object.hasOwn(w, f)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_FIELD, `${wp}.${f}`, `${wp}.${f}: not allowed for event "start"`, ruleId);
          }
        }
      } else if (eventType === 'tool_call' || eventType === 'tool_result') {
        for (const f of ['verdict', 'finish_kind']) {
          if (Object.hasOwn(w, f)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_FIELD, `${wp}.${f}`, `${wp}.${f}: not allowed for event "${eventType}"`, ruleId);
          }
        }
      } else if (eventType === 'finish') {
        for (const f of ['tool', 'path', 'command']) {
          if (Object.hasOwn(w, f)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_FIELD, `${wp}.${f}`, `${wp}.${f}: not allowed for event "finish"`, ruleId);
          }
        }
      }

      if (Object.hasOwn(w, 'tool')) {
        if (!Array.isArray(w.tool) || w.tool.length === 0 || w.tool.length > 32) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${wp}.tool`, `${wp}.tool: expected non-empty array of <= 32 tool names`, ruleId);
        } else {
          w.tool.forEach((t, idx) => checkNonEmptyString(t, 128, `${wp}.tool[${idx}]`, issues, ruleId));
        }
      }
      if (Object.hasOwn(w, 'path')) {
        validateStringOrStringArray(w.path, 1024, 32, `${wp}.path`, issues, ruleId);
      }
      if (Object.hasOwn(w, 'command')) {
        validateStringOrStringArray(w.command, 1024, 32, `${wp}.command`, issues, ruleId);
      }
      if (Object.hasOwn(w, 'verdict') && !REVIEW_VERDICT_SET.has(w.verdict)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${wp}.verdict`, `${wp}.verdict: expected pass or needs-fix`, ruleId);
      }
      if (Object.hasOwn(w, 'finish_kind') && !FINISH_KIND_SET.has(w.finish_kind)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${wp}.finish_kind`, `${wp}.finish_kind: expected reply, completion_tool, stop, or review_verdict`, ruleId);
      }
    }
  }

  // do
  if (Object.hasOwn(rule, 'do')) {
    const dp = `${pathPrefix}.do`;
    const d = rule.do;
    if (!isPlainObject(d)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, dp, `${dp}: expected plain object`, ruleId);
    } else {
      checkUnknownKeys(d, ACTION_TYPE_SET, dp, issues, ruleId);
      const actionKeys = Object.keys(d).filter((k) => ACTION_TYPE_SET.has(k));
      if (actionKeys.length !== 1) {
        addIssue(
          issues,
          CONTRACT_ERROR_CODES.INVALID_TYPE,
          dp,
          `${dp}: expected exactly one action key (tell, change, refuse, or review)`,
          ruleId,
        );
      } else {
        const actionType = actionKeys[0];
        if (eventType && !ALLOWED_ACTIONS_BY_EVENT[eventType].includes(actionType)) {
          addIssue(
            issues,
            CONTRACT_ERROR_CODES.INCOMPATIBLE_EVENT_ACTION,
            `${dp}.${actionType}`,
            `${dp}.${actionType}: action "${actionType}" is not allowed on event "${eventType}" for rule "${ruleId ?? '<unknown>'}"`,
            ruleId,
          );
        }

        if (actionType === 'tell') {
          if (checkNonEmptyString(d.tell, 12000, `${dp}.tell`, issues, ruleId)) {
            checkTemplateFacts(d.tell, `${dp}.tell`, registry, issues, ruleId);
          }
        } else if (actionType === 'refuse') {
          if (checkNonEmptyString(d.refuse, 4000, `${dp}.refuse`, issues, ruleId)) {
            checkTemplateFacts(d.refuse, `${dp}.refuse`, registry, issues, ruleId);
          }
        } else if (actionType === 'review') {
          if (checkNonEmptyString(d.review, 12000, `${dp}.review`, issues, ruleId)) {
            checkTemplateFacts(d.review, `${dp}.review`, registry, issues, ruleId);
          }
          // Plan: Review applies on build finish attempts only.
          if (!whenRoles || whenRoles.length !== 1 || whenRoles[0] !== 'build') {
            addIssue(
              issues,
              CONTRACT_ERROR_CODES.INCOMPATIBLE_ROLE_ACTION,
              `${dp}.review`,
              `${dp}.review: action "review" requires when.role to be "build"`,
              ruleId,
            );
          }
        } else if (actionType === 'change') {
          let transformName = null;
          let transformParams;
          if (typeof d.change === 'string') {
            if (checkPatternString(d.change, RE_IDENT, 'valid transform identifier', `${dp}.change`, issues, ruleId)) {
              transformName = d.change;
            }
          } else if (isPlainObject(d.change)) {
            checkRequiredKeys(d.change, ['transform'], `${dp}.change`, issues, ruleId);
            checkUnknownKeys(d.change, CHANGE_OBJ_ALLOWED, `${dp}.change`, issues, ruleId);
            if (Object.hasOwn(d.change, 'transform')) {
              if (checkPatternString(d.change.transform, RE_IDENT, 'valid transform identifier', `${dp}.change.transform`, issues, ruleId)) {
                transformName = d.change.transform;
              }
            }
            if (Object.hasOwn(d.change, 'params')) {
              checkParamMapObject(d.change.params, `${dp}.change.params`, issues, ruleId);
              transformParams = d.change.params;
            }
          } else {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${dp}.change`, `${dp}.change: expected transform identifier or { transform, params? }`, ruleId);
          }

          if (transformName && registry) {
            const tr = registry.getTransform(transformName);
            if (!tr) {
              addIssue(
                issues,
                CONTRACT_ERROR_CODES.UNKNOWN_TRANSFORM,
                `${dp}.change`,
                `${dp}.change: unknown transform "${transformName}" for rule "${ruleId ?? '<unknown>'}"`,
                ruleId,
              );
            } else {
              if (options.requireTransformImpl && typeof tr.apply !== 'function') {
                addIssue(issues, CONTRACT_ERROR_CODES.UNKNOWN_TRANSFORM, `${dp}.change`,
                  `${dp}.change: transform "${transformName}" has no executable implementation`, ruleId);
              }
              const target = eventType === 'tool_call' ? 'input' : eventType === 'tool_result' ? 'output' : null;
              if (target && !tr.targets.includes(target)) {
                addIssue(
                  issues,
                  CONTRACT_ERROR_CODES.INCOMPATIBLE_TRANSFORM_TARGET,
                  `${dp}.change`,
                  `${dp}.change: transform "${transformName}" does not support "${target}" target (event "${eventType}")`,
                  ruleId,
                );
              }
              const paramIssues = registry.validateTransformParams(transformName, transformParams, `${dp}.change.params`, ruleId);
              issues.push(...paramIssues);
            }
          }
        }
      }
    }
  }

  // expect
  if (Object.hasOwn(rule, 'expect')) {
    const ep = `${pathPrefix}.expect`;
    const x = rule.expect;
    if (!isPlainObject(x)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, ep, `${ep}: expected plain object`, ruleId);
    } else {
      checkUnknownKeys(x, EXPECT_ALLOWED, ep, issues, ruleId);
      const hasDet = Object.hasOwn(x, 'detector');
      const hasCmd = Object.hasOwn(x, 'command');
      if (hasDet === hasCmd) {
        addIssue(
          issues,
          CONTRACT_ERROR_CODES.INVALID_EXPECT_CHECK,
          ep,
          `${ep}: expected exactly one of "detector" or "command"`,
          ruleId,
        );
      }
      if (hasCmd) {
        checkNonEmptyString(x.command, 1024, `${ep}.command`, issues, ruleId);
        if (Object.hasOwn(x, 'params')) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_EXPECT_CHECK, `${ep}.params`, `${ep}.params: not allowed when expect.command is used`, ruleId);
        }
      }
      if (hasDet) {
        const validIdent = checkPatternString(x.detector, RE_IDENT, 'valid detector identifier', `${ep}.detector`, issues, ruleId);
        if (Object.hasOwn(x, 'params')) {
          checkParamMapObject(x.params, `${ep}.params`, issues, ruleId);
        }
        if (validIdent && registry) {
          const det = registry.getDetector(x.detector);
          if (!det) {
            addIssue(
              issues,
              CONTRACT_ERROR_CODES.UNKNOWN_DETECTOR,
              `${ep}.detector`,
              `${ep}.detector: unknown expect detector "${x.detector}" for rule "${ruleId ?? '<unknown>'}"`,
              ruleId,
            );
          } else {
            if (!det.supportsExpect) {
              addIssue(
                issues,
                CONTRACT_ERROR_CODES.UNSUPPORTED_EXPECT_DETECTOR,
                `${ep}.detector`,
                `${ep}.detector: detector "${x.detector}" cannot be used in expect`,
                ruleId,
              );
            }
            if (requireDetectorImpl && typeof det.run !== 'function') {
              addIssue(
                issues,
                CONTRACT_ERROR_CODES.UNKNOWN_DETECTOR,
                `${ep}.detector`,
                `${ep}.detector: expect detector "${x.detector}" has no executable implementation`,
                ruleId,
              );
            }
            const paramIssues = registry.validateDetectorParams(x.detector, x.params, `${ep}.params`, ruleId);
            issues.push(...paramIssues);
          }
        }
      }
      if (Object.hasOwn(x, 'within_turns')) {
        checkIntRange(x.within_turns, 1, 1000, `${ep}.within_turns`, issues, ruleId);
      }
    }
  }

  // if_ignored
  if (Object.hasOwn(rule, 'if_ignored')) {
    const ip = `${pathPrefix}.if_ignored`;
    if (!Object.hasOwn(rule, 'expect')) {
      addIssue(
        issues,
        CONTRACT_ERROR_CODES.MISSING_EXPECT_FOR_IF_IGNORED,
        ip,
        `${ip}: if_ignored requires an expect clause`,
        ruleId,
      );
    }
    if (!isPlainObject(rule.if_ignored)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, ip, `${ip}: expected plain object`, ruleId);
    } else {
      checkRequiredKeys(rule.if_ignored, ['refuse'], ip, issues, ruleId);
      checkUnknownKeys(rule.if_ignored, IF_IGNORED_ALLOWED, ip, issues, ruleId);
      if (Object.hasOwn(rule.if_ignored, 'refuse')) {
        if (checkNonEmptyString(rule.if_ignored.refuse, 4000, `${ip}.refuse`, issues, ruleId)) {
          checkTemplateFacts(rule.if_ignored.refuse, `${ip}.refuse`, registry, issues, ruleId);
        }
      }
    }
  }

  // limit
  if (Object.hasOwn(rule, 'limit')) {
    const lp = `${pathPrefix}.limit`;
    if (!isPlainObject(rule.limit)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, lp, `${lp}: expected plain object`, ruleId);
    } else {
      checkUnknownKeys(rule.limit, LIMIT_ALLOWED, lp, issues, ruleId);
      if (Object.keys(rule.limit).length === 0) {
        addIssue(issues, CONTRACT_ERROR_CODES.MISSING_REQUIRED, lp, `${lp}: limit must specify per_session and/or cooldown_turns`, ruleId);
      }
      if (Object.hasOwn(rule.limit, 'per_session')) {
        checkIntRange(rule.limit.per_session, 1, 1000, `${lp}.per_session`, issues, ruleId);
      }
      if (Object.hasOwn(rule.limit, 'cooldown_turns')) {
        checkIntRange(rule.limit.cooldown_turns, 0, 500, `${lp}.cooldown_turns`, issues, ruleId);
      }
    }
  }

  // Adapter capability fail-closed check (only for enabled rules)
  if (options.capabilities && rule.enabled !== false) {
    const capCheck = checkRuleCapabilities(rule, options.capabilities);
    issues.push(...capCheck.issues);
  }

  return makeResult(issues);
}

const PACK_REQUIRED = ['schema_version', 'pack_id', 'layer', 'version', 'owner', 'rules'];
const PACK_ALLOWED = new Set([...PACK_REQUIRED, 'digest', 'description', 'disabled_rules']);

/**
 * Validate a declarative rule pack (envelope + digest + duplicate IDs + all rules).
 */
export function validateRulePack(pack, options = {}) {
  const issues = [];
  if (!isPlainObject(pack)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'pack', 'pack: expected plain JSON object');
    return makeResult(issues);
  }

  checkRequiredKeys(pack, PACK_REQUIRED, 'pack', issues);
  checkUnknownKeys(pack, PACK_ALLOWED, 'pack', issues);

  if (pack.schema_version !== SCHEMA_VERSIONS.RULE_PACK) {
    addIssue(
      issues,
      CONTRACT_ERROR_CODES.INVALID_ENUM,
      'pack.schema_version',
      `pack.schema_version: expected "${SCHEMA_VERSIONS.RULE_PACK}"`,
    );
  }
  if (Object.hasOwn(pack, 'pack_id')) {
    checkPatternString(pack.pack_id, RE_SLUG, 'pack slug', 'pack.pack_id', issues);
  }
  const validLayer = typeof pack.layer === 'string' && PACK_LAYER_SET.has(pack.layer);
  if (Object.hasOwn(pack, 'layer') && !validLayer) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, 'pack.layer', 'pack.layer: expected universal, stack, or team');
  }
  if (Object.hasOwn(pack, 'version')) {
    checkPatternString(pack.version, RE_SEMVER, 'semver string', 'pack.version', issues);
  }
  if (Object.hasOwn(pack, 'owner')) {
    checkNonEmptyString(pack.owner, 128, 'pack.owner', issues);
  }
  if (Object.hasOwn(pack, 'description') && (typeof pack.description !== 'string' || pack.description.length > 1000)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'pack.description', 'pack.description: expected string <= 1000 chars');
  }
  if (Object.hasOwn(pack, 'digest')) {
    if (checkPatternString(pack.digest, RE_SHA256_PREFIXED, 'sha256:<64-hex>', 'pack.digest', issues)) {
      if (options.verifyDigest !== false) {
        const computed = computePackDigest(pack);
        if (pack.digest !== computed) {
          addIssue(
            issues,
            CONTRACT_ERROR_CODES.INVALID_DIGEST,
            'pack.digest',
            `pack.digest: mismatch (declared ${pack.digest}, computed ${computed})`,
          );
        }
      }
    }
  }
  if (Object.hasOwn(pack, 'disabled_rules')) {
    if (!Array.isArray(pack.disabled_rules) || pack.disabled_rules.length > 200 || new Set(pack.disabled_rules).size !== pack.disabled_rules.length) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'pack.disabled_rules', 'pack.disabled_rules: expected <= 200 unique rule IDs');
    } else {
      pack.disabled_rules.forEach((id, idx) => {
        checkPatternString(id, RE_SLUG, 'rule ID slug', `pack.disabled_rules[${idx}]`, issues);
      });
    }
  }

  if (Object.hasOwn(pack, 'rules')) {
    if (!Array.isArray(pack.rules)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'pack.rules', 'pack.rules: expected array');
    } else {
      if (pack.rules.length > 200) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RANGE, 'pack.rules', 'pack.rules: exceeds maximum of 200 rules');
      }
      const seenIds = new Set();
      const packDisabledSet = Array.isArray(pack.disabled_rules) ? new Set(pack.disabled_rules) : new Set();
      pack.rules.forEach((rule, idx) => {
        const isDisabledInPack = isPlainObject(rule) && typeof rule.id === 'string' && packDisabledSet.has(rule.id);
        const res = validateRule(rule, {
          ...options,
          capabilities: isDisabledInPack ? undefined : options.capabilities,
          pathPrefix: `pack.rules[${idx}]`,
          packLayer: validLayer ? pack.layer : undefined,
          requirePackField: false,
        });
        issues.push(...res.issues);
        if (isPlainObject(rule) && typeof rule.id === 'string' && rule.id.length > 0) {
          if (seenIds.has(rule.id)) {
            addIssue(
              issues,
              CONTRACT_ERROR_CODES.DUPLICATE_RULE_ID,
              `pack.rules[${idx}].id`,
              `pack.rules[${idx}].id: duplicate rule id "${rule.id}" in pack "${pack.pack_id ?? '<unknown>'}"`,
              rule.id,
            );
          } else {
            seenIds.add(rule.id);
          }
        }
      });
    }
  }

  return makeResult(issues);
}

/**
 * Validate and resolve multiple rule packs for activation:
 * - Validates every pack fail-closed against schema, registry, and adapter capabilities.
 * - Rejects same-layer rule ID collisions even if masked by a higher layer (Step 3).
 * - Requires explicit approval for team packs. An omitted allowlist approves none.
 * - Resolves whole-rule overrides (team > stack > universal), explicit disablement,
 *   and produces an `explain` table plus deterministically sorted `activeRules`.
 * Use validateRulePack for structural checks without a registry or adapter.
 */
export function validateRulePacksForActivation(packs, options = {}) {
  const issues = [];
  const warnings = [];
  const explain = [];

  if (!Array.isArray(packs)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'packs', 'packs: expected array of rule packs');
    return { ok: false, activeRules: [], explain, warnings, errors: issues.map((i) => i.message), issues };
  }

  const approvedSet = new Set(options.approvedTeamDigests ?? []);
  const registry = options.registry ?? createRegistry();
  const skipUnapproved = options.skipUnapprovedTeamPacks === true;

  const validatedPacks = [];
  for (let i = 0; i < packs.length; i++) {
    const pack = packs[i];
    const packLabel = isPlainObject(pack) && typeof pack.pack_id === 'string' ? pack.pack_id : `packs[${i}]`;

    // Check repository team pack approval before activating
    if (isPlainObject(pack) && pack.layer === 'team') {
      const digest = computePackDigest(pack);
      if (!approvedSet.has(digest)) {
        if (skipUnapproved) {
          warnings.push(`Skipped unapproved team pack "${packLabel}" (digest ${digest})`);
          if (Array.isArray(pack.rules)) {
            for (const r of pack.rules) {
              explain.push({
                rule_id: typeof r?.id === 'string' ? r.id : '<unknown>',
                status: 'rejected',
                pack_id: packLabel,
                pack_layer: 'team',
                pack_version: typeof pack.version === 'string' ? pack.version : '0.0.0',
                reason: 'unapproved_pack',
              });
            }
          }
          continue;
        }
        addIssue(
          issues,
          CONTRACT_ERROR_CODES.UNAPPROVED_PACK,
          `packs[${i}]`,
          `team pack "${packLabel}" (${digest}) is not approved for this repository`,
        );
        continue;
      }
    }

    const res = validateRulePack(pack, { registry, requireDetectorImpl: true, requireTransformImpl: true });
    if (!res.ok) {
      for (const iss of res.issues) {
        issues.push({ ...iss, path: `packs[${i}].${iss.path}` });
      }
      if (isPlainObject(pack) && Array.isArray(pack.rules)) {
        for (const [idx, r] of pack.rules.entries()) {
          const path = `pack.rules[${idx}]`;
          const issue = res.issues.find((iss) => iss.path === path || iss.path.startsWith(`${path}.`));
          if (issue) {
            explain.push({
              rule_id: typeof r?.id === 'string' ? r.id : '<unknown>',
              status: 'rejected',
              pack_id: packLabel,
              pack_layer: pack.layer,
              pack_version: pack.version,
              reason: issue.message,
            });
          }
        }
      }
      continue;
    }

    validatedPacks.push({ pack, digest: computePackDigest(pack) });
  }

  // Reject same-layer rule ID collisions even when masked by a higher layer.
  const seenByLayer = {
    universal: new Map(),
    stack: new Map(),
    team: new Map(),
  };
  for (const { pack } of validatedPacks) {
    const layerMap = seenByLayer[pack.layer];
    for (const rule of pack.rules) {
      if (layerMap.has(rule.id)) {
        const firstPackId = layerMap.get(rule.id);
        addIssue(
          issues,
          CONTRACT_ERROR_CODES.DUPLICATE_RULE_ID,
          `layer.${pack.layer}.${rule.id}`,
          `same-layer collision for rule "${rule.id}" in layer "${pack.layer}" (packs "${firstPackId}" and "${pack.pack_id}")`,
          rule.id,
        );
      } else {
        layerMap.set(rule.id, pack.pack_id);
      }
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      activeRules: [],
      explain,
      warnings,
      errors: issues.map((i) => i.message),
      issues,
    };
  }

  // Resolve in ascending precedence order: universal -> stack -> team
  const layerRank = (layer) => PACK_LAYERS.indexOf(layer);
  const orderedPacks = [...validatedPacks].sort((a, b) => {
    const diff = layerRank(a.pack.layer) - layerRank(b.pack.layer);
    if (diff !== 0) return diff;
    return a.pack.pack_id < b.pack.pack_id ? -1 : a.pack.pack_id > b.pack.pack_id ? 1 : 0;
  });

  /** @type {Map<string, { resolved: import('./types.mjs').ResolvedRule, disabled: boolean, disabledBy?: string }>} */
  const resolvedById = new Map();

  for (const { pack, digest } of orderedPacks) {
    for (const rule of pack.rules) {
      const prev = resolvedById.get(rule.id);
      if (prev && !prev.disabled) {
        explain.push({
          rule_id: rule.id,
          status: 'overridden',
          pack_id: prev.resolved.pack_id,
          pack_layer: prev.resolved.pack_layer,
          pack_version: prev.resolved.pack_version,
          overridden_by_pack_id: pack.pack_id,
        });
      }
      const normalizedRule = { ...structuredClone(rule), pack: pack.layer };
      const entry = {
        resolved: {
          rule: normalizedRule,
          pack_id: pack.pack_id,
          pack_layer: pack.layer,
          pack_version: pack.version,
          pack_digest: digest,
        },
        disabled: rule.enabled === false,
        disabledBy: rule.enabled === false ? pack.pack_id : undefined,
      };
      resolvedById.set(rule.id, entry);
    }

    if (Array.isArray(pack.disabled_rules)) {
      const ownIds = new Set(pack.rules.map((rule) => rule.id));
      for (const targetId of pack.disabled_rules) {
        // Peer definitions are outside this pack's scope, regardless of sort order.
        if (seenByLayer[pack.layer].has(targetId) && !ownIds.has(targetId)) continue;
        const existing = resolvedById.get(targetId);
        if (existing) {
          existing.disabled = true;
          existing.disabledBy = pack.pack_id;
        } else {
          explain.push({
            rule_id: targetId,
            status: 'disabled',
            pack_id: pack.pack_id,
            pack_layer: pack.layer,
            pack_version: pack.version,
            reason: `disabled by ${pack.pack_id}`,
          });
        }
      }
    }
  }

  const activeRules = [];
  for (const [ruleId, entry] of resolvedById.entries()) {
    if (entry.disabled) {
      explain.push({
        rule_id: ruleId,
        status: 'disabled',
        pack_id: entry.resolved.pack_id,
        pack_layer: entry.resolved.pack_layer,
        pack_version: entry.resolved.pack_version,
        reason: `disabled by ${entry.disabledBy}`,
      });
    } else {
      const capCheck = checkRuleCapabilities(entry.resolved.rule, options.capabilities);
      if (!capCheck.ok) {
        issues.push(...capCheck.issues);
        explain.push({
          rule_id: ruleId,
          status: 'rejected',
          pack_id: entry.resolved.pack_id,
          pack_layer: entry.resolved.pack_layer,
          pack_version: entry.resolved.pack_version,
          reason: capCheck.issues[0].message,
        });
        continue;
      }
      activeRules.push(entry.resolved);
      explain.push({
        rule_id: ruleId,
        status: 'active',
        pack_id: entry.resolved.pack_id,
        pack_layer: entry.resolved.pack_layer,
        pack_version: entry.resolved.pack_version,
      });
    }
  }

  if (issues.length > 0) {
    return {
      ok: false,
      activeRules: [],
      explain,
      warnings,
      errors: issues.map((i) => i.message),
      issues,
    };
  }

  // Guarantee 5 deterministic ordering: team > stack > universal, then stable rule ID.
  const precedenceIndex = (layer) => PACK_PRECEDENCE.indexOf(layer);
  activeRules.sort((a, b) => {
    const pDiff = precedenceIndex(a.pack_layer) - precedenceIndex(b.pack_layer);
    if (pDiff !== 0) return pDiff;
    return a.rule.id < b.rule.id ? -1 : a.rule.id > b.rule.id ? 1 : 0;
  });

  return {
    ok: true,
    activeRules,
    explain,
    warnings,
    errors: [],
    issues: [],
  };
}

// ---------------------------------------------------------------------------
// 3. Intervention Record Validator (schema/record.schema.json)
// ---------------------------------------------------------------------------

const RECORD_REQUIRED = [
  'schema_version', 'record_id', 'session_id', 'phase', 'role', 'mode',
  'opportunity', 'decision', 'delivery', 'response', 'cost', 'trace',
];
const RECORD_ALLOWED = new Set(RECORD_REQUIRED);
const OPP_REQUIRED = [
  'event_type', 'turn', 'seq', 'rule_id', 'pack_id', 'pack_layer',
  'pack_version', 'engine_version', 'model', 'action_type',
];
const OPP_ALLOWED = new Set([
  ...OPP_REQUIRED,
  'call_id', 'pack_digest', 'normalized_model', 'target', 'obligation_armed', 'obligation_id',
]);
const DECISION_ALLOWED = new Set([
  'status', 'suppression_reason', 'superseded_by_rule_id',
  'budget_slot_consumer_rule_id', 'combined_with_rule_ids',
]);
const DELIVERY_ALLOWED = new Set([
  'status', 'failure_reason', 'injected_bytes', 'proposed_bytes',
  'stored_artifact_path', 'input_rewrite', 'prompt_position',
]);
const INPUT_REWRITE_ALLOWED = new Set(['before_sha256', 'after_sha256', 'summary']);
const RESPONSE_ALLOWED = new Set([
  'status', 'expected_within_turns', 'observed_at_turn',
  'turns_after_delivery', 'deadline_turn', 'cleared_finish_gate', 'detail',
]);
const COST_ALLOWED = new Set(['direct', 'total']);
const DIRECT_COST_ALLOWED = new Set([
  'injected_bytes', 'input_tokens', 'output_tokens', 'cache_read_tokens',
  'cache_write_tokens', 'cache_hit_share', 'elapsed_ms', 'spend_usd',
]);
const TOTAL_COST_ALLOWED = new Set([
  'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens',
  'cache_hit_share', 'elapsed_ms', 'spend_usd', 'review_sessions', 'retry_count',
]);
const TRACE_ALLOWED = new Set(['incomplete', 'incomplete_reasons', 'redacted', 'replayable', 'timestamp']);

function validateCostBlock(block, allowedSet, path, requireInjectedBytes, issues) {
  if (!isPlainObject(block)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, path, `${path}: expected plain object`);
    return;
  }
  if (requireInjectedBytes) {
    checkRequiredKeys(block, ['injected_bytes'], path, issues);
  }
  checkUnknownKeys(block, allowedSet, path, issues);
  if (Object.hasOwn(block, 'injected_bytes')) {
    checkIntRange(block.injected_bytes, 0, Number.MAX_SAFE_INTEGER, `${path}.injected_bytes`, issues);
  }
  for (const field of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'elapsed_ms']) {
    if (Object.hasOwn(block, field)) {
      checkNullableNumber(block[field], 0, Number.MAX_SAFE_INTEGER, true, `${path}.${field}`, issues);
    }
  }
  if (Object.hasOwn(block, 'cache_hit_share')) {
    checkNullableNumber(block.cache_hit_share, 0, 1, false, `${path}.cache_hit_share`, issues);
  }
  if (Object.hasOwn(block, 'spend_usd')) {
    checkNullableNumber(block.spend_usd, 0, Number.MAX_VALUE, false, `${path}.spend_usd`, issues);
  }
  if (Object.hasOwn(block, 'review_sessions')) {
    checkIntRange(block.review_sessions, 0, Number.MAX_SAFE_INTEGER, `${path}.review_sessions`, issues);
  }
  if (Object.hasOwn(block, 'retry_count')) {
    checkIntRange(block.retry_count, 0, Number.MAX_SAFE_INTEGER, `${path}.retry_count`, issues);
  }
}

export function validateRecord(record) {
  const issues = [];
  if (!isPlainObject(record)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'record', 'record: expected plain JSON object');
    return makeResult(issues);
  }

  checkRequiredKeys(record, RECORD_REQUIRED, 'record', issues);
  checkUnknownKeys(record, RECORD_ALLOWED, 'record', issues);

  if (record.schema_version !== SCHEMA_VERSIONS.RECORD) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, 'record.schema_version', `record.schema_version: expected "${SCHEMA_VERSIONS.RECORD}"`);
  }
  if (Object.hasOwn(record, 'record_id')) checkPatternString(record.record_id, RE_SESSION_ID, 'valid record_id', 'record.record_id', issues);
  if (Object.hasOwn(record, 'session_id')) checkPatternString(record.session_id, RE_SESSION_ID, 'valid session_id', 'record.session_id', issues);
  if (Object.hasOwn(record, 'phase')) checkPatternString(record.phase, RE_PHASE, 'valid phase', 'record.phase', issues);
  if (Object.hasOwn(record, 'role') && !ROLE_SET.has(record.role)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, 'record.role', 'record.role: expected chat, build, or review');
  }
  if (Object.hasOwn(record, 'mode') && !RECORD_MODE_SET.has(record.mode)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, 'record.mode', 'record.mode: expected active, silent, or replay');
  }

  // opportunity
  if (Object.hasOwn(record, 'opportunity')) {
    const o = record.opportunity;
    const op = 'record.opportunity';
    if (!isPlainObject(o)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, op, `${op}: expected plain object`);
    } else {
      checkRequiredKeys(o, OPP_REQUIRED, op, issues);
      checkUnknownKeys(o, OPP_ALLOWED, op, issues);
      if (Object.hasOwn(o, 'event_type') && !EVENT_TYPE_SET.has(o.event_type)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${op}.event_type`, `${op}.event_type: invalid event type`);
      }
      if (Object.hasOwn(o, 'turn')) checkIntRange(o.turn, 0, Number.MAX_SAFE_INTEGER, `${op}.turn`, issues);
      if (Object.hasOwn(o, 'seq')) checkIntRange(o.seq, 0, Number.MAX_SAFE_INTEGER, `${op}.seq`, issues);
      if (Object.hasOwn(o, 'call_id') && o.call_id !== null) checkNonEmptyString(o.call_id, 128, `${op}.call_id`, issues);
      if (Object.hasOwn(o, 'rule_id')) checkPatternString(o.rule_id, RE_SLUG, 'rule ID slug', `${op}.rule_id`, issues);
      if (Object.hasOwn(o, 'pack_id')) checkPatternString(o.pack_id, RE_SLUG, 'pack ID slug', `${op}.pack_id`, issues);
      if (Object.hasOwn(o, 'pack_layer') && !PACK_LAYER_SET.has(o.pack_layer)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${op}.pack_layer`, `${op}.pack_layer: expected universal, stack, or team`);
      }
      if (Object.hasOwn(o, 'pack_version')) checkPatternString(o.pack_version, RE_SEMVER, 'semver', `${op}.pack_version`, issues);
      if (Object.hasOwn(o, 'pack_digest') && o.pack_digest !== null) {
        checkPatternString(o.pack_digest, RE_SHA256_PREFIXED, 'sha256:<64-hex> or null', `${op}.pack_digest`, issues);
      }
      if (Object.hasOwn(o, 'engine_version')) checkPatternString(o.engine_version, RE_SEMVER, 'semver', `${op}.engine_version`, issues);
      if (Object.hasOwn(o, 'model')) checkNonEmptyString(o.model, 200, `${op}.model`, issues);
      if (Object.hasOwn(o, 'normalized_model')) checkNonEmptyString(o.normalized_model, 200, `${op}.normalized_model`, issues);
      if (Object.hasOwn(o, 'action_type') && !ACTION_TYPE_SET.has(o.action_type)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${op}.action_type`, `${op}.action_type: invalid action type`);
      }
      if (Object.hasOwn(o, 'target') && !ACTION_TARGET_SET.has(o.target)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${op}.target`, `${op}.target: invalid action target`);
      }
      if (Object.hasOwn(o, 'obligation_armed') && typeof o.obligation_armed !== 'boolean') {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${op}.obligation_armed`, `${op}.obligation_armed: expected boolean`);
      }
      if (Object.hasOwn(o, 'obligation_id') && o.obligation_id !== null) {
        checkNonEmptyString(o.obligation_id, 128, `${op}.obligation_id`, issues);
      }
    }
  }

  // decision
  if (Object.hasOwn(record, 'decision')) {
    const d = record.decision;
    const dp = 'record.decision';
    if (!isPlainObject(d)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, dp, `${dp}: expected plain object`);
    } else {
      checkRequiredKeys(d, ['status'], dp, issues);
      checkUnknownKeys(d, DECISION_ALLOWED, dp, issues);
      if (Object.hasOwn(d, 'status') && !DECISION_STATUS_SET.has(d.status)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${dp}.status`, `${dp}.status: expected selected or suppressed`);
      }
      if (Object.hasOwn(d, 'suppression_reason') && d.suppression_reason !== null && !SUPPRESSION_REASON_SET.has(d.suppression_reason)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${dp}.suppression_reason`, `${dp}.suppression_reason: invalid suppression reason`);
      }
      if (d.status === 'suppressed' && (typeof d.suppression_reason !== 'string' || !SUPPRESSION_REASON_SET.has(d.suppression_reason))) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, `${dp}.suppression_reason`, `${dp}: suppressed decisions require a valid suppression_reason`);
      }
      if (d.status === 'selected' && d.suppression_reason !== undefined && d.suppression_reason !== null) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, `${dp}.suppression_reason`, `${dp}: selected decisions must have null or omitted suppression_reason`);
      }
      for (const rf of ['superseded_by_rule_id', 'budget_slot_consumer_rule_id']) {
        if (Object.hasOwn(d, rf) && d[rf] !== null) {
          checkPatternString(d[rf], RE_SLUG, 'rule ID slug or null', `${dp}.${rf}`, issues);
        }
      }
      if (Object.hasOwn(d, 'combined_with_rule_ids')) {
        if (!Array.isArray(d.combined_with_rule_ids)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${dp}.combined_with_rule_ids`, `${dp}.combined_with_rule_ids: expected array`);
        } else {
          d.combined_with_rule_ids.forEach((id, idx) => checkPatternString(id, RE_SLUG, 'rule ID slug', `${dp}.combined_with_rule_ids[${idx}]`, issues));
        }
      }
    }
  }

  // delivery
  if (Object.hasOwn(record, 'delivery')) {
    const dl = record.delivery;
    const dlp = 'record.delivery';
    if (!isPlainObject(dl)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, dlp, `${dlp}: expected plain object`);
    } else {
      checkRequiredKeys(dl, ['status', 'injected_bytes'], dlp, issues);
      checkUnknownKeys(dl, DELIVERY_ALLOWED, dlp, issues);
      if (Object.hasOwn(dl, 'status') && !DELIVERY_STATUS_SET.has(dl.status)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${dlp}.status`, `${dlp}.status: expected proposed, delivered, failed, or not_attempted`);
      }
      if (Object.hasOwn(dl, 'injected_bytes')) checkIntRange(dl.injected_bytes, 0, Number.MAX_SAFE_INTEGER, `${dlp}.injected_bytes`, issues);
      if (Object.hasOwn(dl, 'proposed_bytes')) checkIntRange(dl.proposed_bytes, 0, Number.MAX_SAFE_INTEGER, `${dlp}.proposed_bytes`, issues);
      if (Object.hasOwn(dl, 'failure_reason') && dl.failure_reason !== null) {
        checkNonEmptyString(dl.failure_reason, 1000, `${dlp}.failure_reason`, issues);
      }
      if (dl.status === 'failed' && (typeof dl.failure_reason !== 'string' || dl.failure_reason.trim().length === 0)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, `${dlp}.failure_reason`, `${dlp}: failed delivery requires non-empty failure_reason`);
      }
      if (Object.hasOwn(dl, 'stored_artifact_path') && dl.stored_artifact_path !== null && (typeof dl.stored_artifact_path !== 'string' || dl.stored_artifact_path.length > 4096)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${dlp}.stored_artifact_path`, `${dlp}.stored_artifact_path: expected string <= 4096 chars or null`);
      }
      if (Object.hasOwn(dl, 'input_rewrite') && dl.input_rewrite !== null) {
        const ir = dl.input_rewrite;
        const irp = `${dlp}.input_rewrite`;
        if (!isPlainObject(ir)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, irp, `${irp}: expected object or null`);
        } else {
          checkRequiredKeys(ir, ['summary'], irp, issues);
          checkUnknownKeys(ir, INPUT_REWRITE_ALLOWED, irp, issues);
          if (Object.hasOwn(ir, 'summary')) checkNonEmptyString(ir.summary, 1000, `${irp}.summary`, issues);
          if (Object.hasOwn(ir, 'before_sha256')) checkPatternString(ir.before_sha256, RE_SHA256_PREFIXED, 'sha256:<64-hex>', `${irp}.before_sha256`, issues);
          if (Object.hasOwn(ir, 'after_sha256')) checkPatternString(ir.after_sha256, RE_SHA256_PREFIXED, 'sha256:<64-hex>', `${irp}.after_sha256`, issues);
        }
      }
      if (Object.hasOwn(dl, 'prompt_position') && dl.prompt_position !== null && !PROMPT_POSITION_SET.has(dl.prompt_position)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${dlp}.prompt_position`, `${dlp}.prompt_position: invalid prompt position`);
      }
    }
  }

  // Cross-field invariants between decision, delivery, mode, and cost
  if (isPlainObject(record.decision) && isPlainObject(record.delivery)) {
    if (record.decision.status === 'suppressed' && record.delivery.status !== 'not_attempted') {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, 'record.delivery.status', 'record.delivery.status: suppressed decision must have delivery.status = "not_attempted"');
    }
    if (record.decision.status === 'selected' && record.delivery.status === 'not_attempted') {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, 'record.delivery.status', 'record.delivery.status: selected decision cannot have delivery.status = "not_attempted"');
    }
    if (
      (record.mode === 'silent' || record.mode === 'replay') &&
      record.delivery.status !== 'proposed' &&
      record.delivery.status !== 'not_attempted'
    ) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, 'record.delivery.status', `record.delivery.status: mode "${record.mode}" only allows delivery.status "proposed" or "not_attempted"`);
    }
    if ((record.mode === 'silent' || record.mode === 'replay' || record.delivery.status !== 'delivered') && record.delivery.injected_bytes > 0) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, 'record.delivery.injected_bytes', 'record.delivery.injected_bytes: must be 0 unless mode is "active" and delivery.status is "delivered"');
    }
  }

  // response
  if (Object.hasOwn(record, 'response')) {
    const r = record.response;
    const rp = 'record.response';
    if (!isPlainObject(r)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, rp, `${rp}: expected plain object`);
    } else {
      checkRequiredKeys(r, ['status'], rp, issues);
      checkUnknownKeys(r, RESPONSE_ALLOWED, rp, issues);
      if (Object.hasOwn(r, 'status') && !RESPONSE_STATUS_SET.has(r.status)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${rp}.status`, `${rp}.status: expected one of within_window, late_pass, miss, incomplete, unknown, unmeasured, none`);
      }
      if (Object.hasOwn(r, 'expected_within_turns')) checkNullableNumber(r.expected_within_turns, 1, Number.MAX_SAFE_INTEGER, true, `${rp}.expected_within_turns`, issues);
      if (Object.hasOwn(r, 'observed_at_turn')) checkNullableNumber(r.observed_at_turn, 0, Number.MAX_SAFE_INTEGER, true, `${rp}.observed_at_turn`, issues);
      if (Object.hasOwn(r, 'turns_after_delivery')) checkNullableNumber(r.turns_after_delivery, 0, Number.MAX_SAFE_INTEGER, true, `${rp}.turns_after_delivery`, issues);
      if (Object.hasOwn(r, 'deadline_turn')) checkNullableNumber(r.deadline_turn, 0, Number.MAX_SAFE_INTEGER, true, `${rp}.deadline_turn`, issues);
      if (Object.hasOwn(r, 'cleared_finish_gate') && typeof r.cleared_finish_gate !== 'boolean') {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${rp}.cleared_finish_gate`, `${rp}.cleared_finish_gate: expected boolean`);
      }
      if (Object.hasOwn(r, 'detail') && r.detail !== null && (typeof r.detail !== 'string' || r.detail.length > 1000)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${rp}.detail`, `${rp}.detail: expected string <= 1000 chars or null`);
      }
    }
  }

  // cost
  if (Object.hasOwn(record, 'cost')) {
    const c = record.cost;
    const cp = 'record.cost';
    if (!isPlainObject(c)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, cp, `${cp}: expected plain object`);
    } else {
      checkRequiredKeys(c, ['direct'], cp, issues);
      checkUnknownKeys(c, COST_ALLOWED, cp, issues);
      if (Object.hasOwn(c, 'direct')) {
        validateCostBlock(c.direct, DIRECT_COST_ALLOWED, `${cp}.direct`, true, issues);
        if (
          isPlainObject(c.direct) &&
          isPlainObject(record.delivery) &&
          Number.isSafeInteger(c.direct.injected_bytes) &&
          Number.isSafeInteger(record.delivery.injected_bytes) &&
          c.direct.injected_bytes !== record.delivery.injected_bytes
        ) {
          addIssue(
            issues,
            CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT,
            `${cp}.direct.injected_bytes`,
            `${cp}.direct.injected_bytes (${c.direct.injected_bytes}) must equal record.delivery.injected_bytes (${record.delivery.injected_bytes})`,
          );
        }
      }
      if (Object.hasOwn(c, 'total') && c.total !== null) {
        validateCostBlock(c.total, TOTAL_COST_ALLOWED, `${cp}.total`, false, issues);
      }
    }
  }

  // trace
  if (Object.hasOwn(record, 'trace')) {
    const t = record.trace;
    const tp = 'record.trace';
    if (!isPlainObject(t)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, tp, `${tp}: expected plain object`);
    } else {
      checkRequiredKeys(t, ['incomplete', 'redacted', 'replayable'], tp, issues);
      checkUnknownKeys(t, TRACE_ALLOWED, tp, issues);
      for (const bf of ['incomplete', 'redacted', 'replayable']) {
        if (Object.hasOwn(t, bf) && typeof t[bf] !== 'boolean') {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${tp}.${bf}`, `${tp}.${bf}: expected boolean`);
        }
      }
      if (Object.hasOwn(t, 'incomplete_reasons')) {
        if (
          !Array.isArray(t.incomplete_reasons) ||
          new Set(t.incomplete_reasons).size !== t.incomplete_reasons.length ||
          !t.incomplete_reasons.every((r) => INCOMPLETE_TRACE_REASON_SET.has(r))
        ) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${tp}.incomplete_reasons`, `${tp}.incomplete_reasons: expected unique valid incomplete trace reasons`);
        }
      }
      if (t.incomplete === true && (!Array.isArray(t.incomplete_reasons) || t.incomplete_reasons.length === 0)) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, `${tp}.incomplete_reasons`, `${tp}: incomplete trace must list at least one incomplete_reason`);
      }
      if (Array.isArray(t.incomplete_reasons) && t.incomplete_reasons.length) {
        if (t.incomplete === false) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, `${tp}.incomplete`, 'record.trace: a complete trace cannot list incomplete reasons');
        }
        const interrupted = t.incomplete_reasons.some((reason) => ['cancelled', 'timeout', 'missing_observations'].includes(reason));
        if (interrupted && isPlainObject(record.response)) {
          const allowed = record.opportunity?.obligation_armed
            ? ['unknown', 'incomplete']
            : ['unknown', 'incomplete', 'none', 'unmeasured'];
          if (!allowed.includes(record.response.status)) {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, 'record.response.status', `record.response.status: interrupted trace requires one of ${allowed.join(', ')}`);
          }
          if (record.response.cleared_finish_gate === true) {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RECORD_INVARIANT, 'record.response.cleared_finish_gate', 'record.response: interrupted trace cannot clear the finish gate');
          }
        }
      }
      if (Object.hasOwn(t, 'timestamp')) {
        checkPatternString(t.timestamp, RE_RFC3339, 'RFC 3339 timestamp', `${tp}.timestamp`, issues);
      }
    }
  }

  return makeResult(issues);
}

// ---------------------------------------------------------------------------
// 4. Adapter Capabilities & Budgets Validator (schema/adapter-capabilities.schema.json)
// ---------------------------------------------------------------------------

const ADAPTER_REQUIRED = [
  'schema_version', 'adapter_id', 'adapter_version', 'capabilities', 'budgets', 'conflict_resolution',
];
const ADAPTER_ALLOWED = new Set([...ADAPTER_REQUIRED, 'display_name', 'storage']);
const CAP_SET = new Set(CAPABILITY_FLAGS);
const STORAGE_ALLOWED = new Set(['artifact_dir_outside_checkout', 'local_records_default']);
const BUDGETS_ALLOWED = new Set(['start', 'mid_session', 'retries', 'parent_task_limits']);
const START_BUDGET_ALLOWED = new Set(['max_bytes', 'max_tokens', 'max_messages', 'stable_prefix']);
const MID_BUDGET_ALLOWED = new Set([
  'max_messages_per_turn', 'max_bytes_per_turn', 'default_cooldown_turns', 'append_at_turn_tail',
]);
const RETRIES_ALLOWED = new Set([
  'max_tool_refusals_per_session', 'max_finish_refusals_per_session',
  'max_refusals_per_unresolved_state', 'max_review_passes_per_session', 'max_review_depth',
]);
const PARENT_LIMITS_ALLOWED = new Set(['max_elapsed_ms', 'max_spend_usd', 'charge_reviews_and_retries']);
const CONFLICT_ALLOWED = new Set([
  'action_precedence', 'combine_finish_refusals', 'finish_refusals_before_review',
  'max_changes_per_target', 'pack_precedence', 'tie_breaker',
  'message_cap_exempts_refusal', 'message_cap_exempts_obligation_arming',
  'fail_closed_on_missing_capability',
]);

export function validateAdapterCapabilities(obj) {
  const issues = [];
  if (!isPlainObject(obj)) {
    addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, 'adapter', 'adapter: expected plain JSON object');
    return makeResult(issues);
  }

  checkRequiredKeys(obj, ADAPTER_REQUIRED, 'adapter', issues);
  checkUnknownKeys(obj, ADAPTER_ALLOWED, 'adapter', issues);

  if (obj.schema_version !== SCHEMA_VERSIONS.ADAPTER_CAPABILITIES) {
    addIssue(
      issues,
      CONTRACT_ERROR_CODES.INVALID_ENUM,
      'adapter.schema_version',
      `adapter.schema_version: expected "${SCHEMA_VERSIONS.ADAPTER_CAPABILITIES}"`,
    );
  }
  if (Object.hasOwn(obj, 'adapter_id')) checkPatternString(obj.adapter_id, RE_SLUG, 'adapter slug', 'adapter.adapter_id', issues);
  if (Object.hasOwn(obj, 'adapter_version')) checkPatternString(obj.adapter_version, RE_SEMVER, 'semver', 'adapter.adapter_version', issues);
  if (Object.hasOwn(obj, 'display_name')) checkNonEmptyString(obj.display_name, 120, 'adapter.display_name', issues);

  // capabilities
  if (Object.hasOwn(obj, 'capabilities')) {
    const c = obj.capabilities;
    const cp = 'adapter.capabilities';
    if (!isPlainObject(c)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, cp, `${cp}: expected plain object`);
    } else {
      checkRequiredKeys(c, CAPABILITY_FLAGS, cp, issues);
      checkUnknownKeys(c, CAP_SET, cp, issues);
      for (const flag of CAPABILITY_FLAGS) {
        if (Object.hasOwn(c, flag) && typeof c[flag] !== 'boolean') {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${cp}.${flag}`, `${cp}.${flag}: expected boolean`);
        }
      }
    }
  }

  // storage
  if (Object.hasOwn(obj, 'storage')) {
    const s = obj.storage;
    const sp = 'adapter.storage';
    if (!isPlainObject(s)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, sp, `${sp}: expected plain object`);
    } else {
      checkUnknownKeys(s, STORAGE_ALLOWED, sp, issues);
      for (const bf of ['artifact_dir_outside_checkout', 'local_records_default']) {
        if (Object.hasOwn(s, bf) && typeof s[bf] !== 'boolean') {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${sp}.${bf}`, `${sp}.${bf}: expected boolean`);
        }
      }
    }
  }

  // budgets
  if (Object.hasOwn(obj, 'budgets')) {
    const b = obj.budgets;
    const bp = 'adapter.budgets';
    if (!isPlainObject(b)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, bp, `${bp}: expected plain object`);
    } else {
      checkRequiredKeys(b, ['start', 'mid_session', 'retries'], bp, issues);
      checkUnknownKeys(b, BUDGETS_ALLOWED, bp, issues);

      if (Object.hasOwn(b, 'start')) {
        const st = b.start;
        const stp = `${bp}.start`;
        if (!isPlainObject(st)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, stp, `${stp}: expected object`);
        } else {
          checkRequiredKeys(st, ['max_bytes', 'stable_prefix'], stp, issues);
          checkUnknownKeys(st, START_BUDGET_ALLOWED, stp, issues);
          if (Object.hasOwn(st, 'max_bytes')) checkIntRange(st.max_bytes, 0, 262144, `${stp}.max_bytes`, issues);
          if (Object.hasOwn(st, 'max_tokens')) checkIntRange(st.max_tokens, 0, 65536, `${stp}.max_tokens`, issues);
          if (Object.hasOwn(st, 'max_messages')) checkIntRange(st.max_messages, 0, 64, `${stp}.max_messages`, issues);
          if (Object.hasOwn(st, 'stable_prefix') && typeof st.stable_prefix !== 'boolean') {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${stp}.stable_prefix`, `${stp}.stable_prefix: expected boolean`);
          }
        }
      }

      if (Object.hasOwn(b, 'mid_session')) {
        const ms = b.mid_session;
        const msp = `${bp}.mid_session`;
        if (!isPlainObject(ms)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, msp, `${msp}: expected object`);
        } else {
          checkRequiredKeys(ms, ['max_messages_per_turn', 'max_bytes_per_turn', 'default_cooldown_turns', 'append_at_turn_tail'], msp, issues);
          checkUnknownKeys(ms, MID_BUDGET_ALLOWED, msp, issues);
          if (Object.hasOwn(ms, 'max_messages_per_turn')) checkIntRange(ms.max_messages_per_turn, 0, 32, `${msp}.max_messages_per_turn`, issues);
          if (Object.hasOwn(ms, 'max_bytes_per_turn')) checkIntRange(ms.max_bytes_per_turn, 0, 131072, `${msp}.max_bytes_per_turn`, issues);
          if (Object.hasOwn(ms, 'default_cooldown_turns')) checkIntRange(ms.default_cooldown_turns, 0, 500, `${msp}.default_cooldown_turns`, issues);
          if (Object.hasOwn(ms, 'append_at_turn_tail') && typeof ms.append_at_turn_tail !== 'boolean') {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${msp}.append_at_turn_tail`, `${msp}.append_at_turn_tail: expected boolean`);
          }
        }
      }

      if (Object.hasOwn(b, 'retries')) {
        const rt = b.retries;
        const rtp = `${bp}.retries`;
        if (!isPlainObject(rt)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, rtp, `${rtp}: expected object`);
        } else {
          checkRequiredKeys(rt, [...RETRIES_ALLOWED], rtp, issues);
          checkUnknownKeys(rt, RETRIES_ALLOWED, rtp, issues);
          if (Object.hasOwn(rt, 'max_tool_refusals_per_session')) checkIntRange(rt.max_tool_refusals_per_session, 0, 50, `${rtp}.max_tool_refusals_per_session`, issues);
          if (Object.hasOwn(rt, 'max_finish_refusals_per_session')) checkIntRange(rt.max_finish_refusals_per_session, 0, 20, `${rtp}.max_finish_refusals_per_session`, issues);
          if (Object.hasOwn(rt, 'max_refusals_per_unresolved_state')) checkIntRange(rt.max_refusals_per_unresolved_state, 1, 10, `${rtp}.max_refusals_per_unresolved_state`, issues);
          if (Object.hasOwn(rt, 'max_review_passes_per_session')) checkIntRange(rt.max_review_passes_per_session, 0, 10, `${rtp}.max_review_passes_per_session`, issues);
          if (Object.hasOwn(rt, 'max_review_depth')) checkIntRange(rt.max_review_depth, 0, 5, `${rtp}.max_review_depth`, issues);
        }
      }

      if (Object.hasOwn(b, 'parent_task_limits')) {
        const pl = b.parent_task_limits;
        const plp = `${bp}.parent_task_limits`;
        if (!isPlainObject(pl)) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, plp, `${plp}: expected object`);
        } else {
          checkRequiredKeys(pl, ['charge_reviews_and_retries'], plp, issues);
          checkUnknownKeys(pl, PARENT_LIMITS_ALLOWED, plp, issues);
          if (Object.hasOwn(pl, 'max_elapsed_ms')) checkNullableNumber(pl.max_elapsed_ms, 0, Number.MAX_SAFE_INTEGER, true, `${plp}.max_elapsed_ms`, issues);
          if (Object.hasOwn(pl, 'max_spend_usd')) checkNullableNumber(pl.max_spend_usd, 0, Number.MAX_VALUE, false, `${plp}.max_spend_usd`, issues);
          if (Object.hasOwn(pl, 'charge_reviews_and_retries') && typeof pl.charge_reviews_and_retries !== 'boolean') {
            addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${plp}.charge_reviews_and_retries`, `${plp}.charge_reviews_and_retries: expected boolean`);
          }
        }
      }
    }
  }

  // conflict_resolution
  if (Object.hasOwn(obj, 'conflict_resolution')) {
    const cr = obj.conflict_resolution;
    const crp = 'adapter.conflict_resolution';
    if (!isPlainObject(cr)) {
      addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, crp, `${crp}: expected plain object`);
    } else {
      checkRequiredKeys(cr, [...CONFLICT_ALLOWED], crp, issues);
      checkUnknownKeys(cr, CONFLICT_ALLOWED, crp, issues);

      if (Object.hasOwn(cr, 'action_precedence')) {
        if (
          !Array.isArray(cr.action_precedence) ||
          cr.action_precedence.length !== 4 ||
          new Set(cr.action_precedence).size !== 4 ||
          !cr.action_precedence.every((a) => ACTION_TYPE_SET.has(a))
        ) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${crp}.action_precedence`, `${crp}.action_precedence: expected permutation of [refuse, change, review, tell]`);
        }
      }
      if (Object.hasOwn(cr, 'pack_precedence')) {
        if (
          !Array.isArray(cr.pack_precedence) ||
          cr.pack_precedence.length !== 3 ||
          new Set(cr.pack_precedence).size !== 3 ||
          !cr.pack_precedence.every((p) => PACK_LAYER_SET.has(p))
        ) {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${crp}.pack_precedence`, `${crp}.pack_precedence: expected permutation of [team, stack, universal]`);
        }
      }
      if (Object.hasOwn(cr, 'max_changes_per_target') && cr.max_changes_per_target !== 1) {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_RANGE, `${crp}.max_changes_per_target`, `${crp}.max_changes_per_target: must be 1 (at most one change per target)`);
      }
      if (Object.hasOwn(cr, 'tie_breaker') && cr.tie_breaker !== 'stable_rule_id') {
        addIssue(issues, CONTRACT_ERROR_CODES.INVALID_ENUM, `${crp}.tie_breaker`, `${crp}.tie_breaker: expected "stable_rule_id"`);
      }
      for (const bf of [
        'combine_finish_refusals',
        'finish_refusals_before_review',
        'message_cap_exempts_refusal',
        'message_cap_exempts_obligation_arming',
        'fail_closed_on_missing_capability',
      ]) {
        if (Object.hasOwn(cr, bf) && typeof cr[bf] !== 'boolean') {
          addIssue(issues, CONTRACT_ERROR_CODES.INVALID_TYPE, `${crp}.${bf}`, `${crp}.${bf}: expected boolean`);
        }
      }
    }
  }

  return makeResult(issues);
}
