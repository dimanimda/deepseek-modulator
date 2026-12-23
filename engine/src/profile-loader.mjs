// Fail-closed declarative profile loader with SHA-256 verification and offline caching.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateProfile } from './schema-validator.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROFILES_DIR = resolve(HERE, '..', 'profiles');

const RE_BUNDLED_ID = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const RE_SHA256 = /^[0-9a-f]{64}$/i;
const RE_THINKING_SUFFIX = /:(?:thinking|off|minimal|low|medium|high|xhigh|max)$/i;
const MAX_PROFILE_BYTES = 1024 * 1024; // 1 MiB safety limit

export function sha256Hex(text) {
  if (typeof text !== 'string' && !Buffer.isBuffer(text)) {
    throw new TypeError('sha256Hex expects a string or Buffer');
  }
  return createHash('sha256').update(text, typeof text === 'string' ? 'utf8' : undefined).digest('hex');
}

export function bundledProfilePath(id = 'deepseek-official-v2') {
  if (typeof id !== 'string' || !RE_BUNDLED_ID.test(id) || id.includes('..') || id.endsWith('.json')) {
    throw new Error(`Invalid bundled profile id: ${JSON.stringify(id)}`);
  }
  return join(PROFILES_DIR, `${id}.profile.json`);
}

function normalizeSelectorPart(str) {
  return String(str ?? '').trim().toLowerCase();
}

function stripThinkingSuffix(modelId) {
  return normalizeSelectorPart(modelId).replace(RE_THINKING_SUFFIX, '');
}

function normalizeSelector(selector) {
  const s = normalizeSelectorPart(selector);
  const slash = s.indexOf('/');
  if (slash === -1) return stripThinkingSuffix(s);
  const prov = s.slice(0, slash);
  const mod = stripThinkingSuffix(s.slice(slash + 1));
  return `${prov}/${mod}`;
}

export function matchesModel(profile, provider, modelId) {
  if (!profile || typeof profile !== 'object' || !profile.match) return false;

  let normProvider = normalizeSelectorPart(provider);
  let normModel = stripThinkingSuffix(modelId);

  if (!normProvider && normModel.includes('/')) {
    const idx = normModel.indexOf('/');
    normProvider = normModel.slice(0, idx);
    normModel = stripThinkingSuffix(normModel.slice(idx + 1));
  } else if (normProvider && normModel.startsWith(`${normProvider}/`)) {
    normModel = stripThinkingSuffix(normModel.slice(normProvider.length + 1));
  }

  if (!normProvider || !normModel) return false;
  const candidate = `${normProvider}/${normModel}`;

  const targets = new Set();
  if (typeof profile.match.selector === 'string' && profile.match.selector) {
    targets.add(normalizeSelector(profile.match.selector));
  }
  if (typeof profile.match.provider === 'string' && typeof profile.match.model_id === 'string') {
    targets.add(`${normalizeSelectorPart(profile.match.provider)}/${stripThinkingSuffix(profile.match.model_id)}`);
  }
  if (Array.isArray(profile.match.aliases)) {
    for (const alias of profile.match.aliases) {
      if (typeof alias === 'string' && alias.trim()) {
        targets.add(normalizeSelector(alias));
      }
    }
  }

  return targets.has(candidate);
}

function normalizeExpectedSha256(expectedSha256) {
  if (expectedSha256 === undefined || expectedSha256 === null || expectedSha256 === '') {
    return null;
  }
  if (typeof expectedSha256 !== 'string') {
    throw new Error('expectedSha256 must be a 64-character hexadecimal string');
  }
  const cleaned = expectedSha256.trim().replace(/^sha256:/i, '').toLowerCase();
  if (!RE_SHA256.test(cleaned)) {
    throw new Error(`Invalid expectedSha256 format: ${JSON.stringify(expectedSha256)}`);
  }
  return cleaned;
}

function parseAndValidateProfile(rawText, sourceLabel, expectedHash) {
  const byteLen = Buffer.byteLength(rawText, 'utf8');
  if (byteLen > MAX_PROFILE_BYTES) {
    throw new Error(`Profile exceeds maximum size (${byteLen} > ${MAX_PROFILE_BYTES} bytes): ${sourceLabel}`);
  }

  const actualHash = sha256Hex(rawText);
  if (expectedHash && actualHash !== expectedHash) {
    throw new Error(
      `SHA-256 mismatch for ${sourceLabel}: expected ${expectedHash}, got ${actualHash}`,
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Failed to parse profile JSON from ${sourceLabel}: ${err.message}`);
  }

  const check = validateProfile(parsed);
  if (!check.ok) {
    throw new Error(
      `Profile validation failed for ${sourceLabel}:\n- ${check.errors.join('\n- ')}`,
    );
  }

  return { profile: parsed, sha256: actualHash };
}

function isUrlSource(source) {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(source);
}

function isLocalhostHost(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1';
}

function resolveCacheDir(cacheDir) {
  if (cacheDir === null || cacheDir === false) return null;
  if (typeof cacheDir === 'string' && cacheDir.trim()) {
    return resolve(cacheDir);
  }
  const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent');
  return join(agentDir, 'modulator-cache');
}

function isOfflineMode(offline) {
  if (offline === true) return true;
  if (offline === false) return false;
  const envVal = String(process.env.PI_OFFLINE ?? '').trim().toLowerCase();
  return envVal === '1' || envVal === 'true' || envVal === 'yes';
}

async function readCacheIfPresent(cachePath) {
  if (!cachePath) return null;
  try {
    return await readFile(cachePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function writeCacheAtomic(cachePath, content) {
  if (!cachePath) return;
  const dir = dirname(cachePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, content, 'utf8');
  await rename(tmpPath, cachePath);
}

export async function loadProfile({
  source = 'deepseek-official-v2',
  expectedSha256 = null,
  cacheDir = undefined,
  offline = undefined,
  fetchImpl = undefined,
} = {}) {
  const rawSource = typeof source === 'string' ? source.trim() : '';
  if (!rawSource) {
    throw new Error('loadProfile requires a non-empty source (bundled ID, file path, or https:// URL)');
  }

  const expectedHash = normalizeExpectedSha256(expectedSha256);

  // 1. URL sources (https://, or http://localhost / http://127.0.0.1 for local tests, or file://)
  if (isUrlSource(rawSource)) {
    let url;
    try {
      url = new URL(rawSource);
    } catch {
      throw new Error(`Invalid profile URL: ${rawSource}`);
    }

    if (url.protocol === 'file:') {
      const localPath = fileURLToPath(url);
      const rawText = await readFile(localPath, 'utf8');
      const { profile, sha256 } = parseAndValidateProfile(rawText, localPath, expectedHash);
      return { profile, sha256, source: localPath, fromCache: false };
    }

    if (url.protocol === 'http:') {
      if (!isLocalhostHost(url.hostname)) {
        throw new Error(
          `Refused insecure HTTP profile URL "${rawSource}". Only https:// URLs (or http://localhost / http://127.0.0.1 for local tests) are allowed.`,
        );
      }
    } else if (url.protocol !== 'https:') {
      throw new Error(`Unsupported profile URL protocol "${url.protocol}" in "${rawSource}"`);
    }

    const resolvedCacheDir = resolveCacheDir(cacheDir);
    const cachePath = resolvedCacheDir
      ? join(resolvedCacheDir, `${sha256Hex(rawSource)}.profile.json`)
      : null;

    const offlineActive = isOfflineMode(offline);
    const cachedText = await readCacheIfPresent(cachePath);

    if (offlineActive) {
      if (cachedText === null) {
        throw new Error(`Offline mode is active and no cached profile exists for ${rawSource}`);
      }
      const { profile, sha256 } = parseAndValidateProfile(cachedText, rawSource, expectedHash);
      return { profile, sha256, source: rawSource, fromCache: true };
    }

    // Content-addressed cache hit when pinned with expectedSha256
    if (expectedHash && cachedText !== null && sha256Hex(cachedText) === expectedHash) {
      const { profile, sha256 } = parseAndValidateProfile(cachedText, rawSource, expectedHash);
      return { profile, sha256, source: rawSource, fromCache: true };
    }

    const fetcher = fetchImpl ?? globalThis.fetch;
    if (typeof fetcher !== 'function') {
      throw new Error('No fetch implementation available to download remote profile');
    }

    const response = await fetcher(rawSource, {
      headers: { accept: 'application/json' },
    });
    if (!response || !response.ok) {
      const status = response ? `${response.status} ${response.statusText ?? ''}`.trim() : 'no response';
      throw new Error(`Failed to fetch profile from ${rawSource}: HTTP ${status}`);
    }

    const rawText = await response.text();
    const { profile, sha256 } = parseAndValidateProfile(rawText, rawSource, expectedHash);

    // Cache only after SHA-256 and fail-closed schema validation pass.
    await writeCacheAtomic(cachePath, rawText);

    return { profile, sha256, source: rawSource, fromCache: false };
  }

  // 2. Bundled profile ID (e.g. "deepseek-official-v2")
  if (RE_BUNDLED_ID.test(rawSource) && !rawSource.endsWith('.json')) {
    const filePath = bundledProfilePath(rawSource);
    let rawText;
    try {
      rawText = await readFile(filePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new Error(`Unknown bundled profile "${rawSource}" (expected ${filePath})`);
      }
      throw err;
    }
    const { profile, sha256 } = parseAndValidateProfile(rawText, filePath, expectedHash);
    return { profile, sha256, source: filePath, fromCache: false };
  }

  // 3. Local file path
  const resolvedPath = resolve(rawSource);
  const rawText = await readFile(resolvedPath, 'utf8');
  const { profile, sha256 } = parseAndValidateProfile(rawText, resolvedPath, expectedHash);
  return { profile, sha256, source: resolvedPath, fromCache: false };
}
