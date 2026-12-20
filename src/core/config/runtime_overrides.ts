/**
 * Runtime defaults & overrides loader (`<dbDir>/runtime-defaults.json`).
 *
 * Allows Colab / deployment launchers to supply environment defaults and safety
 * overrides WITHOUT mutating the user's `.env` file on disk (preventing
 * unintended watcher reloads and secret/config drift).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getDbDir } from '../utils/sqlite_file.js';

export interface RuntimeOverridesFile {
  version: 1;
  updatedAt: string;
  /** Applied only when the key is not already set in process.env. */
  defaults: Record<string, string>;
  /** Applied even if `.env` had a different value (for safety guardrails). */
  enforced: Record<string, string>;
}

export function resolveRuntimeOverridesFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.PIPELINE_RUNTIME_OVERRIDES_FILE?.trim() || join(getDbDir(env), 'runtime-defaults.json');
}

export function readRuntimeOverrides(env: NodeJS.ProcessEnv = process.env): RuntimeOverridesFile | null {
  const filePath = resolveRuntimeOverridesFile(env);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<RuntimeOverridesFile>;
    return {
      version: 1,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
      defaults: parsed.defaults && typeof parsed.defaults === 'object' ? { ...parsed.defaults } : {},
      enforced: parsed.enforced && typeof parsed.enforced === 'object' ? { ...parsed.enforced } : {},
    };
  } catch {
    return null;
  }
}

export function applyRuntimeOverrides(env: NodeJS.ProcessEnv = process.env): {
  loaded: boolean;
  appliedDefaults: string[];
  appliedEnforced: string[];
} {
  const file = readRuntimeOverrides(env);
  if (!file) return { loaded: false, appliedDefaults: [], appliedEnforced: [] };

  const appliedDefaults: string[] = [];
  const appliedEnforced: string[] = [];

  for (const [k, v] of Object.entries(file.defaults)) {
    if (env[k] === undefined || env[k] === '') {
      env[k] = String(v);
      appliedDefaults.push(k);
    }
  }
  for (const [k, v] of Object.entries(file.enforced)) {
    env[k] = String(v);
    appliedEnforced.push(k);
  }

  return { loaded: true, appliedDefaults, appliedEnforced };
}

export function writeRuntimeOverrides(
  update: { defaults?: Record<string, string>; enforced?: Record<string, string> },
  env: NodeJS.ProcessEnv = process.env
): string {
  const filePath = resolveRuntimeOverridesFile(env);
  const existing = readRuntimeOverrides(env);
  const next: RuntimeOverridesFile = {
    version: 1,
    updatedAt: new Date().toISOString(),
    defaults: { ...(existing?.defaults ?? {}), ...(update.defaults ?? {}) },
    enforced: { ...(existing?.enforced ?? {}), ...(update.enforced ?? {}) },
  };
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
  return filePath;
}
