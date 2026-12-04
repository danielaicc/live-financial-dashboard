import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createSettingsStore } from './settings/store.js';
import { resolveConfig } from './settings/resolve.js';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Thin wrapper around `resolveConfig` (architecture D3).
 * Reads `.env` and `<dataDir>/settings.json` when `loadDotenv` is true
 * (or reads `<dataDir>/settings.json` when `dataDir` is passed explicitly).
 * Tests passing `{ loadDotenv: false }` without `dataDir` never read files on disk.
 */
export function loadConfig(env = process.env, { loadDotenv = true, dataDir } = {}) {
  if (loadDotenv) {
    dotenv.config({ path: path.join(ROOT_DIR, '.env'), quiet: true });
  }

  const resolvedDataDir = dataDir
    ? path.resolve(dataDir)
    : env.DATABASE_PATH
      ? path.dirname(path.resolve(ROOT_DIR, env.DATABASE_PATH))
      : path.join(ROOT_DIR, 'data');

  const settings = loadDotenv || dataDir !== undefined ? createSettingsStore(resolvedDataDir).read() : null;
  return resolveConfig(env, settings, { rootDir: ROOT_DIR, dataDir: resolvedDataDir });
}
