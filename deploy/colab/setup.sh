#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Google Colab Setup for agent_pipline
# Installs Node.js 22, pnpm, Ollama, cloudflared, optional sherpa-onnx voice
# models, pulls GPU-sized SLMs, and writes a ready-to-run .env.
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

INSTALL_VOICE_MODELS="${INSTALL_VOICE_MODELS:-1}"
OVERWRITE_ENV="${OVERWRITE_ENV:-0}"
GEMINI_API_KEY="${GEMINI_API_KEY:-}"

echo "▶ Repo root: ${REPO_ROOT}"

# 1. System packages
if command -v apt-get >/dev/null 2>&1; then
  SUDO=""
  if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then
    SUDO="sudo"
  fi
  ${SUDO} apt-get update -qq
  ${SUDO} apt-get install -y -qq zstd build-essential cmake git curl unzip >/dev/null
fi

# 2. Node.js 22 & pnpm 10.32.1
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
  if [ "${NODE_MAJOR:-0}" -ge 22 ]; then
    NEED_NODE=0
  fi
fi
if [ "${NEED_NODE}" -eq 1 ]; then
  echo "▶ Installing Node.js 22..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | ${SUDO:-} bash -
  ${SUDO:-} apt-get install -y -qq nodejs >/dev/null
fi

if ! command -v pnpm >/dev/null 2>&1 || [ "$(pnpm -v)" != "10.32.1" ]; then
  echo "▶ Installing pnpm@10.32.1..."
  npm install -g pnpm@10.32.1
fi

# 3. Ollama
if ! command -v ollama >/dev/null 2>&1; then
  echo "▶ Installing Ollama..."
  curl -fsSL https://ollama.com/install.sh | sh
fi

# 4. Cloudflare Tunnel (cloudflared)
if ! command -v cloudflared >/dev/null 2>&1; then
  echo "▶ Installing cloudflared..."
  TMP_DEB="/tmp/cloudflared-linux-amd64.deb"
  curl -fsSL -o "${TMP_DEB}" https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
  ${SUDO:-} dpkg -i "${TMP_DEB}"
  rm -f "${TMP_DEB}"
fi

# 5. Node dependencies & Graphify MCP
echo "▶ Installing workspace dependencies with pnpm..."
pnpm install

if command -v pip >/dev/null 2>&1 || command -v pip3 >/dev/null 2>&1; then
  echo "▶ Installing graphify[mcp] for AST code graph tools..."
  (pip install -q "graphifyy[mcp]" 2>/dev/null || pip3 install -q "graphifyy[mcp]" 2>/dev/null || true)
fi

if [ ! -f "${REPO_ROOT}/graphify-out/graph.json" ]; then
  echo "▶ Building initial Graphify code graph..."
  if command -v python3 >/dev/null 2>&1 && python3 -c "import graphify" >/dev/null 2>&1; then
    python3 -m graphify extract src --code-only || true
  elif command -v graphify >/dev/null 2>&1; then
    graphify extract src --code-only || graphify update . || true
  fi
  if [ -f "${REPO_ROOT}/graphify-out/graph.json" ]; then
    echo "✔ Built graphify-out/graph.json"
  else
    echo "⚠ graphify-out/graph.json was not created; run pnpm graphify:extract to inspect."
  fi
fi

# 6. Optional voice models (NeMo Parakeet STT + Piper TTS)
STT_DIR="${REPO_ROOT}/models/stt"
TTS_DIR="${REPO_ROOT}/models/tts"
if [ "${INSTALL_VOICE_MODELS}" = "1" ]; then
  mkdir -p "${STT_DIR}" "${TTS_DIR}"
  if [ ! -f "${STT_DIR}/tokens.txt" ]; then
    echo "▶ Downloading NeMo Parakeet STT model..."
    curl -fsSL -o /tmp/parakeet.tar.bz2 https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2
    tar -xjf /tmp/parakeet.tar.bz2 -C "${STT_DIR}" --strip-components=1
    rm -f /tmp/parakeet.tar.bz2
  fi
  if [ ! -f "${TTS_DIR}/tokens.txt" ]; then
    echo "▶ Downloading Piper TTS voice..."
    curl -fsSL -o /tmp/piper.tar.bz2 https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-en_US-amy-medium.tar.bz2
    tar -xjf /tmp/piper.tar.bz2 -C "${TTS_DIR}" --strip-components=1
    rm -f /tmp/piper.tar.bz2
  fi
fi

# 7. Start Ollama server if not already listening on :11434
if ! curl -fsS --max-time 2 http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
  echo "▶ Starting Ollama server..."
  OLLAMA_LOG="/content/ollama.log"
  [ -d /content ] || OLLAMA_LOG="${REPO_ROOT}/logs/ollama.log"
  mkdir -p "$(dirname "${OLLAMA_LOG}")"
  CUDA_VISIBLE_DEVICES="${CUDA_VISIBLE_DEVICES:-0}" \
  OLLAMA_NUM_PARALLEL="${OLLAMA_NUM_PARALLEL:-1}" \
  OLLAMA_MAX_LOADED_MODELS="${OLLAMA_MAX_LOADED_MODELS:-2}" \
  OLLAMA_CONTEXT_LENGTH="${OLLAMA_CONTEXT_LENGTH:-16384}" \
  OLLAMA_KV_CACHE_TYPE="${OLLAMA_KV_CACHE_TYPE:-q8_0}" \
  OLLAMA_KEEP_ALIVE="${OLLAMA_KEEP_ALIVE:--1}" \
  OLLAMA_FLASH_ATTENTION="${OLLAMA_FLASH_ATTENTION:-1}" \
  OLLAMA_DEBUG="${OLLAMA_DEBUG:-WARN}" \
  nohup ollama serve > "${OLLAMA_LOG}" 2>&1 &
  for _ in $(seq 1 20); do
    if curl -fsS --max-time 2 http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
fi

# 8. Select SLMs (default: gemma4:12b + qwen3:8b) and pull them
VRAM_MB=0
if command -v nvidia-smi >/dev/null 2>&1; then
  VRAM_MB="$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | head -n 1 | tr -dc '0-9' || echo 0)"
fi
VRAM_MB="${VRAM_MB:-0}"

PRIMARY_SLM_MODEL="${PRIMARY_SLM_MODEL:-gemma4:12b}"
SECONDARY_SLM_MODEL="${SECONDARY_SLM_MODEL:-qwen3:8b}"

echo "▶ GPU VRAM detected: ${VRAM_MB} MiB -> Primary SLM: ${PRIMARY_SLM_MODEL}, Secondary SLM: ${SECONDARY_SLM_MODEL}"
ollama pull "${SECONDARY_SLM_MODEL}"
ollama pull "${PRIMARY_SLM_MODEL}"

echo "▶ Pre-loading ${SECONDARY_SLM_MODEL} and ${PRIMARY_SLM_MODEL} into GPU VRAM (1-token think:false warm-up)..."
curl -fsS --max-time 180 http://127.0.0.1:11434/api/chat \
  -H 'Content-Type: application/json' \
  -d "{\"model\":\"${SECONDARY_SLM_MODEL}\",\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"think\":false,\"stream\":false,\"keep_alive\":-1,\"options\":{\"num_predict\":1,\"temperature\":0}}" >/dev/null || true
curl -fsS --max-time 180 http://127.0.0.1:11434/api/chat \
  -H 'Content-Type: application/json' \
  -d "{\"model\":\"${PRIMARY_SLM_MODEL}\",\"messages\":[{\"role\":\"user\",\"content\":\"ok\"}],\"think\":false,\"stream\":false,\"keep_alive\":-1,\"options\":{\"num_predict\":1,\"temperature\":0}}" >/dev/null || true

# 9. Write .env
if [ -f "${REPO_ROOT}/.env" ] && [ "${OVERWRITE_ENV}" != "1" ]; then
  echo "▶ .env already exists (set OVERWRITE_ENV=1 to regenerate)."
else
  if [ -n "${GEMINI_API_KEY}" ]; then
    LLM_PROVIDER_VAL="gemini"
  else
    LLM_PROVIDER_VAL="local"
  fi

  cat <<EOF > "${REPO_ROOT}/.env"
# --- Provider ---
LLM_PROVIDER=${LLM_PROVIDER_VAL}
GEMINI_API_KEY=${GEMINI_API_KEY}
LOCAL_LLM_BASE_URL=http://127.0.0.1:11434/v1
LOCAL_LLM_MODEL=${PRIMARY_SLM_MODEL}
LOCAL_LLM_CONTEXT_LENGTH=16384
PIPELINE_WORKSPACE=${REPO_ROOT}
PIPELINE_ALLOWED_ROOTS=${REPO_ROOT}
GODLION_ALLOWED_ROOTS=${REPO_ROOT}
SOFTWARE_ENGINEERING_ALLOWED_ROOTS=${REPO_ROOT}
IMPROVER_ALLOWED_ROOTS=${REPO_ROOT}
PIPELINE_GRAPH_LIVE_REFRESH=1
PIPELINE_SELF_IMPROVEMENT=0
PIPELINE_AUTO_HEAL=0
PIPELINE_IDLE_AUTO_EXECUTE=0

# --- GPU ---
CUDA_VISIBLE_DEVICES=0

# --- Primary Local SLM ---
PRIMARY_SLM_MODEL=${PRIMARY_SLM_MODEL}
PRIMARY_SLM_BASE_URL=http://127.0.0.1:11434/v1
PRIMARY_SLM_TIMEOUT_MS=60000
PRIMARY_SLM_FIRST_TOKEN_MS=90000
PRIMARY_SLM_STALL_MS=45000
SLM_PRIMARY_SLOTS=1

# --- Secondary Local SLM ---
SECONDARY_SLM_MODEL=${SECONDARY_SLM_MODEL}
SECONDARY_SLM_BASE_URL=http://127.0.0.1:11434/v1
SECONDARY_SLM_TIMEOUT_MS=30000
INTENT_CLASSIFIER_TIMEOUT_MS=15000
SLM_SECONDARY_SLOTS=2
OLLAMA_NUM_PARALLEL=2
OLLAMA_MAX_LOADED_MODELS=2
OLLAMA_CONTEXT_LENGTH=16384
OLLAMA_KV_CACHE_TYPE=q8_0
OLLAMA_DEBUG=WARN

# --- Brain & Voice GPU Tuning ---
VOICE_SLM_PROVIDER=primary
CLASSIFY_SLM_PROVIDER=secondary
PIPELINE_CHAT_THINKING=auto
PIPELINE_CHAT_BASE_CHARS=8000
PIPELINE_CHAT_CONTEXT_CHARS=20000
PIPELINE_CHAT_FOCUS_CHARS=4000
PIPELINE_CHAT_CONTEXT_CHARS_VOICE=4000
PIPELINE_CHAT_MAX_TOKENS=1500
PIPELINE_VOICE_MAX_TOKENS=260
VOICE_SPOKEN_CHARS=450
VOICE_BARGE_CONFIRM_MS=850
PIPELINE_MAX_READ_CHARS=24000
PIPELINE_RATE_LIMIT=on
PIPELINE_RATE_LIMIT_MAX=600
PIPELINE_RATE_LIMIT_WINDOW=60

# --- Voice STT (NeMo Parakeet) & TTS (Piper) ---
PIPELINE_VOICE=${INSTALL_VOICE_MODELS}
PIPELINE_VOICE_STT=sherpa-nemo
PIPELINE_VOICE_STT_MODEL_DIR=${STT_DIR}
PIPELINE_VOICE_TTS=sherpa-piper
PIPELINE_VOICE_TTS_MODEL_DIR=${TTS_DIR}
PIPELINE_VOICE_ONNX_PROVIDER=cpu
PIPELINE_VOICE_ONNX_THREADS=4

# --- Git / PR Identity (kept separate from repo owner) ---
PIPELINE_GIT_AUTHOR_NAME=synthetic-brain
PIPELINE_GIT_AUTHOR_EMAIL=synthetic-brain@users.noreply.github.com

# --- Colab / Remote Web Access ---
# Keep Vite on loopback so its /api proxy injects x-pipeline-token; cloudflared & Colab iframes connect to 127.0.0.1
PIPELINE_UI_HOST=127.0.0.1
PIPELINE_UI_PORT=5173
PIPELINE_ALLOWED_HOSTS=*
PIPELINE_API_AUTH=on
EOF
  echo "✔ Wrote ${REPO_ROOT}/.env (LLM_PROVIDER=${LLM_PROVIDER_VAL})"
fi

if [ -z "$(git config --global user.name 2>/dev/null || true)" ]; then
  git config --global user.name "synthetic-brain"
fi
if [ -z "$(git config --global user.email 2>/dev/null || true)" ]; then
  git config --global user.email "synthetic-brain@users.noreply.github.com"
fi
if [ -z "$(git config --local user.name 2>/dev/null || true)" ]; then
  git config --local user.name "synthetic-brain"
fi
if [ -z "$(git config --local user.email 2>/dev/null || true)" ]; then
  git config --local user.email "synthetic-brain@users.noreply.github.com"
fi
git config push.autoSetupRemote true
bash "${SCRIPT_DIR}/setup_github_ssh.sh" --restore-only || true

echo "✔ Colab setup complete. Run: python3 deploy/colab/start.py --tunnel"
