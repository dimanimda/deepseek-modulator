// Complexity-gated, scratchDir-isolated Junior-Coder Engineering Protocol.
// Enforces:
//   1. Pre-edit Requirements-to-Test Matrix before production code edits on complex specs
//   2. Compact Plan & Pivot notes (optional)
//   3. Done-Done Certification Gate at build completion
//
// Artifacts are stored strictly under <scratchDir>/junior-protocol/ (outside git checkout).
// Pure Node.js ESM, stdlib-only.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const JUNIOR_PROTOCOL_SCHEMA_VERSION = 'pi-modulator-junior-protocol/v1';
export const DEFAULT_MIN_SPEC_CHARS = 4000;
export const DEFAULT_MIN_REQUIREMENTS = 5;
export const DEFAULT_MIN_MATRIX_ROWS = 3;

export function resolveProtocolArtifactPaths(scratchDir) {
  const base = join(resolve(scratchDir), 'junior-protocol');
  return {
    dir: base,
    matrix: join(base, 'requirements-test-matrix.json'),
    plan: join(base, 'plan-and-pivots.json'),
    certification: join(base, 'done-certification.json'),
  };
}

export function computeMinMatrixRows(spec = null, fallback = DEFAULT_MIN_MATRIX_ROWS) {
  const chars = Number(spec?.charCount ?? 0);
  if (!Number.isFinite(chars) || chars <= 0) return fallback;
  return Math.min(8, Math.max(fallback, Math.floor(chars / 4500)));
}

function isExternalOrTraversalPath(filePath) {
  const raw = String(filePath ?? '').trim();
  if (!raw) return false;
  if (/^(?:\/|~\/|[A-Za-z]:[\\/])/.test(raw)) return true;
  return /(?:^|[\\/])\.\.(?:$|[\\/])/.test(raw);
}

/**
 * Activates only when the spec meets both `charCount >= minSpecChars` and
 * `requirementCount >= minRequirements` (unless explicitly forced or disabled).
 */
export function shouldActivateJuniorProtocol(spec = null, opts = {}) {
  if (opts.disabled === true) return false;
  if (opts.force === true) return true;
  if (!spec || typeof spec !== 'object') return false;
  const minChars = Number(opts.minSpecChars ?? DEFAULT_MIN_SPEC_CHARS);
  const minReqs = Number(opts.minRequirements ?? DEFAULT_MIN_REQUIREMENTS);
  const chars = Number(spec.charCount ?? 0);
  const reqs = Number(spec.requirementCount ?? 0);
  const sections = Number(spec.sectionCount ?? 0);
  return chars >= minChars && (reqs >= minReqs || (reqs === 0 && sections >= minReqs));
}

function parseMarkdownMatrix(text) {
  const rows = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map(c => c.trim());
    if (cells.length < 4) continue;
    if (cells.every(c => /^:?-{2,}:?$/.test(c))) continue;
    if (/^(?:id|req(?:uirement)?\s*id)$/i.test(cells[0])) continue;
    const [id, clause, edgeRaw, testRef] = cells;
    if (!id) continue;
    const edges = edgeRaw
      ? edgeRaw.split(/[;,]/).map(s => s.trim()).filter(Boolean)
      : [];
    const cleanedTest = testRef.replace(/^`|`$/g, '').trim();
    const isCommand = /\s/.test(cleanedTest);
    rows.push({
      id,
      clause,
      edge_or_fault_cases: edges,
      ...(isCommand ? { verification_command: cleanedTest } : { planned_test_file: cleanedTest }),
    });
  }
  return rows.length > 0 ? { requirements: rows } : null;
}

export function parseArtifactPayload(payload, kind = '') {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    return { ok: true, value: payload };
  }
  if (typeof payload === 'string') {
    const trimmed = payload.trim();
    if (!trimmed) return { ok: false, error: 'artifact payload is empty' };
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return { ok: true, value: parsed };
        }
        return { ok: false, error: 'artifact payload JSON must be an object' };
      } catch (err) {
        return { ok: false, error: `artifact payload is not valid JSON: ${err.message}` };
      }
    }
    if (kind === 'matrix') {
      const mdMatrix = parseMarkdownMatrix(trimmed);
      if (mdMatrix) return { ok: true, value: mdMatrix };
    }
    if (kind === 'plan') {
      return { ok: true, value: { notes: trimmed } };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, value: parsed };
      }
    } catch {
      // fall through
    }
    return { ok: false, error: 'artifact payload must be a JSON object or valid markdown matrix table' };
  }
  return { ok: false, error: 'artifact payload must be a JSON string or object' };
}

function safeReadJson(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return { _parse_error: true };
  }
}

export function validateRequirementsTestMatrix(doc, { minRows = DEFAULT_MIN_MATRIX_ROWS } = {}) {
  const issues = [];
  if (!doc || typeof doc !== 'object' || doc._parse_error) {
    return { valid: false, issues: ['requirements-test-matrix.json is missing or invalid JSON'], rowCount: 0, requirementIds: [] };
  }
  const rows = Array.isArray(doc.requirements) ? doc.requirements : [];
  if (rows.length < minRows) {
    issues.push(`matrix has ${rows.length} requirement rows (minimum ${minRows} required)`);
  }
  const ids = new Set();
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (!row || typeof row !== 'object') {
      issues.push(`row[${i}] is not an object`);
      continue;
    }
    if (typeof row.id !== 'string' || !row.id.trim()) issues.push(`row[${i}] missing string id`);
    else if (ids.has(row.id)) issues.push(`duplicate requirement id: ${row.id}`);
    else ids.add(row.id);

    if (!row.clause || typeof row.clause !== 'string' || row.clause.trim().length < 8) {
      issues.push(`row[${row.id ?? i}] missing concrete spec clause summary (8+ chars)`);
    }
    const hasEdgeCases = Array.isArray(row.edge_or_fault_cases) && row.edge_or_fault_cases.length > 0;
    if (!hasEdgeCases) {
      issues.push(`row[${row.id ?? i}] must list at least one edge/error/fault case`);
    }
    const plannedFile = typeof row.planned_test_file === 'string' ? row.planned_test_file.trim() : '';
    const verifyCmd = typeof row.verification_command === 'string' ? row.verification_command.trim() : '';
    if (!plannedFile && !verifyCmd) {
      issues.push(`row[${row.id ?? i}] missing planned_test_file or verification_command`);
    } else if (plannedFile && isExternalOrTraversalPath(plannedFile)) {
      issues.push(`row[${row.id ?? i}] planned_test_file (${plannedFile}) must be checkout-relative`);
    }
  }
  return { valid: issues.length === 0, issues, rowCount: rows.length, requirementIds: [...ids] };
}

export function validateDoneCertification(doc, matrixValidation) {
  const issues = [];
  if (!doc || typeof doc !== 'object' || doc._parse_error) {
    return { valid: false, issues: ['done-certification.json is missing or invalid JSON'] };
  }
  if (matrixValidation?.valid === false) {
    issues.push('certification requires a valid requirements-test matrix');
  }
  const entries = Array.isArray(doc.verified_requirements) ? doc.verified_requirements : [];
  const byId = new Map();
  for (const e of entries) {
    if (e?.req_id) {
      if (byId.has(e.req_id)) issues.push(`duplicate certification: ${e.req_id}`);
      byId.set(e.req_id, e);
    }
  }
  for (const reqId of matrixValidation?.requirementIds ?? []) {
    const entry = byId.get(reqId);
    if (!entry) {
      issues.push(`requirement ${reqId} from matrix is missing in done-certification.json`);
      continue;
    }
    if (entry.status !== 'verified' || entry.last_run_passed !== true) {
      issues.push(`requirement ${reqId} is not certified verified with last_run_passed=true`);
    }
    if (typeof entry.last_run_command !== 'string' || !entry.last_run_command.trim()) {
      issues.push(`requirement ${reqId} missing last_run_command proof`);
    }
  }
  const selfReview = doc.self_review ?? {};
  for (const flag of ['baseline_tests_intact', 'no_untested_clauses', 'boundary_and_fault_paths_checked']) {
    if (selfReview[flag] !== true) {
      issues.push(`self_review.${flag} must be certified true before completing`);
    }
  }
  return { valid: issues.length === 0, issues };
}

/**
 * Persists a `matrix`, `plan`, or `certification` artifact strictly under `scratchDir/junior-protocol/`.
 */
export function writeProtocolArtifact(scratchDir, kind, payload, { spec = null } = {}) {
  const paths = resolveProtocolArtifactPaths(scratchDir);
  const target = paths[kind];
  if (!target) {
    return { ok: false, path: '', summary: `Unknown artifact kind: ${kind}`, issues: [`Unknown artifact kind: ${kind}`] };
  }

  const parsed = parseArtifactPayload(payload, kind);
  if (!parsed.ok) {
    return { ok: false, path: target, summary: parsed.error, issues: [parsed.error] };
  }
  const data = parsed.value;

  let validation = { valid: true, issues: [] };
  if (kind === 'matrix') {
    validation = validateRequirementsTestMatrix(data, { minRows: computeMinMatrixRows(spec) });
  } else if (kind === 'certification') {
    const existingMatrix = safeReadJson(paths.matrix);
    const matrixCheck = validateRequirementsTestMatrix(existingMatrix, { minRows: computeMinMatrixRows(spec) });
    validation = validateDoneCertification(data, matrixCheck);
  }

  mkdirSync(paths.dir, { recursive: true });
  const enriched = {
    schema_version: JUNIOR_PROTOCOL_SCHEMA_VERSION,
    updated_at: new Date().toISOString(),
    ...data,
  };
  writeFileSync(target, `${JSON.stringify(enriched, null, 2)}\n`, 'utf8');

  if (!validation.valid) {
    return {
      ok: false,
      path: target,
      summary: `Saved ${kind} to ${target} with validation gaps: ${validation.issues.slice(0, 4).join('; ')}`,
      issues: validation.issues,
    };
  }
  const detail = kind === 'matrix'
    ? ` (${validation.rowCount} requirements)`
    : kind === 'certification'
      ? ` (${(data.verified_requirements ?? []).length} verified)`
      : '';
  return {
    ok: true,
    path: target,
    summary: `Recorded valid ${kind} artifact${detail} at ${target}`,
    issues: [],
  };
}

/**
 * Pre-edit gate: blocks the first production code edit on a complex spec until a valid
 * Requirements-to-Test Matrix has been recorded via `modulator_artifact({ kind: 'matrix', ... })`.
 */
export function evaluatePreEditGate({
  scratchDir,
  spec = null,
  isProdEdit = true,
  state = { preEditRefusals: 0 },
  opts = {},
} = {}) {
  if (!isProdEdit || !shouldActivateJuniorProtocol(spec, opts)) {
    return { ok: true, bypassed: true, reason: 'not_applicable' };
  }
  const maxRefusals = Number(opts.maxRefusals ?? 1);
  if ((state.preEditRefusals ?? 0) >= maxRefusals) {
    return { ok: true, bypassed: true, reason: 'max_refusals_reached' };
  }
  const paths = resolveProtocolArtifactPaths(scratchDir);
  const matrixDoc = safeReadJson(paths.matrix);
  const validation = validateRequirementsTestMatrix(matrixDoc, {
    minRows: opts.minRows ?? computeMinMatrixRows(spec),
  });
  if (validation.valid) {
    return { ok: true, bypassed: false, rowCount: validation.rowCount };
  }
  state.preEditRefusals = (state.preEditRefusals ?? 0) + 1;
  return {
    ok: false,
    reason: 'missing_or_incomplete_requirements_test_matrix',
    issues: validation.issues,
    artifactPath: paths.matrix,
    nudge:
      `[junior-protocol pre-edit gate] Before editing production files on this complex spec (${spec.charCount} chars, ${spec.requirementCount} requirements), record your Requirements-to-Test Matrix via modulator_artifact({ kind: "matrix", payload: ... }). `
      + `Include at least ${opts.minRows ?? computeMinMatrixRows(spec)} rows with { id, clause, edge_or_fault_cases, planned_test_file }. `
      + `Current gaps: ${validation.issues.slice(0, 4).join('; ')}.`,
  };
}

/**
 * Done-Done Certification Gate at build completion.
 */
export function evaluateDoneDoneGate({
  scratchDir,
  spec = null,
  testFilesTouched = [],
  testCommandsRunAfterLastEdit = 0,
  opts = {},
} = {}) {
  if (!shouldActivateJuniorProtocol(spec, opts)) {
    return { ok: true, bypassed: true, reason: 'not_applicable' };
  }
  const paths = resolveProtocolArtifactPaths(scratchDir);
  const matrixDoc = safeReadJson(paths.matrix);
  const matrixCheck = validateRequirementsTestMatrix(matrixDoc, {
    minRows: opts.minRows ?? computeMinMatrixRows(spec),
  });
  const certDoc = safeReadJson(paths.certification);
  const certCheck = validateDoneCertification(certDoc, matrixCheck);

  const issues = [...matrixCheck.issues, ...certCheck.issues];
  if (opts.requireNewTestFile !== false && (!Array.isArray(testFilesTouched) || testFilesTouched.length === 0)) {
    issues.push('no test file was authored or updated for the changed requirements');
  }
  if (Number(testCommandsRunAfterLastEdit ?? 0) < 1) {
    issues.push('no passing test command was executed after the final production edit');
  }

  if (issues.length === 0) {
    return { ok: true, bypassed: false, certifiedRows: matrixCheck.rowCount };
  }
  return {
    ok: false,
    reason: 'done_done_certification_incomplete',
    issues,
    nudge:
      `[junior-protocol done-done gate] Before completing this complex build, certify every requirement is done-done: ${issues.slice(0, 5).join('; ')}. `
      + `Record proof via modulator_artifact({ kind: "certification", payload: ... }) and run your tests after the final edit.`,
  };
}
