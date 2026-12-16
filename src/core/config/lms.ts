/**
 * Auto-supervision and lifecycle management for LM Studio (lms).
 *
 * When the server, daemon, or start script runs with `LLM_PROVIDER=local` or a Tier-1
 * `WORKER_SLM_MODEL`, this module automatically:
 *   1. Verifies if the local server (default: port 1234) is responding;
 *   2. Starts the LM Studio server via `lms server start --cors` if it is down;
 *   3. Checks which models are currently loaded in RAM/VRAM via `lms ps --json`;
 *   4. Automatically loads required models with `lms load <model> -y` if not already loaded.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

try {
  const p: any = typeof process !== 'undefined' ? process : undefined;
  if (p?.versions?.node && typeof p.loadEnvFile === 'function') p.loadEnvFile('.env');
} catch {}

export function getLmsCmd(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const webpackPath = `${localAppData}\\Programs\\LM Studio\\resources\\app\\.webpack\\lms.exe`;
    if (existsSync(webpackPath)) return `"${webpackPath}"`;
  }
  return 'lms';
}

export interface LmsModelItem {
  identifier?: string;
  modelKey?: string;
  path?: string;
  displayName?: string;
  status?: string;
  contextLength?: number;
  maxContextLength?: number;
}

export interface EnsureLmsOptions {
  /** Explicit model names/keys to ensure are loaded. */
  models?: string[];
  /** OpenAI-compatible base URL. Defaults to LOCAL_LLM_BASE_URL or http://localhost:1234/v1 */
  baseUrl?: string;
  /** Silence informational logs */
  silent?: boolean;
}

const log = (msg: string) => console.log(msg);
const ok = (msg: string) => console.log(`✔ ${msg}`);
const warn = (msg: string) => console.warn(`⚠ ${msg}`);

/** Checks if the LM Studio `lms` CLI tool is available in the current environment PATH. */
export function isLmsCliAvailable(): boolean {
  try {
    const cmd = getLmsCmd();
    const res = spawnSync(`${cmd} status`, { shell: true, stdio: 'ignore' });
    return res.status === 0;
  } catch {
    return false;
  }
}

/** Returns the list of currently loaded models in LM Studio using `lms ps --json`. */
export function getLoadedLmsModels(): LmsModelItem[] {
  try {
    const cmd = getLmsCmd();
    const res = spawnSync(`${cmd} ps --json`, { shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (res.status === 0 && res.stdout) {
      const parsed = JSON.parse(res.stdout);
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch {}
  return [];
}

/** Finds the loaded model item if present. */
export function findLoadedLmsModel(targetModel: string, loadedList?: LmsModelItem[]): LmsModelItem | undefined {
  const norm = targetModel.toLowerCase().trim();
  const list = loadedList ?? getLoadedLmsModels();
  return list.find((item) => {
    const id = String(item.identifier ?? '').toLowerCase();
    const key = String(item.modelKey ?? '').toLowerCase();
    const path = String(item.path ?? '').toLowerCase();
    const display = String(item.displayName ?? '').toLowerCase();
    return (
      id === norm ||
      id.startsWith(`${norm}:`) ||
      key === norm ||
      path.includes(norm) ||
      display.includes(norm)
    );
  });
}

/** Checks whether a specific model name or key is loaded in memory. */
export function isLmsModelLoaded(targetModel: string, loadedList?: LmsModelItem[]): boolean {
  return !!findLoadedLmsModel(targetModel, loadedList);
}

/**
 * Pings the local server URL to see if it responds.
 */
export async function pingLocalServer(baseUrl: string, timeoutMs = 2000): Promise<boolean> {
  try {
    const url = `${baseUrl.replace(/\/$/, '')}/models`;
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Discovers which local models are required based on environment variables and explicit options.
 */
export function resolveRequiredLocalModels(explicit?: string[]): string[] {
  const models = new Set<string>();

  if (explicit && explicit.length > 0) {
    for (const m of explicit) if (m?.trim()) models.add(m.trim());
  }

  const env = process.env;
  // Primary local SLM: name comes entirely from the environment.
  const primaryModel = (env.PRIMARY_SLM_MODEL || env.WORKER_SLM_MODEL || env.LOCAL_LLM_MODEL || '').trim();
  if (primaryModel) models.add(primaryModel);

  return Array.from(models);
}

/**
 * Ensures LM Studio server is running and all required local models are loaded into memory.
 * Idempotent, safe, and fast (skips loading if already resident).
 */
export async function ensureLmsReady(options: EnsureLmsOptions = {}): Promise<boolean> {
  const env = process.env;
  const baseUrl = options.baseUrl || env.PRIMARY_SLM_BASE_URL || env.WORKER_SLM_BASE_URL || env.LOCAL_LLM_BASE_URL || 'http://localhost:1234/v1';
  const requiredModels = resolveRequiredLocalModels(options.models);

  // If no local models are configured, nothing to do
  if (requiredModels.length === 0) {
    return true;
  }

  // If configured endpoint is Ollama or Colibri (:8000), LM Studio orchestration does not apply
  const isColibri = /:8000(\/|$)/i.test(baseUrl) || (env.CLASSIFY_SLM_PROVIDER || '').toLowerCase() === 'colibri';
  if (/:11434(\/|$)/i.test(baseUrl) || isColibri) {
    return pingLocalServer(baseUrl, 2000);
  }

  const isLocalHost = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?/i.test(baseUrl);
  const cliAvailable = isLocalHost && isLmsCliAvailable();

  // 1. Check if the server is answering
  let isUp = await pingLocalServer(baseUrl, 2000);

  if (!isUp) {
    if (cliAvailable) {
      const cmd = getLmsCmd();
      if (!options.silent) log('\n▶ Local LLM server is not responding. Starting LM Studio server via `lms server start --cors`...');
      const startRes = spawnSync(`${cmd} server start --cors`, { shell: true, stdio: 'inherit' });
      if (startRes.status === 0) {
        // Wait up to 15 seconds for the server to answer
        for (let i = 0; i < 15 && !isUp; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          isUp = await pingLocalServer(baseUrl, 2000);
        }
      }
    }

    if (!isUp) {
      warn(`Cannot connect to local LLM server at ${baseUrl}. Ensure LM Studio is running.`);
      return false;
    }
    if (!options.silent) ok(`Local LLM server active at ${baseUrl}`);
  }

  // 2. Ensure each required model is loaded into memory
  if (cliAvailable) {
    const cmd = getLmsCmd();
    const loadedList = getLoadedLmsModels();

    const targetCtx = Number(process.env.LOCAL_LLM_CONTEXT_LENGTH || 32768);

    for (const model of requiredModels) {
      const loaded = findLoadedLmsModel(model, loadedList);
      if (loaded) {
        if (!loaded.contextLength || loaded.contextLength >= targetCtx) {
          if (!options.silent) ok(`Local model "${model}" already loaded in memory (context: ${loaded.contextLength ?? 'default'})`);
          continue;
        }
        if (!options.silent) log(`\n▶ Local model "${model}" is loaded with ${loaded.contextLength} tokens, reloading with ${targetCtx} tokens context...`);
        spawnSync(`${cmd} unload "${model}"`, { shell: true, stdio: options.silent ? 'ignore' : 'inherit' });
      }

      if (!options.silent) log(`\n▶ Auto-loading local model "${model}" into LM Studio with ${targetCtx} context length (lms load)...`);
      const loadRes = spawnSync(`${cmd} load "${model}" -c ${targetCtx} -y`, { shell: true, stdio: 'inherit' });
      if (loadRes.status !== 0) {
        warn(`Failed to auto-load model "${model}" via lms CLI.`);
        continue;
      }

      // Verify it's now loaded
      if (isLmsModelLoaded(model)) {
        if (!options.silent) ok(`Local model "${model}" loaded and ready (${targetCtx} context tokens)`);
      } else {
        warn(`Model "${model}" was loaded but could not be confirmed in \`lms ps\`.`);
      }
    }
  }

  // Register shutdown handlers so Ctrl+C / SIGINT ejects the model and stops the LMS server
  registerLmsShutdownHooks();

  return true;
}

let isCleanedUp = false;

/**
 * Ejects loaded models from LM Studio and shuts down the local server.
 */
export function cleanupLms(options: { silent?: boolean } = {}): void {
  if (isCleanedUp) return;
  if (!isLmsCliAvailable()) return;
  isCleanedUp = true;
  const cmd = getLmsCmd();

  try {
    if (!options.silent) log('\n▶ Ejecting loaded models from LM Studio (lms unload --all)...');
    spawnSync(`${cmd} unload --all`, { shell: true, stdio: options.silent ? 'ignore' : 'inherit' });
  } catch {}

  try {
    if (!options.silent) log('▶ Stopping LM Studio local server (lms server stop)...');
    spawnSync(`${cmd} server stop`, { shell: true, stdio: options.silent ? 'ignore' : 'inherit' });
  } catch {}
}

let registeredShutdown = false;

/**
 * Registers process lifecycle hooks for SIGINT (Ctrl+C), SIGTERM, and exit
 * to automatically eject models and stop the local LM Studio server.
 */
export function registerLmsShutdownHooks(): void {
  if (registeredShutdown) return;
  registeredShutdown = true;

  const handleSignal = () => {
    cleanupLms();
    process.exit(0);
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);
  process.on('exit', () => cleanupLms({ silent: true }));
}

export { evaluateModelTier, resolveFrontierProvider, type ModelTier, type RoutingDecision } from '../pipelines/router.js';
