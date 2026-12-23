// Model ID normalization and include/exclude condition matching.
// Strips router/provider prefixes and thinking/routing suffixes so affordable-model rules
// work consistently across direct providers and routers without burdening frontier models.

const KNOWN_ROUTERS = new Set([
  'openrouter',
  'litellm',
  'portkey',
  'together',
  'fireworks',
  'bedrock',
  'vertex',
  'azure',
  'vercel',
  'cloudflare',
  'isoquant',
  'subq',
  'particle',
  'groq',
  'cerebras',
  'baseten',
  'deepinfra',
  'replicate',
  'nebius',
  'novita',
  'chutes',
]);

const KNOWN_PROVIDERS = new Set([
  'openai',
  'anthropic',
  'deepseek',
  'google',
  'meta-llama',
  'meta',
  'qwen',
  'mistralai',
  'mistral',
  'x-ai',
  'xai',
  'z-ai',
  'zai',
  'moonshotai',
  'minimax',
  'cohere',
  'nvidia',
  'alibaba',
  'amazon',
]);

const RE_VARIANT_SUFFIX = /:(?:thinking|off|minimal|low|medium|high|xhigh|max|free|exacto|nitro|floor|online|extended|0|1)$/i;
const RE_BEDROCK_VENDOR_PREFIX = /^(?:(?:us|eu|ap|global)\.)?(?:anthropic|amazon|meta|mistral|cohere|deepseek)\./i;

function escapeRegex(str) {
  return str.replace(/[.+^${}()|[\]\\?]/g, '\\$&');
}

function wildcardToRegex(pattern) {
  return new RegExp(`^${escapeRegex(pattern).replace(/\*/g, '.*')}$`, 'i');
}

/**
 * Parse a raw model ID into normalized components.
 * Examples:
 * - "openrouter/deepseek/deepseek-v3.2:thinking" -> canonical "deepseek-v3.2", router "openrouter", provider "deepseek", variant "thinking"
 * - "isoquant/deepseek-v3.2" -> canonical "deepseek-v3.2", router "isoquant", provider null
 * - "bedrock/us.anthropic.claude-opus-4-6-v1:0" -> canonical "claude-opus-4-6-v1", router "bedrock", provider "anthropic"
 * - "openai/gpt-6-luna" -> canonical "gpt-6-luna", provider "openai"
 */
export function parseModelId(rawModelId) {
  if (typeof rawModelId !== 'string') {
    return { raw: '', canonical: '', segments: [], router: null, provider: null, variant: null };
  }
  const raw = rawModelId.trim();
  if (!raw) {
    return { raw: '', canonical: '', segments: [], router: null, provider: null, variant: null };
  }

  let lowered = raw.toLowerCase();
  let variant = null;
  const variantMatch = lowered.match(RE_VARIANT_SUFFIX);
  if (variantMatch) {
    variant = variantMatch[0].slice(1);
    lowered = lowered.slice(0, -variantMatch[0].length);
  }

  const segments = lowered.split('/').filter(Boolean);
  if (segments.length === 0) {
    return { raw, canonical: '', segments: [], router: null, provider: null, variant };
  }

  let router = null;
  let provider = null;
  const prefixSegments = segments.slice(0, -1);
  let lastSegment = segments[segments.length - 1];

  for (const seg of prefixSegments) {
    if (!router && KNOWN_ROUTERS.has(seg)) {
      router = seg;
    } else if (!provider && KNOWN_PROVIDERS.has(seg)) {
      provider = seg;
    } else if (!provider) {
      provider = seg;
    }
  }

  const bedrockMatch = lastSegment.match(RE_BEDROCK_VENDOR_PREFIX);
  if (bedrockMatch) {
    const vendorPart = bedrockMatch[0].replace(/^(?:us|eu|ap|global)\./i, '').replace(/\.$/, '');
    if (!provider) provider = vendorPart;
    lastSegment = lastSegment.slice(bedrockMatch[0].length);
  }

  return {
    raw,
    canonical: lastSegment,
    segments,
    router,
    provider,
    variant,
  };
}

/**
 * Return the canonical normalized model identifier (router/provider prefixes and variant suffixes removed).
 */
export function normalizeModelId(rawModelId) {
  return parseModelId(rawModelId).canonical;
}

/**
 * Match a single model pattern against a raw model ID.
 * Supports exact matches and `*` wildcards after prefix/suffix normalization.
 * Prefix-only wildcards such as `"anthropic/*"` or `"openrouter/*"` match against prefix segments.
 */
export function matchesModelPattern(pattern, rawModelId) {
  if (typeof pattern !== 'string' || !pattern.trim()) return false;
  const parsedModel = parseModelId(rawModelId);
  if (!parsedModel.canonical) return false;

  const trimmedPattern = pattern.trim().toLowerCase().replace(RE_VARIANT_SUFFIX, '');
  if (!trimmedPattern) return false;

  // Special case: prefix-scoped wildcard like "anthropic/*" or "openrouter/*"
  if (trimmedPattern.includes('/')) {
    const parts = trimmedPattern.split('/').filter(Boolean);
    const tail = parts[parts.length - 1];
    if (tail === '*') {
      const requiredPrefixes = parts.slice(0, -1);
      const modelPrefixes = new Set(parsedModel.segments.slice(0, -1));
      if (parsedModel.router) modelPrefixes.add(parsedModel.router);
      if (parsedModel.provider) modelPrefixes.add(parsedModel.provider);
      return requiredPrefixes.every((p) => {
        const re = wildcardToRegex(p);
        return [...modelPrefixes].some((mp) => re.test(mp));
      });
    }
  }

  const normalizedPattern = normalizeModelId(trimmedPattern);
  if (!normalizedPattern) return false;
  return wildcardToRegex(normalizedPattern).test(parsedModel.canonical);
}

/**
 * Evaluate a rule's `when.model` condition against a raw model ID.
 * - Undefined/null condition matches all models.
 * - String condition acts as `{ include: [pattern] }`.
 * - Object `{ include?, exclude? }`: `exclude` always takes precedence over `include`.
 */
export function matchesModelCondition(condition, rawModelId) {
  if (condition === undefined || condition === null) return true;
  if (typeof rawModelId !== 'string' || !rawModelId.trim()) return false;

  if (typeof condition === 'string') {
    return matchesModelPattern(condition, rawModelId);
  }

  if (typeof condition !== 'object' || Array.isArray(condition)) {
    return false;
  }

  if (Array.isArray(condition.exclude)) {
    for (const pat of condition.exclude) {
      if (matchesModelPattern(pat, rawModelId)) {
        return false;
      }
    }
  }

  if (Array.isArray(condition.include)) {
    if (condition.include.length === 0) return false;
    return condition.include.some((pat) => matchesModelPattern(pat, rawModelId));
  }

  return true;
}
