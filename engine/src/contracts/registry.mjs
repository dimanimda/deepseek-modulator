// Trusted detector, transformation, and fact registry for Pi Modulator v2.
// Packs contain declarative data only; all executable detectors and transforms live here.

import {
  CONTRACT_ERROR_CODES,
  EVENT_TYPE_SET,
  TRANSFORM_TARGET_SET,
} from './constants.mjs';

const RE_IDENT = /^[a-z][a-z0-9_]{0,63}$/;
const PARAM_SPEC_TYPES = new Set(['integer', 'number', 'boolean', 'string', 'enum', 'string_array']);

function isPlainObject(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function validateParamSpecMap(params, ownerLabel) {
  if (params === undefined) return {};
  if (!isPlainObject(params)) {
    throw new TypeError(`${ownerLabel}.params must be a plain object`);
  }
  const normalized = {};
  for (const [key, spec] of Object.entries(params)) {
    if (!RE_IDENT.test(key)) {
      throw new Error(`${ownerLabel}.params: invalid parameter name ${JSON.stringify(key)}`);
    }
    if (!isPlainObject(spec) || !PARAM_SPEC_TYPES.has(spec.type)) {
      throw new Error(`${ownerLabel}.params.${key}: invalid param spec`);
    }
    if (spec.type === 'enum') {
      if (!Array.isArray(spec.values) || spec.values.length === 0 || !spec.values.every((v) => typeof v === 'string')) {
        throw new Error(`${ownerLabel}.params.${key}: enum param spec requires non-empty string values`);
      }
    }
    normalized[key] = Object.freeze({
      ...spec,
      values: spec.values ? Object.freeze([...spec.values]) : undefined,
    });
  }
  return Object.freeze(normalized);
}

function checkParamsAgainstSpec(params, specMap, errorCode, pathPrefix, ruleId) {
  const issues = [];
  const provided = params === undefined ? {} : params;

  if (!isPlainObject(provided)) {
    issues.push({
      code: errorCode,
      path: pathPrefix,
      message: `${pathPrefix}: expected plain object of parameters`,
      ...(ruleId ? { rule_id: ruleId } : {}),
    });
    return issues;
  }

  for (const [key, val] of Object.entries(provided)) {
    if (!Object.hasOwn(specMap, key)) {
      issues.push({
        code: errorCode,
        path: `${pathPrefix}.${key}`,
        message: `${pathPrefix}.${key}: unknown parameter "${key}"`,
        ...(ruleId ? { rule_id: ruleId } : {}),
      });
      continue;
    }
    const spec = specMap[key];
    const p = `${pathPrefix}.${key}`;
    switch (spec.type) {
      case 'integer': {
        const min = spec.min ?? Number.MIN_SAFE_INTEGER;
        const max = spec.max ?? Number.MAX_SAFE_INTEGER;
        if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < min || val > max) {
          issues.push({
            code: errorCode,
            path: p,
            message: `${p}: expected integer in [${min}, ${max}]`,
            ...(ruleId ? { rule_id: ruleId } : {}),
          });
        }
        break;
      }
      case 'number': {
        const min = spec.min ?? -Infinity;
        const max = spec.max ?? Infinity;
        if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) {
          issues.push({
            code: errorCode,
            path: p,
            message: `${p}: expected finite number in [${min}, ${max}]`,
            ...(ruleId ? { rule_id: ruleId } : {}),
          });
        }
        break;
      }
      case 'boolean':
        if (typeof val !== 'boolean') {
          issues.push({
            code: errorCode,
            path: p,
            message: `${p}: expected boolean`,
            ...(ruleId ? { rule_id: ruleId } : {}),
          });
        }
        break;
      case 'string': {
        const maxLen = spec.maxLength ?? 1000;
        if (typeof val !== 'string' || val.trim().length === 0 || val.length > maxLen) {
          issues.push({
            code: errorCode,
            path: p,
            message: `${p}: expected non-empty string (<= ${maxLen} chars)`,
            ...(ruleId ? { rule_id: ruleId } : {}),
          });
        }
        break;
      }
      case 'enum':
        if (typeof val !== 'string' || !spec.values.includes(val)) {
          issues.push({
            code: errorCode,
            path: p,
            message: `${p}: expected one of ${spec.values.join(', ')}`,
            ...(ruleId ? { rule_id: ruleId } : {}),
          });
        }
        break;
      case 'string_array': {
        const maxItems = spec.maxItems ?? 64;
        if (
          !Array.isArray(val) ||
          val.length === 0 ||
          val.length > maxItems ||
          !val.every((item) => typeof item === 'string' && item.trim().length > 0)
        ) {
          issues.push({
            code: errorCode,
            path: p,
            message: `${p}: expected non-empty array of strings (<= ${maxItems} items)`,
            ...(ruleId ? { rule_id: ruleId } : {}),
          });
        }
        break;
      }
    }
  }

  for (const [key, spec] of Object.entries(specMap)) {
    if (spec.required && !Object.hasOwn(provided, key)) {
      issues.push({
        code: errorCode,
        path: `${pathPrefix}.${key}`,
        message: `${pathPrefix}.${key}: missing required parameter "${key}"`,
        ...(ruleId ? { rule_id: ruleId } : {}),
      });
    }
  }

  return issues;
}

/**
 * Create a trusted detector, transform, and fact registry.
 * @param {{ detectors?: import('./types.mjs').DetectorDefinition[], transforms?: import('./types.mjs').TransformDefinition[], facts?: string[] }} [initial]
 * @returns {import('./types.mjs').RegistryInterface}
 */
export function createRegistry(initial = {}) {
  const detectors = new Map();
  const transforms = new Map();
  const facts = new Map();

  function registerFact(name, meta = {}) {
    if (typeof name !== 'string' || !RE_IDENT.test(name)) {
      throw new Error(`Invalid fact name: ${JSON.stringify(name)}`);
    }
    facts.set(name, Object.freeze({ name, ...(isPlainObject(meta) ? meta : {}) }));
  }

  function registerDetector(def) {
    if (!isPlainObject(def)) {
      throw new TypeError('Detector definition must be a plain object');
    }
    if (typeof def.name !== 'string' || !RE_IDENT.test(def.name)) {
      throw new Error(`Invalid detector name: ${JSON.stringify(def.name)}`);
    }
    if (detectors.has(def.name)) {
      throw new Error(`Duplicate detector registration: "${def.name}"`);
    }
    if (def.events !== undefined) {
      if (!Array.isArray(def.events) || def.events.length === 0 || !def.events.every((e) => EVENT_TYPE_SET.has(e))) {
        throw new Error(`Detector "${def.name}" has invalid events list`);
      }
    }
    if (def.run !== undefined && def.run !== null && typeof def.run !== 'function') {
      throw new TypeError(`Detector "${def.name}".run must be a function or null`);
    }
    if (def.providesFacts !== undefined) {
      if (!Array.isArray(def.providesFacts) || !def.providesFacts.every((f) => typeof f === 'string' && RE_IDENT.test(f))) {
        throw new Error(`Detector "${def.name}" has invalid providesFacts list`);
      }
      for (const f of def.providesFacts) {
        if (!facts.has(f)) registerFact(f, { source: `detector:${def.name}` });
      }
    }

    const params = validateParamSpecMap(def.params, `detector "${def.name}"`);
    const frozen = Object.freeze({
      name: def.name,
      description: typeof def.description === 'string' ? def.description : '',
      events: def.events ? Object.freeze([...def.events]) : null,
      supportsExpect: def.supportsExpect !== false,
      params,
      providesFacts: def.providesFacts ? Object.freeze([...def.providesFacts]) : Object.freeze([]),
      run: def.run ?? null,
    });
    detectors.set(def.name, frozen);
  }

  function registerTransform(def) {
    if (!isPlainObject(def)) {
      throw new TypeError('Transform definition must be a plain object');
    }
    if (typeof def.name !== 'string' || !RE_IDENT.test(def.name)) {
      throw new Error(`Invalid transform name: ${JSON.stringify(def.name)}`);
    }
    if (transforms.has(def.name)) {
      throw new Error(`Duplicate transform registration: "${def.name}"`);
    }
    if (
      !Array.isArray(def.targets) ||
      def.targets.length === 0 ||
      !def.targets.every((t) => TRANSFORM_TARGET_SET.has(t))
    ) {
      throw new Error(`Transform "${def.name}" requires non-empty targets subset of ["input", "output"]`);
    }
    if (def.apply !== undefined && def.apply !== null && typeof def.apply !== 'function') {
      throw new TypeError(`Transform "${def.name}".apply must be a function or null`);
    }

    const params = validateParamSpecMap(def.params, `transform "${def.name}"`);
    const frozen = Object.freeze({
      name: def.name,
      description: typeof def.description === 'string' ? def.description : '',
      targets: Object.freeze([...new Set(def.targets)]),
      params,
      apply: def.apply ?? null,
    });
    transforms.set(def.name, frozen);
  }

  if (Array.isArray(initial.facts)) {
    for (const f of initial.facts) registerFact(f);
  }
  if (Array.isArray(initial.detectors)) {
    for (const d of initial.detectors) registerDetector(d);
  }
  if (Array.isArray(initial.transforms)) {
    for (const t of initial.transforms) registerTransform(t);
  }

  return {
    registerDetector,
    getDetector(name) {
      return detectors.get(name);
    },
    hasDetector(name) {
      return detectors.has(name);
    },
    listDetectors() {
      return [...detectors.keys()].sort();
    },

    registerTransform,
    getTransform(name) {
      return transforms.get(name);
    },
    hasTransform(name) {
      return transforms.has(name);
    },
    listTransforms() {
      return [...transforms.keys()].sort();
    },

    registerFact,
    hasFact(name) {
      return facts.has(name);
    },
    listFacts() {
      return [...facts.keys()].sort();
    },

    validateDetectorParams(name, params, pathPrefix = 'params', ruleId = undefined) {
      const det = detectors.get(name);
      if (!det) {
        return [
          {
            code: CONTRACT_ERROR_CODES.UNKNOWN_DETECTOR,
            path: pathPrefix,
            message: `${pathPrefix}: unknown detector "${name}"`,
            ...(ruleId ? { rule_id: ruleId } : {}),
          },
        ];
      }
      return checkParamsAgainstSpec(
        params,
        det.params,
        CONTRACT_ERROR_CODES.INVALID_DETECTOR_PARAM,
        pathPrefix,
        ruleId,
      );
    },

    validateTransformParams(name, params, pathPrefix = 'params', ruleId = undefined) {
      const tr = transforms.get(name);
      if (!tr) {
        return [
          {
            code: CONTRACT_ERROR_CODES.UNKNOWN_TRANSFORM,
            path: pathPrefix,
            message: `${pathPrefix}: unknown transform "${name}"`,
            ...(ruleId ? { rule_id: ruleId } : {}),
          },
        ];
      }
      return checkParamsAgainstSpec(
        params,
        tr.params,
        CONTRACT_ERROR_CODES.INVALID_TRANSFORM_PARAM,
        pathPrefix,
        ruleId,
      );
    },
  };
}
