// Schema path registry and loaders for the four Pi Modulator v2 JSON Schemas.

import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCHEMA_DIR = resolve(HERE, '..', '..', 'schema');

export const SCHEMA_PATHS = Object.freeze({
  event: resolve(SCHEMA_DIR, 'event.schema.json'),
  rulePack: resolve(SCHEMA_DIR, 'rule-pack.schema.json'),
  record: resolve(SCHEMA_DIR, 'record.schema.json'),
  adapterCapabilities: resolve(SCHEMA_DIR, 'adapter-capabilities.schema.json'),
});

const schemaCache = new Map();

/**
 * Load and parse one of the four v2 JSON Schemas by contract key.
 * @param {'event' | 'rulePack' | 'record' | 'adapterCapabilities'} name
 */
export function loadSchema(name) {
  if (!Object.hasOwn(SCHEMA_PATHS, name)) {
    throw new Error(`Unknown contract schema name: ${JSON.stringify(name)}`);
  }
  if (!schemaCache.has(name)) {
    const raw = readFileSync(SCHEMA_PATHS[name], 'utf8');
    schemaCache.set(name, JSON.parse(raw));
  }
  return structuredClone(schemaCache.get(name));
}

/**
 * Load all four v2 JSON Schemas keyed by contract name.
 */
export function loadAllSchemas() {
  return {
    event: loadSchema('event'),
    rulePack: loadSchema('rulePack'),
    record: loadSchema('record'),
    adapterCapabilities: loadSchema('adapterCapabilities'),
  };
}
