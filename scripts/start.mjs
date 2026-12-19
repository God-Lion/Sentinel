#!/usr/bin/env node
/**
 * One command to run everything:  pnpm start
 *   1. load .env + validate keys (live ping of the selected LLM provider)
 *   2. typecheck (a warning, not a stop: the server runs through tsx, which does not typecheck)
 *   3. warn if voice STT's NeMo Parakeet model folder is missing
 *   4. start the API server (live LLM)  5. start the UI dev server
 * Flags: --check (also run the test suite first, and stop if it fails), --skip-checks (skip the typecheck too), --no-ui, --watch (restart the API server when its source changes)
 */
import { execSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const resolveDbDir = () => process.env.PIPELINE_DB_DIR?.trim() || 'db';
const resolveApiTokenFile = () => process.env.PIPELINE_API_TOKEN_FILE?.trim() || path.join(resolveDbDir(), 'api-token');
const resolveCrashFile = () => process.env.PIPELINE_CRASH_FILE?.trim() || path.join(resolveDbDir(), 'last_crash.json');

/** Headers for a direct call to the API: the UI marker and, unless PIPELINE_API_AUTH=off, the shared token (PIPELINE_API_TOKEN or PIPELINE_API_TOKEN_FILE / <dbDir>/api-token). */
function apiHeaders() {
  const headers = { 'x-pipeline-client': 'ui' };
  if (/^(off|0|false|no|disabled?)$/i.test(process.env.PIPELINE_API_AUTH?.trim() ?? '')) return headers;
  let token = process.env.PIPELINE_API_TOKEN?.trim();
  if (!token) { try { token = readFileSync(resolveApiTokenFile(), 'utf8').trim(); } catch { /* the API creates it on first start */ } }
  if (token) headers['x-pipeline-token'] = token;
  return headers;
}


const args = new Set(process.argv.slice(2));
// Also support flags passed via npm (e.g. `npm run start --skip-checks` sets npm_config_skip_checks='true', `--no-ui` sets npm_config_ui='false')
const hasFlag = (f) => {
  if (args.has(f)) return true;
  const raw = f.replace(/^--/, '');
  const envKey = 'npm_config_' + raw.replace(/-/g, '_');
  if (process.env[envKey] === 'true' || process.env[envKey] === '') return true;
  if (raw.startsWith('no-')) {
    const invertedKey = 'npm_config_' + raw.slice(3).replace(/-/g, '_');
    if (process.env[invertedKey] === 'false') return true;
  }
  return false;
};
try { process.loadEnvFile('.env'); } catch { console.warn('⚠ no .env found — copy .env.example to .env'); }

// Hardware profile bootstrap: multi-threaded libuv I/O, large V8 heaps on 32 GB RAM, thermal thread headroom, and non-CUDA defaults
{
  const cpus = os.cpus();
  const logicalCpus = Math.max(1, cpus.length || 4);
  const cpuModel = (cpus[0]?.model || '').trim();
  const isMobileCpu = /\b(?:\d{4,5}(?:G[147]|U|P|H|HS|HX)|Core\(TM\)\s+Ultra\s+\d+\s+\d+[HU])\b/i.test(cpuModel);
  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  const abundantRam = totalMemMb >= 24576;
  const inferenceThreads = String(Math.max(2, logicalCpus - (isMobileCpu && logicalCpus >= 6 ? 2 : logicalCpus >= 4 ? 1 : 0)));

  if (!process.env.UV_THREADPOOL_SIZE?.trim()) process.env.UV_THREADPOOL_SIZE = String(Math.min(16, Math.max(4, logicalCpus)));
  if (!process.env.OMP_NUM_THREADS?.trim()) process.env.OMP_NUM_THREADS = inferenceThreads;
  if (!process.env.MKL_NUM_THREADS?.trim()) process.env.MKL_NUM_THREADS = inferenceThreads;
  if (!process.env.OPENBLAS_NUM_THREADS?.trim()) process.env.OPENBLAS_NUM_THREADS = inferenceThreads;
  const hasNvidiaGpu = process.platform === 'linux' && existsSync('/dev/nvidia0');
  if (process.env.CUDA_VISIBLE_DEVICES === undefined && !/^(1|true|yes|on)$/i.test(process.env.COLI_CUDA?.trim() || '') && !hasNvidiaGpu) {
    process.env.CUDA_VISIBLE_DEVICES = '';
  }

  const nodeOpts = (process.env.NODE_OPTIONS || '').trim();
  const heapFlags = [];
  if (!/--max-old-space-size\b/.test(nodeOpts)) heapFlags.push(`--max-old-space-size=${abundantRam ? 8192 : totalMemMb >= 12288 ? 4096 : 2048}`);
  if (!/--max-semi-space-size\b/.test(nodeOpts)) heapFlags.push(`--max-semi-space-size=${abundantRam ? 64 : 32}`);
  if (heapFlags.length > 0) process.env.NODE_OPTIONS = [nodeOpts, ...heapFlags].filter(Boolean).join(' ');
}

const ok = (m) => console.log(`✔ ${m}`);
const warn = (m) => console.log(`⚠ ${m}`);
const fail = (m) => { console.error(`✖ ${m}`); process.exit(1); };
const run = (label, cmd) => {
  console.log(`\n▶ ${label}`);
  const r = spawnSync(cmd, { stdio: 'inherit', shell: true });
  if (r.status !== 0) fail(`${label} failed`);
};
/** A check that reports but does not stop the start: starting the app must not depend on a test that was already red. */
const advise = (label, cmd) => {
  console.log(`\n▶ ${label}`);
  const r = spawnSync(cmd, { stdio: 'inherit', shell: true });
  r.status === 0 ? ok(`${label} passed`) : warn(`${label} reported problems (see above); starting anyway`);
};

const e = process.env;
const provider = (e.LLM_PROVIDER || 'gemini').toLowerCase();
const geminiKey = e.GEMINI_API_KEY || e.GOOGLE_API_KEY || e.GOOGLE_GENAI_API_KEY;

// ---- 1. keys + live ping ----
async function ping(name, url, init) {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
    res.ok ? ok(`${name} key works`) : warn(`${name} responded ${res.status} — check the key`);
    return res.ok;
  } catch (err) { warn(`${name} unreachable: ${err.message}`); return false; }
}

function getLmsCmd() {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const webpackPath = `${localAppData}\\Programs\\LM Studio\\resources\\app\\.webpack\\lms.exe`;
    if (existsSync(webpackPath)) return `"${webpackPath}"`;
  }
  return 'lms';
}

const isOllamaUrl = (url) => /:11434(\/|$)/i.test(url || '');
const isColibriUrl = (url) => /:8000(\/|$)/i.test(url || '') || (e.CLASSIFY_SLM_PROVIDER || '').toLowerCase() === 'colibri';
const isLmsUrl = (url) => !isColibriUrl(url) && (/:1234(\/|$)/i.test(url || '') || !/:(\d+)(\/|$)/i.test(url || ''));
const pythonCmd =
  process.platform === 'win32' && existsSync('C:\\Python314\\python.exe')
    ? 'C:\\Python314\\python.exe'
    : spawnSync('python3 --version', { shell: true, stdio: 'ignore' }).status === 0
      ? 'python3'
      : 'python';
let ollamaProc;
let colibriProc;
let viteProc;
process.env.OLLAMA_NUM_PARALLEL = process.env.OLLAMA_NUM_PARALLEL || e.OLLAMA_NUM_PARALLEL || '2';

async function ensureLocalColibri() {
  const colibriBase = e.PRIMARY_SLM_BASE_URL || e.LOCAL_LLM_BASE_URL || 'http://localhost:8000/v1';
  const isLocalHost = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?/i.test(colibriBase);
  if (!isLocalHost) return true;

  let isUp = false;
  try {
    const res = await fetch(`${colibriBase.replace(/\/+$/, '')}/models`, { signal: AbortSignal.timeout(1500) });
    isUp = res.ok;
  } catch { }

  const colibriDir = path.resolve(e.COLIBRI_DIR || '../colibri');
  const serverPy = path.join(colibriDir, 'c', 'openai_server.py');
  const hasServerPy = existsSync(serverPy);

  const modelPath = e.COLIBRI_MODEL_PATH || 'D:\\models\\qwen3_coder_30b_colibri';
  const modelId = e.PRIMARY_SLM_MODEL || e.LOCAL_LLM_MODEL || 'qwen3-coder-30b-a3b-colibri';
  const kvSlots = e.SLM_PRIMARY_SLOTS || '1';
  const maxQueue = e.SLM_QUEUE_AGENT || '16';

  if (!isUp && hasServerPy) {
    console.log(`\n▶ Colibri server is not running. Starting via \`python c/openai_server.py\` (model=${modelId}, kv-slots=${kvSlots})...`);
    const colibriEnv = { ...process.env };
    // Default to CPU inference ('0') when unset so 30B+ models run in system RAM rather than overflowing integrated GPU shared VRAM
    if (e.COLI_VULKAN !== undefined && e.COLI_VULKAN !== '') colibriEnv.COLI_VULKAN = e.COLI_VULKAN;
    else if (!colibriEnv.COLI_VULKAN) colibriEnv.COLI_VULKAN = '0';

    colibriProc = spawn(pythonCmd, [
      serverPy,
      '--model', modelPath,
      '--model-id', modelId,
      '--port', '8000',
      '--kv-slots', String(kvSlots),
      '--max-queue', String(maxQueue),
    ], {
      cwd: colibriDir,
      stdio: 'inherit',
      env: colibriEnv,
    });

    for (let i = 0; i < 30 && !isUp; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const res = await fetch(`${colibriBase.replace(/\/+$/, '')}/models`, { signal: AbortSignal.timeout(1500) });
        isUp = res.ok;
      } catch { }
    }
  }

  if (isUp) {
    ok(`Colibri server ready at ${colibriBase} ("${modelId}", kv-slots: ${kvSlots})`);
  } else {
    warn(`Could not connect to Colibri server at ${colibriBase}.`);
  }
  return isUp;
}

async function ensureLocalOllama() {
  const ollamaBase = e.SECONDARY_SLM_BASE_URL || e.BACKUP_SLM_BASE_URL || (isOllamaUrl(e.LOCAL_LLM_BASE_URL) ? e.LOCAL_LLM_BASE_URL : 'http://localhost:11434/v1');
  const isLocalHost = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?/i.test(ollamaBase);

  let isUp = false;
  try {
    const res = await fetch(`${ollamaBase.replace(/\/+$/, '')}/models`, { signal: AbortSignal.timeout(1500) });
    isUp = res.ok;
  } catch { }

  const hasOllamaCli = spawnSync('ollama --version', { shell: true, stdio: 'ignore' }).status === 0;

  if (!isUp && isLocalHost && hasOllamaCli) {
    console.log(`\n▶ Ollama server is not running. Starting via \`ollama serve\` (OLLAMA_NUM_PARALLEL=${process.env.OLLAMA_NUM_PARALLEL})...`);
    ollamaProc = spawn('ollama serve', {
      shell: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        OLLAMA_NUM_PARALLEL: process.env.OLLAMA_NUM_PARALLEL,
        OLLAMA_NUM_THREADS: process.env.OLLAMA_NUM_THREADS || String(Math.max(2, Math.floor((os.cpus().length || 4) / 2))),
      },
    });
    for (let i = 0; i < 15 && !isUp; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const res = await fetch(`${ollamaBase.replace(/\/+$/, '')}/models`, { signal: AbortSignal.timeout(1500) });
        isUp = res.ok;
      } catch { }
    }
  }

  if (isUp) {
    let availableModels = [];
    try {
      const res = await fetch(`${ollamaBase.replace(/\/+$/, '')}/models`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const data = await res.json();
        availableModels = (data.data || []).map((m) => String(m.id || '').toLowerCase());
      }
    } catch { }

    const neededOllama = new Set();
    const secModel = e.SECONDARY_SLM_MODEL || e.BACKUP_SLM_MODEL;
    if (secModel && !/^(off|false|0|none)$/i.test(secModel)) {
      neededOllama.add(secModel);
    }
    if ((provider === 'local' || provider === 'ollama') && (isOllamaUrl(e.LOCAL_LLM_BASE_URL) || provider === 'ollama')) {
      neededOllama.add(e.LOCAL_LLM_MODEL || e.PRIMARY_SLM_MODEL || 'gemma4:12b');
    }
    const primModel = e.PRIMARY_SLM_MODEL || e.WORKER_SLM_MODEL;
    const primBase = e.PRIMARY_SLM_BASE_URL || e.WORKER_SLM_BASE_URL;
    if (primModel && isOllamaUrl(primBase)) {
      neededOllama.add(primModel);
    }

    for (const model of neededOllama) {
      const norm = model.toLowerCase().trim();
      const found = availableModels.some((m) => {
        const mBase = m.replace(/:latest$/, '');
        return m === norm || m === `${norm}:latest` || mBase === norm || norm.startsWith(mBase) || mBase.startsWith(norm);
      });
      if (found) {
        ok(`Ollama model "${model}" ready at ${ollamaBase} (parallel slots: ${process.env.OLLAMA_NUM_PARALLEL || '2'})`);
      } else {
        warn(`Ollama model "${model}" not found in \`ollama list\` (registered: ${availableModels.join(', ') || 'none'}). Run \`ollama pull ${model}\` (or \`ollama create ${model} -f <Modelfile>\`)`);
      }
    }
  }

  return isUp;
}

async function ensureLocalLms() {
  const localBase = e.PRIMARY_SLM_BASE_URL || e.WORKER_SLM_BASE_URL || e.LOCAL_LLM_BASE_URL || 'http://localhost:1234/v1';
  if (isOllamaUrl(localBase)) return true;
  const isLocalHost = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?/i.test(localBase);
  const lmsCmd = getLmsCmd();
  const lmsCli = isLocalHost && isLmsUrl(localBase) && spawnSync(`${lmsCmd} status`, { shell: true, stdio: 'ignore' }).status === 0;

  let isUp = false;
  try {
    const res = await fetch(`${localBase.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(1500) });
    isUp = res.ok;
  } catch { }

  const primaryModel = (e.PRIMARY_SLM_MODEL || e.LOCAL_LLM_MODEL || 'gemma4:12b').trim();

  // If pointing to Colibri or another OpenAI-compatible server on a non-default LMS port, just verify connection
  if (!isLmsUrl(localBase)) {
    if (isUp) {
      ok(`Local primary model server ready at ${localBase} ("${primaryModel}")`);
    } else {
      warn(`Local primary model server at ${localBase} is unreachable. Ensure your inference engine (e.g. colibri / openai_server.py) is running.`);
    }
    return isUp;
  }

  if (!isUp && lmsCli) {
    console.log('\n▶ LM Studio server is not running. Starting via `lms server start --cors`...');
    spawnSync(`${lmsCmd} server start --cors`, { shell: true, stdio: 'inherit' });
    for (let i = 0; i < 15 && !isUp; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      try {
        const res = await fetch(`${localBase.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(1500) });
        isUp = res.ok;
      } catch { }
    }
  }

  const needed = new Set();
  needed.add(primaryModel);

  if (lmsCli && needed.size > 0) {
    let loaded = [];
    try {
      const psRes = spawnSync(`${lmsCmd} ps --json`, { shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      if (psRes.status === 0 && psRes.stdout) loaded = JSON.parse(psRes.stdout);
    } catch { }

    // Eject any unneeded model from LM Studio so only configured model(s) are resident
    const normNeeded = Array.from(needed).map((m) => m.toLowerCase());
    for (const item of loaded) {
      const id = String(item.identifier ?? item.modelKey ?? '');
      const normId = id.toLowerCase();
      const isNeeded = normNeeded.some((m) => normId === m || normId.includes(m) || m.includes(normId));
      if (id && !isNeeded) {
        console.log(`\n▶ Unloading unneeded model "${id}" from LM Studio to keep only configured model resident...`);
        spawnSync(`${lmsCmd} unload "${id}"`, { shell: true, stdio: 'inherit' });
      }
    }

    const targetCtx = Number(process.env.LOCAL_LLM_CONTEXT_LENGTH || 32768);

    for (const model of needed) {
      const norm = model.toLowerCase().trim();
      const loadedItem = loaded.find((item) => {
        const id = String(item.identifier ?? '').toLowerCase();
        const key = String(item.modelKey ?? '').toLowerCase();
        const path = String(item.path ?? '').toLowerCase();
        return id === norm || id.startsWith(`${norm}:`) || key === norm || path.includes(norm);
      });

      if (loadedItem) {
        if (!loadedItem.contextLength || loadedItem.contextLength >= targetCtx) {
          ok(`Local model "${model}" already loaded in memory (context: ${loadedItem.contextLength ?? 'default'})`);
          continue;
        }
        console.log(`\n▶ Local model "${model}" is loaded with ${loadedItem.contextLength} tokens, reloading with ${targetCtx} tokens context...`);
        spawnSync(`${lmsCmd} unload "${model}"`, { shell: true, stdio: 'inherit' });
      }

      console.log(`\n▶ Auto-loading local model "${model}" into LM Studio with ${targetCtx} context length (lms load)...`);
      const loadRes = spawnSync(`${lmsCmd} load "${model}" -c ${targetCtx} -y`, { shell: true, stdio: 'inherit' });
      if (loadRes.status === 0) ok(`Local model "${model}" loaded and ready (${targetCtx} context tokens)`);
      else warn(`Failed to auto-load model "${model}" via lms CLI`);
    }
  }

  return isUp;
}

console.log(`LLM provider: ${provider}`);
if (geminiKey) await ping('Gemini', `https://generativelanguage.googleapis.com/v1beta/models?key=${geminiKey}`);
else warn('GEMINI_API_KEY not set');
if (e.DEEPSEEK_API_KEY) await ping('DeepSeek', `${e.DEEPSEEK_BASE_URL || 'https://api.deepseek.com'}/models`, { headers: { authorization: `Bearer ${e.DEEPSEEK_API_KEY}` } });
else warn('DEEPSEEK_API_KEY not set');

const primModel = e.PRIMARY_SLM_MODEL || e.WORKER_SLM_MODEL;
const primBase = e.PRIMARY_SLM_BASE_URL || e.WORKER_SLM_BASE_URL || 'http://localhost:1234/v1';
const secModel = e.SECONDARY_SLM_MODEL || e.BACKUP_SLM_MODEL;
const secBase = e.SECONDARY_SLM_BASE_URL || e.BACKUP_SLM_BASE_URL || 'http://localhost:11434/v1';

// Parallel Local SLM orchestration (Colibri / LM Studio Primary + Ollama Secondary running in parallel)
const localBootTasks = [];
if (isColibriUrl(primBase) || (provider === 'local' && isColibriUrl(e.LOCAL_LLM_BASE_URL))) {
  localBootTasks.push(ensureLocalColibri());
} else if (provider === 'local' || (primModel && !/^(off|false|0|none)$/i.test(primModel) && !isOllamaUrl(primBase))) {
  localBootTasks.push(ensureLocalLms());
}
if (provider === 'ollama' || (secModel && !/^(off|false|0|none)$/i.test(secModel)) || isOllamaUrl(primBase) || isOllamaUrl(secBase) || isOllamaUrl(e.LOCAL_LLM_BASE_URL)) {
  localBootTasks.push(ensureLocalOllama());
}
if (localBootTasks.length > 0) {
  await Promise.all(localBootTasks);
}

// Parallel pings for active endpoints
const pingTasks = [];

if (provider === 'local' || provider === 'ollama') {
  const localBase = e.LOCAL_LLM_BASE_URL || e.PRIMARY_SLM_BASE_URL || e.WORKER_SLM_BASE_URL || (provider === 'ollama' ? 'http://localhost:11434/v1' : 'http://localhost:1234/v1');
  const isOllama = isOllamaUrl(localBase) || provider === 'ollama';
  const isColibri = isColibriUrl(localBase);
  const label = isColibri ? 'Primary Local (Colibri)' : isOllama ? 'Primary Local (Ollama)' : 'Primary Local (LM Studio)';
  pingTasks.push(
    ping(label, `${localBase}/models`).then((isOk) => {
      if (!isOk) fail(`LLM_PROVIDER=${provider} but nothing answers at ${localBase} (start the ${isColibri ? 'Colibri' : isOllama ? 'Ollama' : 'LM Studio'} server)`);
    })
  );
}

if (primModel && !/^(off|false|0|none)$/i.test(primModel) && provider !== 'local') {
  pingTasks.push(ping(`Primary SLM (${primModel})`, `${primBase.replace(/\/+$/, '')}/models`));
}

if (secModel && !/^(off|false|0|none)$/i.test(secModel)) {
  pingTasks.push(ping(`Secondary SLM (${secModel})`, `${secBase.replace(/\/+$/, '')}/models`));
}

if (pingTasks.length > 0) {
  await Promise.all(pingTasks);
}

if (provider === 'gemini' && !geminiKey) fail('LLM_PROVIDER=gemini but no Gemini key');
if (provider === 'deepseek' && !e.DEEPSEEK_API_KEY) fail('LLM_PROVIDER=deepseek but no DEEPSEEK_API_KEY');
e.ANTHROPIC_API_KEY ? ok('ANTHROPIC_API_KEY set (real Claude Code delegation)') : warn('ANTHROPIC_API_KEY not set — Claude Code delegation is mocked');

// ---- 2-4. checks ----
if (!hasFlag('--skip-checks')) {
  advise('Typecheck', 'pnpm exec tsc --noEmit');
  if (hasFlag('--check')) run('Tests', 'pnpm exec vitest run');
}

// ---- graphify MCP ----
const gfy = spawnSync(`${pythonCmd} -c "import mcp, graphify"`, { shell: true, stdio: 'ignore' });
gfy.status === 0 ? ok('graphify MCP dependencies installed') : warn('graphify MCP needs: pip install "graphifyy[mcp]"');

// ---- NeMo Parakeet model (voice STT, src/core/voice/sherpa.ts + local_stt_ws.ts): warn once if missing ----
function voiceEnabled() {
  return !/^(0|off|false|no|disabled?)$/i.test(e.PIPELINE_VOICE?.trim() ?? '') && !/^(0|off|false|no|none|disabled?)$/i.test(e.PIPELINE_VOICE_STT?.trim() ?? '');
}
if (voiceEnabled() && ['sherpa-nemo', 'auto', 'ws'].includes((e.PIPELINE_VOICE_STT || 'auto').trim().toLowerCase())) {
  const dir = e.PIPELINE_VOICE_STT_MODEL_DIR?.trim();
  if (dir && existsSync(dir) && existsSync(`${dir}/tokens.txt`)) ok('NeMo Parakeet model found for voice STT');
  else warn(`No NeMo Parakeet model folder set (PIPELINE_VOICE_STT_MODEL_DIR) - there is no auto-download: fetch one by hand, e.g. huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8, and point PIPELINE_VOICE_STT_MODEL_DIR at it${process.platform === 'win32' ? ' (voice STT falls back to Windows speech until then)' : ''}`);
}

// ---- 6. API server (runs the real pipeline with the live LLM; the UI talks to it via /api) ----
if (hasFlag('--no-ui')) { ok('Done.'); process.exit(0); }
const apiPort = e.SERVER_PORT || '8787';
let lastHealthReport = null;
const apiHealthy = async () => {
  try {
    const res = await fetch(`http://127.0.0.1:${apiPort}/api/health`, { headers: apiHeaders(), signal: AbortSignal.timeout(2000) });
    if (res.ok) return true;
    if (res.status !== lastHealthReport) {
      lastHealthReport = res.status;
      warn(`API server /api/health returned HTTP ${res.status}`);
    }
    return false;
  } catch {
    return false;
  }
};
let apiProc;
let apiExited = false;
let apiExitCode = null;
let shuttingDown = false;

// True when some configured local model is served by LM Studio (default port 1234). Colibri, Ollama or any other
// OpenAI-compatible server on its own port is not LM Studio's to unload or stop.
const usesLms = () => {
  const bases = [e.PRIMARY_SLM_BASE_URL, e.WORKER_SLM_BASE_URL, provider === 'local' ? e.LOCAL_LLM_BASE_URL : undefined].filter(Boolean);
  if (bases.length === 0) bases.push('http://localhost:1234/v1');
  return bases.some((b) => !isOllamaUrl(b) && isLmsUrl(b));
};

let lmsCleanedUp = false;
const stopLms = () => {
  if (lmsCleanedUp) return;
  lmsCleanedUp = true;
  if ((provider === 'local' || e.PRIMARY_SLM_MODEL || e.WORKER_SLM_MODEL) && usesLms()) {
    const lmsCmd = getLmsCmd();
    try {
      console.log('\n▶ Ejecting local models from LM Studio (lms unload --all)...');
      spawnSync(`${lmsCmd} unload --all`, { shell: true, stdio: 'inherit' });
    } catch { }
    try {
      console.log('▶ Stopping LM Studio local server (lms server stop)...');
      spawnSync(`${lmsCmd} server stop`, { shell: true, stdio: 'inherit' });
    } catch { }
  }
};

let ollamaCleanedUp = false;
const stopOllama = () => {
  if (ollamaCleanedUp) return;
  ollamaCleanedUp = true;
  if (!ollamaProc?.pid) return;
  try {
    if (process.platform === 'win32') spawnSync(`taskkill /pid ${ollamaProc.pid} /T /F`, { shell: true, stdio: 'ignore' });
    else ollamaProc.kill();
  } catch { }
};

const stopApi = () => {
  if (!apiProc?.pid) return;
  if (process.platform === 'win32') spawnSync(`taskkill /pid ${apiProc.pid} /T /F`, { shell: true, stdio: 'ignore' });
  else apiProc.kill();
};

let colibriCleanedUp = false;
const stopColibri = () => {
  if (colibriCleanedUp) return;
  colibriCleanedUp = true;
  if (!colibriProc?.pid) return;
  try {
    if (process.platform === 'win32') spawnSync(`taskkill /pid ${colibriProc.pid} /T /F`, { shell: true, stdio: 'ignore' });
    else colibriProc.kill();
  } catch { }
};

const stopVite = () => {
  if (!viteProc?.pid) return;
  try {
    if (process.platform === 'win32') spawnSync(`taskkill /pid ${viteProc.pid} /T /F`, { shell: true, stdio: 'ignore' });
    else viteProc.kill();
  } catch { }
};

const cleanupAndExit = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  stopVite();
  stopApi();
  stopLms();
  stopOllama();
  stopColibri();
  process.exit(0);
};

process.on('SIGINT', cleanupAndExit);
process.on('SIGTERM', cleanupAndExit);
process.on('exit', () => {
  stopVite();
  stopApi();
  stopLms();
  stopOllama();
  stopColibri();
});

let crashCount = 0;
let lastCrashTime = 0;
let lastDepRepairTime = 0;
const MAX_RAPID_CRASHES = 5;
const CRASH_WINDOW_MS = 30000;
const DEP_REPAIR_COOLDOWN_MS = 5 * 60 * 1000;
const INSTALL_LOCK_PATH = path.join('.pipeline', 'pnpm-install.lock');
const CRITICAL_DEPS = ['jose', 'tsx', 'better-sqlite3', 'vite', '@vitejs/plugin-react'];

function missingCriticalDeps() {
  return CRITICAL_DEPS.filter((pkg) => !existsSync(path.join('node_modules', ...pkg.split('/'))));
}

function tryRepairMissingDeps() {
  const missing = missingCriticalDeps();
  if (missing.length === 0) return false;
  const now = Date.now();
  if (now - lastDepRepairTime < DEP_REPAIR_COOLDOWN_MS) return false;
  lastDepRepairTime = now;
  console.warn(`\n⚠ Missing critical node_modules packages (${missing.join(', ')}). Running pnpm install to repair...`);
  try {
    mkdirSync('.pipeline', { recursive: true });
    writeFileSync(INSTALL_LOCK_PATH, String(process.pid));
    try {
      execSync('pnpm install --frozen-lockfile', { stdio: 'inherit', env: { ...process.env, CI: 'true' } });
    } catch {
      execSync('pnpm install', { stdio: 'inherit', env: { ...process.env, CI: 'true' } });
    }
    return missingCriticalDeps().length === 0;
  } catch (err) {
    console.error(`✖ Dependency self-repair failed: ${err?.message ?? err}`);
    return false;
  } finally {
    try {
      rmSync(INSTALL_LOCK_PATH, { force: true });
    } catch {}
  }
}

function spawnApiServerWhenReady(waitAttempt = 0) {
  if (shuttingDown) return;
  if (existsSync(INSTALL_LOCK_PATH) && waitAttempt < 120) {
    if (waitAttempt === 0) {
      console.log('⏳ Waiting for pnpm install to finish before respawning API server...');
    }
    setTimeout(() => spawnApiServerWhenReady(waitAttempt + 1), 1000);
    return;
  }
  if (missingCriticalDeps().length > 0) {
    tryRepairMissingDeps();
  }
  spawnApiServer();
}

function spawnApiServer() {
  apiExited = false;
  apiExitCode = null;
  apiProc = spawn(`pnpm exec tsx ${hasFlag('--watch') ? 'watch ' : ''}src/server/index.ts`, { shell: true, stdio: 'inherit', env: process.env });
  apiProc.on('exit', (code, signal) => {
    apiExited = true;
    apiExitCode = code;
    if (shuttingDown) return;

    // 1. Clean exit code 0: Autonomous self-upgrade reload
    if (code === 0) {
      console.log('\n↻ API server exited cleanly (self-upgrade reload). Rebooting API server with updated engine code...');
      crashCount = 0;
      setTimeout(() => {
        if (!shuttingDown) spawnApiServerWhenReady();
      }, 1000);
      return;
    }

    // 1b. Deliberate stop via SIGTERM / SIGINT (including POSIX 143/130 through `shell: true`, e.g. colab:update restart):
    // respawn cleanly without recording a crash
    if (signal === 'SIGTERM' || signal === 'SIGINT' || code === 143 || code === 130) {
      console.log(`\n↻ API server stopped by ${signal ?? (code === 143 ? 'SIGTERM (143)' : 'SIGINT (130)')}. Respawning API server...`);
      crashCount = 0;
      setTimeout(() => {
        if (!shuttingDown) spawnApiServerWhenReady();
      }, 1000);
      return;
    }

    // 2. Fatal crash (non-zero exit or fatal signal): Auto-restart with crash-loop protection
    const now = Date.now();
    if (now - lastCrashTime > CRASH_WINDOW_MS) {
      crashCount = 0;
    }
    crashCount++;
    lastCrashTime = now;

    try {
      const crashFile = resolveCrashFile();
      const crashDir = path.dirname(crashFile);
      if (existsSync(crashDir)) {
        writeFileSync(crashFile, JSON.stringify({ exitCode: code, signal: signal ?? null, timestamp: now, crashCount }, null, 2));
      }
    } catch { }

    const oomHint = signal === 'SIGKILL' || code === 137 ? ' [likely OOM killer or SIGKILL]' : '';
    console.error(`\n⚠ API server crashed with exit code ${code}${signal ? ` (signal ${signal})` : ''}${oomHint} (crash ${crashCount}/${MAX_RAPID_CRASHES}).`);

    if (missingCriticalDeps().length > 0 && tryRepairMissingDeps()) {
      console.log('✓ Critical node_modules repaired; resetting crash counter and respawning API server.');
      crashCount = 0;
    }

    if (crashCount >= MAX_RAPID_CRASHES) {
      console.error(`✖ API server crashed ${crashCount} times within ${CRASH_WINDOW_MS / 1000}s. Halting automatic restart to prevent an infinite crash loop.`);
      return;
    }

    const backoffDelayMs = Math.min(1000 * Math.pow(2, crashCount - 1), 10000);
    console.log(`↻ Auto-recovering: Respawning API server in ${backoffDelayMs / 1000}s...`);
    setTimeout(() => {
      if (!shuttingDown) {
        console.log('▶ Respawning API server...');
        spawnApiServerWhenReady();
      }
    }, backoffDelayMs);
  });
}

if (await apiHealthy()) ok(`API server already running on :${apiPort}`);
else {
  console.log('\n▶ Starting API server (live LLM backend)...');
  // No file watching by default: agents may be connected to this very repository, and an edit they make to the server's
  // own source would restart it and lose the run that made it. Pass --watch to reload on edits while developing.
  spawnApiServer();
  let up = false;
  const maxWaitSec = Number(process.env.API_STARTUP_TIMEOUT_SEC || 240);
  for (let i = 0; i < maxWaitSec && !up; i++) {
    if (crashCount >= MAX_RAPID_CRASHES) fail(`API server repeatedly crashed on startup — run \`pnpm run server\` to debug`);
    await new Promise((r) => setTimeout(r, 1000));
    up = await apiHealthy();
    if (!up && (i + 1) % 10 === 0) {
      console.log(`  ... waiting for API server initialization (${i + 1}s / ${maxWaitSec}s)`);
    }
  }
  up ? ok(`API server running on :${apiPort}`) : fail('API server did not start in time — run `pnpm run server` to see the error');
}

// ---- 7. UI ----
const uiPort = e.PIPELINE_UI_PORT?.trim() || '5173';
console.log(`\n▶ UI dev server → http://localhost:${uiPort}  (Ctrl+C to stop)`);
viteProc = spawn('pnpm exec vite', { stdio: 'inherit', shell: true });
viteProc.on('exit', (c) => {
  if (!shuttingDown) process.exit(c ?? 0);
});
