// Pure zero-dependency fail-closed validator matching schema/profile.schema.json.

export const SCHEMA_VERSION = 'pathguided-modulator-profile/v1';

export const ALLOWED_PRIMITIVES = Object.freeze([
  'env_fact_sheet',
  'edit_ergonomics',
  'partial_write_recovery',
  'missing_path_inventory',
  'shell_patch_guard',
  'serial_lookup_stop',
  'parallelize_serial_tools',
  'pre_commit_hygiene',
  'green_checkpoint_guard',
  'stuck_repair_pivot',
  'runtime_plumbing',
  'turn0_rule',
  'junior_protocol_gate',
  'cold_diff_audit',
  'verification_gate',
  'review_inspection_nudges',
  'review_verdict_gates',
  'fresh_context_subsession',
]);

export const ALLOWED_PATHWAYS = Object.freeze([
  'turn0_system_rule',
  'runtime_plumbing',
  'tool_result_nudge',
  'completion_gate',
  'fresh_context_subsession',
  'native_tool_contract',
  'assistant_prefill',
]);

const PRIMITIVE_SET = new Set(ALLOWED_PRIMITIVES);
const PATHWAY_SET = new Set(ALLOWED_PATHWAYS);
const WIRE_API_SET = new Set([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
  'google-generative-ai',
  'bedrock-converse',
  'any',
]);
const THINKING_LEVEL_SET = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const ROLE_SET = new Set(['ambient', 'build', 'review', 'both']);
const MODE_SET = new Set(['ambient', 'task_contract']);
const DIFFICULTY_SET = new Set(['easy', 'medium', 'hard']);
const LANGUAGE_RUNTIME_SET = new Set(['compiled', 'interpreted']);
const SCOPE_FOOTPRINT_SET = new Set(['single_file', 'multi_file', 'cross_module']);
const TASK_KIND_SET = new Set(['feature', 'bugfix', 'refactor', 'test', 'docs_config']);
const FEATURE_SET = new Set([
  'has_worked_examples',
  'has_consumed_contracts',
  'has_production_code',
  'has_executable_code',
  'has_test_files',
  'has_spec',
]);
const STATUS_SET = new Set(['active', 'experimental', 'deprecated']);

const RE_PROFILE_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const RE_SEMVER = /^[0-9]+\.[0-9]+\.[0-9]+([+-][0-9A-Za-z.-]+)?$/;
const RE_SELECTOR = /^[a-z0-9._-]+\/[a-zA-Z0-9._:-]+$/;
const RE_PROVIDER = /^[a-z0-9._-]+$/;
const RE_MODEL_ID = /^[a-zA-Z0-9._:-]+$/;
const RE_RULE_ID = /^[a-z][a-z0-9_]{1,63}$/;
const RE_TEMPLATE_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const RE_SECTION_ID = /^[a-z][a-z0-9_-]{1,63}$/;
const RE_ISO_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const RE_TEMPLATE_PLACEHOLDER = /\{\{([^}]*)\}\}/g;
const RE_PLACEHOLDER_IDENT = /^[a-z][a-z0-9_]*$/;

const TOP_LEVEL_REQUIRED = [
  'schema_version',
  'profile_id',
  'version',
  'match',
  'compute_bounds',
  'composition',
  'rules',
  'provenance',
];
const TOP_LEVEL_ALLOWED = new Set([...TOP_LEVEL_REQUIRED, 'calibration']);

const MATCH_REQUIRED = ['selector', 'provider', 'model_id', 'wire_api', 'aliases'];
const MATCH_ALLOWED = new Set(MATCH_REQUIRED);

const COMPUTE_BOUNDS_REQUIRED = [
  'ambient_thinking',
  'build_thinking',
  'review_thinking',
  'context_ceiling_tokens',
];
const COMPUTE_BOUNDS_ALLOWED = new Set(COMPUTE_BOUNDS_REQUIRED);

const COMPOSITION_REQUIRED = [
  'max_turn0_tokens',
  'max_nudges_per_turn',
  'shared_completion_refusals',
];
const COMPOSITION_ALLOWED = new Set(COMPOSITION_REQUIRED);

const CALIBRATION_ALLOWED = new Set(['review_dev_record', 'review_tendency']);

const PROVENANCE_REQUIRED = ['display_name', 'profiled_at', 'source_commit_or_cohort'];
const PROVENANCE_ALLOWED = new Set([...PROVENANCE_REQUIRED, 'status', 'source_url', 'notes']);

const RULE_REQUIRED = [
  'id',
  'primitive',
  'role',
  'mode',
  'priority',
  'when',
  'pathway',
  'fallback_pathway',
  'max_doses',
  'cooldown_turns',
  'params',
  'templates',
];
const RULE_ALLOWED = new Set(RULE_REQUIRED);

const WHEN_ENUMS = {
  difficulties: DIFFICULTY_SET,
  language_runtimes: LANGUAGE_RUNTIME_SET,
  scope_footprints: SCOPE_FOOTPRINT_SET,
  task_kinds: TASK_KIND_SET,
  exclude_task_kinds: TASK_KIND_SET,
  requires_features: FEATURE_SET,
  requires_any_feature: FEATURE_SET,
};
const WHEN_ALLOWED = new Set(Object.keys(WHEN_ENUMS));

const PRIMITIVE_PARAM_SPECS = {
  env_fact_sheet: {
    enable_env_fact_sheet: { type: 'boolean' },
    enable_review_env_fact_sheet: { type: 'boolean' },
    max_chars: { type: 'integer', min: 64, max: 4000 },
    timeout_ms: { type: 'integer', min: 50, max: 5000 },
    include_systems_addendum: { type: 'boolean' },
    include_downstream_steps: { type: 'boolean' },
    estimated_tokens: { type: 'integer', min: 0, max: 1000 },
  },
  edit_ergonomics: {
    context_lines: { type: 'integer', min: 1, max: 100 },
    normalize_overlapping_edits: { type: 'boolean' },
    excerpt_after_consecutive_errors: { type: 'integer', min: 1, max: 10 },
    excerpt_radius_lines: { type: 'integer', min: 1, max: 100 },
  },
  partial_write_recovery: {
    two_stage_lexical_and_syntax: { type: 'boolean' },
    block_completion_on_syntax_error: { type: 'boolean' },
  },
  missing_path_inventory: {
    checkout_relative_only: { type: 'boolean' },
    max_entries: { type: 'integer', min: 1, max: 100 },
  },
  shell_patch_guard: {
    tool_mode: { type: 'enum', values: new Set(['apply_patch', 'chat_ro_rich', 'edit_write']) },
    block_heredoc_writes: { type: 'boolean' },
  },
  serial_lookup_stop: {
    min_streak: { type: 'integer', min: 2, max: 20 },
  },
  parallelize_serial_tools: {
    min_streak: { type: 'integer', min: 2, max: 20 },
    max_fires: { type: 'integer', min: 1, max: 10 },
    scope: { type: 'enum', values: new Set(['midrun', 'review', 'both']) },
  },
  pre_commit_hygiene: {
    check_syntax: { type: 'boolean' },
    check_git_diff: { type: 'boolean' },
    check_stray_artifacts: { type: 'boolean' },
    check_git_ignore: { type: 'boolean' },
    check_warning_suppressions: { type: 'boolean' },
    check_tmpdir_leaks: { type: 'boolean' },
    check_post_commit_dirty: { type: 'boolean' },
    block_completion_on_hygiene_defect: { type: 'boolean' },
    max_refusals: { type: 'integer', min: 0, max: 5 },
  },
  green_checkpoint_guard: {
    min_regressed_cycles: { type: 'integer', min: 1, max: 10 },
    brake_spin_on_green: { type: 'boolean' },
    max_unchanged_green_turns: { type: 'integer', min: 1, max: 10 },
    max_refusals: { type: 'integer', min: 0, max: 5 },
  },
  stuck_repair_pivot: {
    min_identical_cycles: { type: 'integer', min: 2, max: 10 },
    max_fires: { type: 'integer', min: 1, max: 5 },
    include_diff_contrast: { type: 'boolean' },
  },
  runtime_plumbing: {
    widen_small_reads: { type: 'boolean' },
    max_file_lines: { type: 'integer', min: 50, max: 10000 },
    narrow_limit: { type: 'integer', min: 10, max: 5000 },
    offload_oversized_handles: { type: 'boolean' },
    offload_max_bytes: { type: 'integer', min: 1024, max: 1048576 },
    offload_max_lines: { type: 'integer', min: 20, max: 10000 },
    offload_max_fires: { type: 'integer', min: 1, max: 20 },
    downshift_thinking_on_length: { type: 'boolean' },
    downshift_max_doses: { type: 'integer', min: 1, max: 5 },
    drift_threshold: { type: 'number', min: 0.1, max: 0.99 },
    enable_context_optimizer: { type: 'boolean' },
    context_ceiling_tokens: { type: 'integer', min: 4096, max: 2000000 },
  },
  turn0_rule: {
    estimated_tokens: { type: 'integer', min: 0, max: 2000 },
    section_id: { type: 'pattern', pattern: RE_SECTION_ID },
  },
  junior_protocol_gate: {
    min_spec_chars: { type: 'integer', min: 0, max: 200000 },
    min_requirements: { type: 'integer', min: 0, max: 200 },
    require_pre_edit_matrix: { type: 'boolean' },
    require_new_test_file: { type: 'boolean' },
    early_matrix_nudge_after_reads: { type: 'integer', min: 1, max: 50 },
    deadline_silence_ms: { type: 'integer', min: 0, max: 3600000 },
    max_refusals: { type: 'integer', min: 0, max: 5 },
  },
  cold_diff_audit: {
    min_changed_lines: { type: 'integer', min: 1, max: 10000 },
    max_refusals: { type: 'integer', min: 0, max: 5 },
    adversarial_checklist: { type: 'boolean' },
    same_model_only: { type: 'boolean' },
  },
  verification_gate: {
    kind: { type: 'enum', values: new Set(['blackbox_contract', 'mutant_kill', 'literal_spec_drift', 'real_producer']) },
    max_refusals: { type: 'integer', min: 0, max: 5 },
    require_external_probe: { type: 'boolean' },
    cleanup_temp_probes: { type: 'boolean' },
    min_mutants: { type: 'integer', min: 1, max: 20 },
    max_mutants: { type: 'integer', min: 1, max: 20 },
    disposable_tmpdir_only: { type: 'boolean' },
    parse_consumed_contracts_only: { type: 'boolean' },
    flake_stress_iterations: { type: 'integer', min: 1, max: 50 },
  },
  review_inspection_nudges: {
    kind: { type: 'enum', values: new Set(['seam_audit', 'live_probe']) },
    min_tool_calls: { type: 'integer', min: 1, max: 50 },
    max_fires: { type: 'integer', min: 1, max: 5 },
    require_zero_exec_commands: { type: 'boolean' },
  },
  review_verdict_gates: {
    kind: {
      type: 'enum',
      values: new Set([
        'escalate_demoted_finding',
        'triage_blocking_findings',
        'trace_prod_from_test_flaw',
        'calibration_over_pass_or_reject',
        'verify_runtime_claim',
        'require_reachable_witness',
      ]),
    },
    max_blocking: { type: 'integer', min: 1, max: 20 },
    max_refusals: { type: 'integer', min: 0, max: 5 },
    evidence_only_mode: { type: 'enum', values: new Set(['trace-production', 'strict']) },
    direction: { type: 'enum', values: new Set(['over-pass', 'over-reject']) },
    require_exec_command: { type: 'boolean' },
  },
  fresh_context_subsession: {
    same_model_only: { type: 'boolean' },
    max_repair_passes: { type: 'integer', min: 1, max: 5 },
    cleanup_temp_tests: { type: 'boolean' },
    standard_prompt_paired_review: { type: 'boolean' },
    adopt_on_needs_fix: { type: 'boolean' },
  },
};

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function checkUnknownKeys(obj, allowedSet, pathPrefix, errors) {
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      errors.push(`${pathPrefix}: unknown property "${key}"`);
    }
  }
}

function checkRequiredKeys(obj, requiredList, pathPrefix, errors) {
  for (const key of requiredList) {
    if (!Object.hasOwn(obj, key)) {
      errors.push(`${pathPrefix}: missing required property "${key}"`);
    }
  }
}

function checkIntRange(val, min, max, path, errors) {
  if (typeof val !== 'number' || !Number.isInteger(val) || val < min || val > max) {
    errors.push(`${path}: expected integer in [${min}, ${max}]`);
  }
}

function checkThinkingLevel(val, path, errors) {
  if (val === null) return;
  if (typeof val !== 'string' || !THINKING_LEVEL_SET.has(val)) {
    errors.push(`${path}: invalid thinking level ${JSON.stringify(val)}`);
  }
}

function checkValidDate(val, path, errors) {
  if (typeof val !== 'string' || !RE_ISO_DATE.test(val)) {
    errors.push(`${path}: expected YYYY-MM-DD date string`);
    return;
  }
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    errors.push(`${path}: invalid calendar date "${val}"`);
  }
}

function checkHttpsUrl(val, path, errors) {
  if (typeof val !== 'string' || val.length === 0 || val.length > 512 || /\s/.test(val)) {
    errors.push(`${path}: expected valid https:// URL`);
    return;
  }
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      errors.push(`${path}: URL must use https:// protocol`);
    }
  } catch {
    errors.push(`${path}: invalid URL "${val}"`);
  }
}

function validateParamValue(spec, val, path, errors) {
  switch (spec.type) {
    case 'boolean':
      if (typeof val !== 'boolean') errors.push(`${path}: expected boolean`);
      break;
    case 'integer':
      checkIntRange(val, spec.min, spec.max, path, errors);
      break;
    case 'number':
      if (typeof val !== 'number' || !Number.isFinite(val) || val < spec.min || val > spec.max) {
        errors.push(`${path}: expected finite number in [${spec.min}, ${spec.max}]`);
      }
      break;
    case 'enum':
      if (typeof val !== 'string' || !spec.values.has(val)) {
        errors.push(`${path}: expected one of ${[...spec.values].join(', ')}`);
      }
      break;
    case 'pattern':
      if (typeof val !== 'string' || !spec.pattern.test(val)) {
        errors.push(`${path}: string does not match required pattern`);
      }
      break;
    default:
      errors.push(`${path}: unsupported param schema`);
  }
}

function validateWhen(when, path, errors) {
  if (!isPlainObject(when)) {
    errors.push(`${path}: expected object`);
    return;
  }
  checkUnknownKeys(when, WHEN_ALLOWED, path, errors);
  for (const [key, allowedEnum] of Object.entries(WHEN_ENUMS)) {
    if (!Object.hasOwn(when, key)) continue;
    const arr = when[key];
    if (!Array.isArray(arr)) {
      errors.push(`${path}.${key}: expected array`);
      continue;
    }
    arr.forEach((item, idx) => {
      if (typeof item !== 'string' || !allowedEnum.has(item)) {
        errors.push(`${path}.${key}[${idx}]: invalid value ${JSON.stringify(item)}`);
      }
    });
  }
}

function validateTemplates(templates, path, errors) {
  if (!isPlainObject(templates)) {
    errors.push(`${path}: expected object`);
    return;
  }
  for (const [key, val] of Object.entries(templates)) {
    if (!RE_TEMPLATE_KEY.test(key)) {
      errors.push(`${path}.${key}: invalid template key`);
    }
    if (typeof val !== 'string' || val.length === 0 || val.length > 12000) {
      errors.push(`${path}.${key}: expected non-empty string (<= 12000 chars)`);
      continue;
    }
    RE_TEMPLATE_PLACEHOLDER.lastIndex = 0;
    let m;
    while ((m = RE_TEMPLATE_PLACEHOLDER.exec(val)) !== null) {
      if (!RE_PLACEHOLDER_IDENT.test(m[1])) {
        errors.push(`${path}.${key}: invalid template placeholder {{${m[1]}}}`);
      }
    }
  }
}

function validateRule(rule, index, seenIds, errors) {
  const path = `rules[${index}]`;
  if (!isPlainObject(rule)) {
    errors.push(`${path}: expected object`);
    return;
  }
  checkRequiredKeys(rule, RULE_REQUIRED, path, errors);
  checkUnknownKeys(rule, RULE_ALLOWED, path, errors);

  if (typeof rule.id !== 'string' || !RE_RULE_ID.test(rule.id)) {
    errors.push(`${path}.id: expected identifier matching ${RE_RULE_ID}`);
  } else if (seenIds.has(rule.id)) {
    errors.push(`${path}.id: duplicate rule id "${rule.id}"`);
  } else {
    seenIds.add(rule.id);
  }

  const validPrimitive = typeof rule.primitive === 'string' && PRIMITIVE_SET.has(rule.primitive);
  if (!validPrimitive) {
    errors.push(`${path}.primitive: unknown primitive ${JSON.stringify(rule.primitive)}`);
  }

  if (typeof rule.role !== 'string' || !ROLE_SET.has(rule.role)) {
    errors.push(`${path}.role: expected one of ambient, build, review, both`);
  }

  if (typeof rule.mode !== 'string' || !MODE_SET.has(rule.mode)) {
    errors.push(`${path}.mode: expected ambient or task_contract`);
  }

  checkIntRange(rule.priority, 0, 1000, `${path}.priority`, errors);

  if (Object.hasOwn(rule, 'when')) {
    validateWhen(rule.when, `${path}.when`, errors);
  }

  if (typeof rule.pathway !== 'string' || !PATHWAY_SET.has(rule.pathway)) {
    errors.push(`${path}.pathway: invalid pathway ${JSON.stringify(rule.pathway)}`);
  }

  if (rule.fallback_pathway !== null && (typeof rule.fallback_pathway !== 'string' || !PATHWAY_SET.has(rule.fallback_pathway))) {
    errors.push(`${path}.fallback_pathway: expected valid pathway or null`);
  }

  checkIntRange(rule.max_doses, 0, 20, `${path}.max_doses`, errors);
  checkIntRange(rule.cooldown_turns, 0, 50, `${path}.cooldown_turns`, errors);

  if (!isPlainObject(rule.params)) {
    errors.push(`${path}.params: expected object`);
  } else if (validPrimitive) {
    const paramSpec = PRIMITIVE_PARAM_SPECS[rule.primitive] ?? {};
    for (const [k, v] of Object.entries(rule.params)) {
      if (!Object.hasOwn(paramSpec, k)) {
        errors.push(`${path}.params: unknown parameter "${k}" for primitive "${rule.primitive}"`);
      } else {
        validateParamValue(paramSpec[k], v, `${path}.params.${k}`, errors);
      }
    }
  }

  if (Object.hasOwn(rule, 'templates')) {
    validateTemplates(rule.templates, `${path}.templates`, errors);
  }
}

export function validateProfile(obj) {
  const errors = [];

  if (!isPlainObject(obj)) {
    return { ok: false, errors: ['root: expected plain JSON object'] };
  }

  checkRequiredKeys(obj, TOP_LEVEL_REQUIRED, 'root', errors);
  checkUnknownKeys(obj, TOP_LEVEL_ALLOWED, 'root', errors);

  if (obj.schema_version !== SCHEMA_VERSION) {
    errors.push(`schema_version: expected "${SCHEMA_VERSION}"`);
  }

  if (typeof obj.profile_id !== 'string' || !RE_PROFILE_ID.test(obj.profile_id)) {
    errors.push(`profile_id: expected slug matching ${RE_PROFILE_ID}`);
  }

  if (typeof obj.version !== 'string' || !RE_SEMVER.test(obj.version)) {
    errors.push('version: expected semver string (e.g. "2.0.0")');
  }

  // match
  if (Object.hasOwn(obj, 'match')) {
    if (!isPlainObject(obj.match)) {
      errors.push('match: expected object');
    } else {
      checkRequiredKeys(obj.match, MATCH_REQUIRED, 'match', errors);
      checkUnknownKeys(obj.match, MATCH_ALLOWED, 'match', errors);

      if (typeof obj.match.selector !== 'string' || !RE_SELECTOR.test(obj.match.selector)) {
        errors.push('match.selector: expected "provider/model_id"');
      }
      if (typeof obj.match.provider !== 'string' || !RE_PROVIDER.test(obj.match.provider)) {
        errors.push('match.provider: invalid provider identifier');
      }
      if (typeof obj.match.model_id !== 'string' || !RE_MODEL_ID.test(obj.match.model_id)) {
        errors.push('match.model_id: invalid model identifier');
      }
      if (
        typeof obj.match.selector === 'string' &&
        typeof obj.match.provider === 'string' &&
        !obj.match.selector.startsWith(`${obj.match.provider}/`)
      ) {
        errors.push('match.selector: must begin with match.provider + "/"');
      }
      if (typeof obj.match.wire_api !== 'string' || !WIRE_API_SET.has(obj.match.wire_api)) {
        errors.push(`match.wire_api: unsupported wire_api ${JSON.stringify(obj.match.wire_api)}`);
      }
      if (!Array.isArray(obj.match.aliases)) {
        errors.push('match.aliases: expected array');
      } else {
        if (obj.match.aliases.length > 32) {
          errors.push('match.aliases: exceeds maximum of 32 aliases');
        }
        obj.match.aliases.forEach((alias, idx) => {
          if (typeof alias !== 'string' || !RE_SELECTOR.test(alias)) {
            errors.push(`match.aliases[${idx}]: expected "provider/model_id"`);
          }
        });
      }
    }
  }

  // compute_bounds
  if (Object.hasOwn(obj, 'compute_bounds')) {
    if (!isPlainObject(obj.compute_bounds)) {
      errors.push('compute_bounds: expected object');
    } else {
      checkRequiredKeys(obj.compute_bounds, COMPUTE_BOUNDS_REQUIRED, 'compute_bounds', errors);
      checkUnknownKeys(obj.compute_bounds, COMPUTE_BOUNDS_ALLOWED, 'compute_bounds', errors);
      checkThinkingLevel(obj.compute_bounds.ambient_thinking, 'compute_bounds.ambient_thinking', errors);
      checkThinkingLevel(obj.compute_bounds.build_thinking, 'compute_bounds.build_thinking', errors);
      checkThinkingLevel(obj.compute_bounds.review_thinking, 'compute_bounds.review_thinking', errors);
      const ceil = obj.compute_bounds.context_ceiling_tokens;
      if (ceil !== null) {
        checkIntRange(ceil, 4096, 2000000, 'compute_bounds.context_ceiling_tokens', errors);
      }
    }
  }

  // composition
  if (Object.hasOwn(obj, 'composition')) {
    if (!isPlainObject(obj.composition)) {
      errors.push('composition: expected object');
    } else {
      checkRequiredKeys(obj.composition, COMPOSITION_REQUIRED, 'composition', errors);
      checkUnknownKeys(obj.composition, COMPOSITION_ALLOWED, 'composition', errors);
      checkIntRange(obj.composition.max_turn0_tokens, 0, 4000, 'composition.max_turn0_tokens', errors);
      checkIntRange(obj.composition.max_nudges_per_turn, 0, 10, 'composition.max_nudges_per_turn', errors);
      checkIntRange(obj.composition.shared_completion_refusals, 0, 5, 'composition.shared_completion_refusals', errors);
    }
  }

  // calibration (optional)
  if (Object.hasOwn(obj, 'calibration')) {
    if (!isPlainObject(obj.calibration)) {
      errors.push('calibration: expected object');
    } else {
      checkUnknownKeys(obj.calibration, CALIBRATION_ALLOWED, 'calibration', errors);
      for (const field of ['review_dev_record', 'review_tendency']) {
        if (Object.hasOwn(obj.calibration, field)) {
          const v = obj.calibration[field];
          if (typeof v !== 'string' || v.length > 2000) {
            errors.push(`calibration.${field}: expected string (<= 2000 chars)`);
          }
        }
      }
    }
  }

  // rules
  if (Object.hasOwn(obj, 'rules')) {
    if (!Array.isArray(obj.rules)) {
      errors.push('rules: expected array');
    } else {
      if (obj.rules.length > 100) {
        errors.push('rules: exceeds maximum of 100 rules');
      }
      const seenIds = new Set();
      obj.rules.forEach((rule, idx) => validateRule(rule, idx, seenIds, errors));
    }
  }

  // provenance
  if (Object.hasOwn(obj, 'provenance')) {
    if (!isPlainObject(obj.provenance)) {
      errors.push('provenance: expected object');
    } else {
      checkRequiredKeys(obj.provenance, PROVENANCE_REQUIRED, 'provenance', errors);
      checkUnknownKeys(obj.provenance, PROVENANCE_ALLOWED, 'provenance', errors);
      if (typeof obj.provenance.display_name !== 'string' || obj.provenance.display_name.trim().length === 0 || obj.provenance.display_name.length > 160) {
        errors.push('provenance.display_name: expected non-empty string (<= 160 chars)');
      }
      checkValidDate(obj.provenance.profiled_at, 'provenance.profiled_at', errors);
      if (
        typeof obj.provenance.source_commit_or_cohort !== 'string' ||
        obj.provenance.source_commit_or_cohort.trim().length === 0 ||
        obj.provenance.source_commit_or_cohort.length > 200
      ) {
        errors.push('provenance.source_commit_or_cohort: expected non-empty string (<= 200 chars)');
      }
      if (Object.hasOwn(obj.provenance, 'status')) {
        if (typeof obj.provenance.status !== 'string' || !STATUS_SET.has(obj.provenance.status)) {
          errors.push('provenance.status: expected active, experimental, or deprecated');
        }
      }
      if (Object.hasOwn(obj.provenance, 'source_url')) {
        checkHttpsUrl(obj.provenance.source_url, 'provenance.source_url', errors);
      }
      if (Object.hasOwn(obj.provenance, 'notes')) {
        if (typeof obj.provenance.notes !== 'string' || obj.provenance.notes.length > 1000) {
          errors.push('provenance.notes: expected string (<= 1000 chars)');
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}
