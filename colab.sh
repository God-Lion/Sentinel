#!/usr/bin/env bash
# ==============================================================================
# Google Colab CLI Launcher for agent_pipline (GPU-enabled, CLI-managed)
#
# Replaces the old notebook copy-paste playbook with a runnable Bash script
# synced to agent_pipline_colab.md. Sessions created via `colab new` are
# tracked locally in ~/.config/colab-cli/sessions.json so they never show
# `[?]` in `colab sessions`.
#
# Requirements (Linux, macOS, or Windows WSL2):
#   uv tool install google-colab-cli   (or: pip install google-colab-cli)
#
# Usage:
#   ./colab.sh up [--session NAME] [--gpu L4|A100|G4|T4|H100] [--high-mem]
#   ./colab.sh new [options]        # Provision GPU session only
#   ./colab.sh setup [options]      # Clone/pull repo, auto-detect VRAM, run setup.sh
#   ./colab.sh start [options]      # Launch start.py --tunnel + cloudflared UI link
#   ./colab.sh status [options]     # colab sessions/status + health, logs, ollama, GPU
#   ./colab.sh ssh [options]        # Open interactive CLI SSH shell in /content/agent_pipline
#   ./colab.sh logs [options]       # Tail pipeline, ollama, and cloudflared logs
#   ./colab.sh switch-models [opts] # Re-run setup.sh with OVERWRITE_ENV=1 + model overrides
#   ./colab.sh colibri [options]    # Clone JustVugg/colibri and build CUDA qwen36
#   ./colab.sh stop [options]       # Terminate the Colab session and release the GPU
# ==============================================================================
set -euo pipefail

CMD="${1:-help}"
if [[ $# -gt 0 ]]; then
  shift
fi

SESSION="${SESSION:-agent-pipline}"
GPU="${GPU:-L4}"
HIGH_MEM="${HIGH_MEM:-0}"
GPU_PROFILE="${GPU_PROFILE:-AUTO}"
PRIMARY_SLM_MODEL="${PRIMARY_SLM_MODEL:-}"
SECONDARY_SLM_MODEL="${SECONDARY_SLM_MODEL:-}"
OLLAMA_CONTEXT_LENGTH="${OLLAMA_CONTEXT_LENGTH:-}"
OLLAMA_KV_CACHE_TYPE="${OLLAMA_KV_CACHE_TYPE:-q8_0}"
OLLAMA_FLASH_ATTENTION="${OLLAMA_FLASH_ATTENTION:-1}"
OLLAMA_NUM_PARALLEL="${OLLAMA_NUM_PARALLEL:-}"
OLLAMA_MAX_LOADED_MODELS="${OLLAMA_MAX_LOADED_MODELS:-2}"
OLLAMA_KEEP_ALIVE="${OLLAMA_KEEP_ALIVE:--1}"
OVERWRITE_ENV="${OVERWRITE_ENV:-1}"
INSTALL_VOICE_MODELS="${INSTALL_VOICE_MODELS:-}"
GEMINI_API_KEY="${GEMINI_API_KEY:-}"
PRUNE_SMALL_MODELS="${PRUNE_SMALL_MODELS:-0}"
REPO_DIR="${REPO_DIR:-/content/agent_pipline}"
UI_PORT="${UI_PORT:-5173}"
API_PORT="${API_PORT:-8787}"
LOCAL_VM="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    -s|--session) SESSION="$2"; shift 2 ;;
    --gpu)        GPU="$2"; shift 2 ;;
    --high-mem)   HIGH_MEM="1"; shift ;;
    --profile)    GPU_PROFILE="$2"; shift 2 ;;
    --local-vm)   LOCAL_VM="1"; shift ;;
    -h|--help)    CMD="help"; shift ;;
    *)            echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

if [[ "$LOCAL_VM" == "0" && -d /content && ! -x "$(command -v colab || true)" ]]; then
  LOCAL_VM="1"
fi

require_colab_cli() {
  if ! command -v colab >/dev/null 2>&1; then
    echo "Error: 'colab' CLI not found. Install via: uv tool install google-colab-cli" >&2
    exit 1
  fi
}

session_exists() {
  colab status -s "$SESSION" >/dev/null 2>&1
}

run_remote_bash() {
  local script="$1"
  if [[ "$LOCAL_VM" == "1" ]]; then
    bash -lc "$script"
  else
    require_colab_cli
    colab ssh -s "$SESSION" -- bash -s <<<"$script"
  fi
}

remote_env_exports() {
  printf 'export GPU_PROFILE=%q\n' "$GPU_PROFILE"
  printf 'export PRIMARY_SLM_MODEL=%q\n' "$PRIMARY_SLM_MODEL"
  printf 'export SECONDARY_SLM_MODEL=%q\n' "$SECONDARY_SLM_MODEL"
  printf 'export OLLAMA_CONTEXT_LENGTH=%q\n' "$OLLAMA_CONTEXT_LENGTH"
  printf 'export OLLAMA_KV_CACHE_TYPE=%q\n' "$OLLAMA_KV_CACHE_TYPE"
  printf 'export OLLAMA_FLASH_ATTENTION=%q\n' "$OLLAMA_FLASH_ATTENTION"
  printf 'export OLLAMA_NUM_PARALLEL=%q\n' "$OLLAMA_NUM_PARALLEL"
  printf 'export OLLAMA_MAX_LOADED_MODELS=%q\n' "$OLLAMA_MAX_LOADED_MODELS"
  printf 'export OLLAMA_KEEP_ALIVE=%q\n' "$OLLAMA_KEEP_ALIVE"
  printf 'export OVERWRITE_ENV=%q\n' "$OVERWRITE_ENV"
  printf 'export INSTALL_VOICE_MODELS=%q\n' "$INSTALL_VOICE_MODELS"
  printf 'export GEMINI_API_KEY=%q\n' "$GEMINI_API_KEY"
  printf 'export PRUNE_SMALL_MODELS=%q\n' "$PRUNE_SMALL_MODELS"
  printf 'export REPO_DIR=%q\n' "$REPO_DIR"
  printf 'export UI_PORT=%q\n' "$UI_PORT"
  printf 'export API_PORT=%q\n' "$API_PORT"
}

cmd_new() {
  require_colab_cli
  if session_exists; then
    echo "Colab CLI session '$SESSION' already exists."
    colab status -s "$SESSION"
    return 0
  fi
  local gpu_upper
  gpu_upper="$(printf '%s' "$GPU" | tr '[:lower:]' '[:upper:]')"
  case "$gpu_upper" in
    T4|L4|G4|A100|H100) ;;
    *) echo "Error: Unsupported GPU '$GPU'. Choose: T4, L4, G4, A100, H100" >&2; exit 1 ;;
  esac
  local args=(new -s "$SESSION" --gpu "$gpu_upper")
  [[ "$HIGH_MEM" == "1" ]] && args+=(--high-mem)
  echo "Provisioning CLI-managed Colab session '$SESSION' with GPU=$gpu_upper..."
  colab "${args[@]}"
  colab sessions
}

cmd_setup() {
  local env_block
  env_block="$(remote_env_exports)"
  run_remote_bash "set -euo pipefail
$env_block

detect_vram_gb() {
  if command -v nvidia-smi >/dev/null 2>&1; then
    local mb
    mb=\$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -n1 | tr -d '[:space:]')
    [[ -n \"\$mb\" ]] && awk \"BEGIN { printf \\\"%.1f\\\", \$mb / 1024.0 }\" && return 0
  fi
  echo \"0.0\"
}

VRAM_GB=\$(detect_vram_gb)
PROFILE=\"\$GPU_PROFILE\"
if [[ \"\$PROFILE\" == \"AUTO\" ]]; then
  if awk \"BEGIN { exit !(\$VRAM_GB >= 70.0) }\"; then
    PROFILE=\"A100_80G\"
  elif awk \"BEGIN { exit !(\$VRAM_GB >= 35.0) }\"; then
    PROFILE=\"A100_G4\"
  else
    PROFILE=\"L4\"
  fi
fi

if [[ \"\$PROFILE\" == \"A100_80G\" ]]; then
  # Option C: Heavy primary coder/deliberation + fast parallel secondary + generous KV cache headroom
  PRIMARY_SLM_MODEL=\"\${PRIMARY_SLM_MODEL:-gemma4:12b-it-q8_0}\"
  SECONDARY_SLM_MODEL=\"\${SECONDARY_SLM_MODEL:-qwen3:8b-q8_0}\"
  OLLAMA_CONTEXT_LENGTH=\"\${OLLAMA_CONTEXT_LENGTH:-65536}\"
  OLLAMA_NUM_PARALLEL=\"\${OLLAMA_NUM_PARALLEL:-4}\"
elif [[ \"\$PROFILE\" == \"A100_G4\" ]]; then
  PRIMARY_SLM_MODEL=\"\${PRIMARY_SLM_MODEL:-gemma4:12b-it-q8_0}\"
  SECONDARY_SLM_MODEL=\"\${SECONDARY_SLM_MODEL:-qwen3:8b-q8_0}\"
  OLLAMA_CONTEXT_LENGTH=\"\${OLLAMA_CONTEXT_LENGTH:-32768}\"
  OLLAMA_NUM_PARALLEL=\"\${OLLAMA_NUM_PARALLEL:-2}\"
else
  PRIMARY_SLM_MODEL=\"\${PRIMARY_SLM_MODEL:-gemma4:12b}\"
  SECONDARY_SLM_MODEL=\"\${SECONDARY_SLM_MODEL:-qwen3:8b}\"
  OLLAMA_CONTEXT_LENGTH=\"\${OLLAMA_CONTEXT_LENGTH:-8192}\"
  OLLAMA_NUM_PARALLEL=\"\${OLLAMA_NUM_PARALLEL:-2}\"
fi

export PRIMARY_SLM_MODEL SECONDARY_SLM_MODEL OLLAMA_CONTEXT_LENGTH OLLAMA_KV_CACHE_TYPE OLLAMA_FLASH_ATTENTION OLLAMA_NUM_PARALLEL OLLAMA_MAX_LOADED_MODELS OLLAMA_KEEP_ALIVE
[[ -n \"\$OVERWRITE_ENV\" ]] && export OVERWRITE_ENV || unset OVERWRITE_ENV
[[ -n \"\$INSTALL_VOICE_MODELS\" ]] && export INSTALL_VOICE_MODELS || unset INSTALL_VOICE_MODELS
[[ -n \"\$GEMINI_API_KEY\" ]] && export GEMINI_API_KEY || unset GEMINI_API_KEY

echo \"Detected VRAM: \${VRAM_GB} GB -> Profile: \$PROFILE\"
echo \"Primary: \$PRIMARY_SLM_MODEL | Secondary: \$SECONDARY_SLM_MODEL | Context: \$OLLAMA_CONTEXT_LENGTH | KV: \$OLLAMA_KV_CACHE_TYPE | Parallel: \$OLLAMA_NUM_PARALLEL | KeepAlive: \$OLLAMA_KEEP_ALIVE\"

if [[ -d \"\$REPO_DIR/.git\" ]]; then
  git -C \"\$REPO_DIR\" pull --ff-only
else
  git clone https://github.com/God-Lion/agent_pipline.git /content/agent_pipline
fi
cd \"\$REPO_DIR\"
bash deploy/colab/setup.sh
"
}

cmd_start() {
  local env_block
  env_block="$(remote_env_exports)"
  run_remote_bash "set -euo pipefail
$env_block
TUNNEL_LOG=\"/content/start_tunnel.log\"
pkill -f 'deploy/colab/start.py' || true
rm -f \"\$TUNNEL_LOG\"

setsid nohup python3 -u \"\$REPO_DIR/deploy/colab/start.py\" --tunnel --port \"\$UI_PORT\" --api-port \"\$API_PORT\" >\"\$TUNNEL_LOG\" 2>&1 </dev/null &
START_PID=\$!
disown \"\$START_PID\" 2>/dev/null || true

UI_URL=\"\"
for _ in \$(seq 1 180); do
  if [[ -f \"\$TUNNEL_LOG\" ]]; then
    if grep -q 'LIVE BROWSER LINK:' \"\$TUNNEL_LOG\"; then
      UI_URL=\$(grep 'LIVE BROWSER LINK:' \"\$TUNNEL_LOG\" | tail -n1)
      break
    fi
    if ! kill -0 \"\$START_PID\" 2>/dev/null; then
      echo 'start.py exited early. Last log lines:'
      tail -n 40 \"\$TUNNEL_LOG\"
      exit 1
    fi
  fi
  sleep 0.5
done

if [[ -n \"\$UI_URL\" ]]; then
  echo \"\$UI_URL\"
  echo \"Running detached in background (PID \$START_PID, log: \$TUNNEL_LOG).\"
else
  echo \"Timed out waiting for LIVE BROWSER LINK; check \$TUNNEL_LOG:\"
  tail -n 30 \"\$TUNNEL_LOG\" || true
fi
"
}

cmd_status() {
  if [[ "$LOCAL_VM" != "1" ]]; then
    require_colab_cli
    echo "=== colab sessions ==="
    colab sessions || true
    echo "=== colab status ($SESSION) ==="
    colab status -s "$SESSION" || true
  fi
  run_remote_bash "$(cat <<'REMOTE_EOF'
set -euo pipefail
echo '=== API Health ==='
curl -s -H "x-pipeline-client: ui" http://127.0.0.1:8787/api/health
echo ""
echo '=== pipeline.log (last 30 lines) ==='
tail -n 30 /content/pipeline.log 2>/dev/null || echo '(missing)'
echo '=== Active Tunnels ==='
pgrep -af 'cloudflared|pinggy' || echo '(none)'
echo '=== ollama ps ==='
ollama ps 2>/dev/null || echo '(ollama not running)'
echo '=== nvidia-smi ==='
nvidia-smi 2>/dev/null || echo '(no GPU)'
REMOTE_EOF
)"
}

cmd_logs() {
  run_remote_bash "set -euo pipefail
echo '=== /content/pipeline.log ==='
tail -n 60 /content/pipeline.log 2>/dev/null || echo '(missing)'
echo ''
echo '=== /content/ollama.log ==='
tail -n 40 /content/ollama.log 2>/dev/null || echo '(missing)'
echo ''
echo '=== /content/cloudflared_ui.log ==='
tail -n 20 /content/cloudflared_ui.log 2>/dev/null || echo '(missing)'
"
}

cmd_switch_models() {
  OVERWRITE_ENV="1"
  cmd_setup
  if [[ "$PRUNE_SMALL_MODELS" == "1" ]]; then
    run_remote_bash "ollama rm gemma3:4b llama3.2:1b || true"
  fi
  echo "Models updated. Re-run './colab.sh start -s $SESSION' to restart the UI/API."
}

cmd_colibri() {
  run_remote_bash "set -euo pipefail
if [[ ! -d /content/colibri/.git ]]; then
  git clone https://github.com/JustVugg/colibri.git /content/colibri
fi
cd /content/colibri/c
make qwen36 CUDA=1 CUDA_ARCH=native
echo 'Colibri built. Configure COLI_CUDA=1, PRIMARY_SLM_BASE_URL (port 8000 /v1), and PRIMARY_SLM_MODEL in /content/agent_pipline/.env.'
"
}

cmd_ssh() {
  require_colab_cli
  exec colab ssh -s "$SESSION" -- bash -lc "cd '$REPO_DIR' 2>/dev/null || cd /content; exec bash -l"
}

cmd_doctor() {
  run_remote_bash "set -euo pipefail; cd '$REPO_DIR' && pnpm agentp doctor --deep"
}

cmd_diagnose() {
  run_remote_bash "set -euo pipefail; cd '$REPO_DIR' && pnpm agentp runs diagnose --latest"
}

cmd_stop() {
  require_colab_cli
  colab stop -s "$SESSION"
}

cmd_help() {
  sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
}

case "$CMD" in#!/usr/bin/env bash
# ==============================================================================
# Google Colab CLI Launcher for agent_pipline (GPU-enabled, CLI-managed)
#
# Replaces the old notebook copy-paste playbook with a runnable Bash script
# synced to agent_pipline_colab.md. Sessions created via `colab new` are
# tracked locally in ~/.config/colab-cli/sessions.json so they never show
# `[?]` in `colab sessions`.
#
# Supports Option C on A100 80 GB (`--backend vllm-litellm` or `auto`) with
# LiteLLM gateway routing + vLLM primary model, while preserving Ollama fallback
# for L4 / A100_G4 tiers.
#
# Requirements (Linux, macOS, or Windows WSL2):
#   uv tool install google-colab-cli   (or: pip install google-colab-cli)
#
# Usage:
#   ./colab.sh up [--session NAME] [--gpu L4|A100|G4|T4|H100] [--high-mem] [--backend auto|ollama|vllm-litellm]
#   ./colab.sh new [options]        # Provision GPU session only
#   ./colab.sh setup [options]      # Clone/pull repo, auto-detect VRAM, run setup.sh
#   ./colab.sh start [options]      # Launch vLLM/LiteLLM (Option C) + start.py --tunnel
#   ./colab.sh status [options]     # colab sessions/status + health, LiteLLM, vLLM, logs, ollama, GPU
#   ./colab.sh ssh [options]        # Open interactive CLI SSH shell in /content/agent_pipline
#   ./colab.sh logs [options]       # Tail pipeline, vllm, litellm, ollama, and cloudflared logs
#   ./colab.sh switch-models [opts] # Re-run setup.sh with OVERWRITE_ENV=1 + model overrides
#   ./colab.sh colibri [options]    # Clone JustVugg/colibri and build CUDA qwen36
#   ./colab.sh stop [options]       # Clean teardown + terminate Colab session and release GPU
# ==============================================================================
set -euo pipefail

CMD="${1:-help}"
if [[ $# -gt 0 ]]; then
  shift
fi

SESSION="${SESSION:-agent-pipline}"
GPU="${GPU:-L4}"
HIGH_MEM="${HIGH_MEM:-0}"
GPU_PROFILE="${GPU_PROFILE:-AUTO}"
LLM_BACKEND="${LLM_BACKEND:-auto}"
PRIMARY_SLM_MODEL="${PRIMARY_SLM_MODEL:-}"
SECONDARY_SLM_MODEL="${SECONDARY_SLM_MODEL:-}"
OLLAMA_CONTEXT_LENGTH="${OLLAMA_CONTEXT_LENGTH:-}"
OLLAMA_KV_CACHE_TYPE="${OLLAMA_KV_CACHE_TYPE:-q8_0}"
OLLAMA_FLASH_ATTENTION="${OLLAMA_FLASH_ATTENTION:-1}"
OLLAMA_NUM_PARALLEL="${OLLAMA_NUM_PARALLEL:-}"
OLLAMA_MAX_LOADED_MODELS="${OLLAMA_MAX_LOADED_MODELS:-2}"
OLLAMA_KEEP_ALIVE="${OLLAMA_KEEP_ALIVE:--1}"
VLLM_PRIMARY_MODEL="${VLLM_PRIMARY_MODEL:-Qwen/Qwen3-32B-AWQ}"
VLLM_MAX_MODEL_LEN="${VLLM_MAX_MODEL_LEN:-32768}"
VLLM_GPU_UTIL="${VLLM_GPU_UTIL:-0.72}"
VLLM_PORT="${VLLM_PORT:-8001}"
LITELLM_PORT="${LITELLM_PORT:-4000}"
OVERWRITE_ENV="${OVERWRITE_ENV:-1}"
INSTALL_VOICE_MODELS="${INSTALL_VOICE_MODELS:-}"
GEMINI_API_KEY="${GEMINI_API_KEY:-}"
PRUNE_SMALL_MODELS="${PRUNE_SMALL_MODELS:-0}"
REPO_DIR="${REPO_DIR:-/content/agent_pipline}"
UI_PORT="${UI_PORT:-5173}"
API_PORT="${API_PORT:-8787}"
LOCAL_VM="0"

while [[ $# -gt 0 ]]; do
  case "$1" in
    -s|--session) SESSION="$2"; shift 2 ;;
    --gpu)        GPU="$2"; shift 2 ;;
    --high-mem)   HIGH_MEM="1"; shift ;;
    --profile)    GPU_PROFILE="$2"; shift 2 ;;
    --backend)    LLM_BACKEND="$2"; shift 2 ;;
    --local-vm)   LOCAL_VM="1"; shift ;;
    -h|--help)    CMD="help"; shift ;;
    *)            echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

if [[ "$LOCAL_VM" == "0" && -d /content && ! -x "$(command -v colab || true)" ]]; then
  LOCAL_VM="1"
fi

require_colab_cli() {
  if ! command -v colab >/dev/null 2>&1; then
    echo "Error: 'colab' CLI not found. Install via: uv tool install google-colab-cli" >&2
    exit 1
  fi
}

session_exists() {
  colab status -s "$SESSION" >/dev/null 2>&1
}

run_remote_bash() {
  local script="$1"
  if [[ "$LOCAL_VM" == "1" ]]; then
    bash -lc "$script"
  else
    require_colab_cli
    colab ssh -s "$SESSION" -- bash -s <<<"$script"
  fi
}

remote_env_exports() {
  printf 'export GPU_PROFILE=%q\n' "$GPU_PROFILE"
  printf 'export LLM_BACKEND=%q\n' "$LLM_BACKEND"
  printf 'export PRIMARY_SLM_MODEL=%q\n' "$PRIMARY_SLM_MODEL"
  printf 'export SECONDARY_SLM_MODEL=%q\n' "$SECONDARY_SLM_MODEL"
  printf 'export OLLAMA_CONTEXT_LENGTH=%q\n' "$OLLAMA_CONTEXT_LENGTH"
  printf 'export OLLAMA_KV_CACHE_TYPE=%q\n' "$OLLAMA_KV_CACHE_TYPE"
  printf 'export OLLAMA_FLASH_ATTENTION=%q\n' "$OLLAMA_FLASH_ATTENTION"
  printf 'export OLLAMA_NUM_PARALLEL=%q\n' "$OLLAMA_NUM_PARALLEL"
  printf 'export OLLAMA_MAX_LOADED_MODELS=%q\n' "$OLLAMA_MAX_LOADED_MODELS"
  printf 'export OLLAMA_KEEP_ALIVE=%q\n' "$OLLAMA_KEEP_ALIVE"
  printf 'export VLLM_PRIMARY_MODEL=%q\n' "$VLLM_PRIMARY_MODEL"
  printf 'export VLLM_MAX_MODEL_LEN=%q\n' "$VLLM_MAX_MODEL_LEN"
  printf 'export VLLM_GPU_UTIL=%q\n' "$VLLM_GPU_UTIL"
  printf 'export VLLM_PORT=%q\n' "$VLLM_PORT"
  printf 'export LITELLM_PORT=%q\n' "$LITELLM_PORT"
  printf 'export OVERWRITE_ENV=%q\n' "$OVERWRITE_ENV"
  printf 'export INSTALL_VOICE_MODELS=%q\n' "$INSTALL_VOICE_MODELS"
  printf 'export GEMINI_API_KEY=%q\n' "$GEMINI_API_KEY"
  printf 'export PRUNE_SMALL_MODELS=%q\n' "$PRUNE_SMALL_MODELS"
  printf 'export REPO_DIR=%q\n' "$REPO_DIR"
  printf 'export UI_PORT=%q\n' "$UI_PORT"
  printf 'export API_PORT=%q\n' "$API_PORT"
}

cmd_new() {
  require_colab_cli
  if session_exists; then
    echo "Colab CLI session '$SESSION' already exists."
    colab status -s "$SESSION"
    return 0
  fi
  local gpu_upper
  gpu_upper="$(printf '%s' "$GPU" | tr '[:lower:]' '[:upper:]')"
  case "$gpu_upper" in
    T4|L4|G4|A100|H100) ;;
    *) echo "Error: Unsupported GPU '$GPU'. Choose: T4, L4, G4, A100, H100" >&2; exit 1 ;;
  esac
  local args=(new -s "$SESSION" --gpu "$gpu_upper")
  [[ "$HIGH_MEM" == "1" ]] && args+=(--high-mem)
  echo "Provisioning CLI-managed Colab session '$SESSION' with GPU=$gpu_upper..."
  colab "${args[@]}"
  colab sessions
}

cmd_setup() {
  local env_block
  env_block="$(remote_env_exports)"
  run_remote_bash "set -euo pipefail
$env_block

detect_vram_gb() {
  if command -v nvidia-smi >/dev/null 2>&1; then
    local mb
    mb=\$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits | head -n1 | tr -d '[:space:]')
    [[ -n \"\$mb\" ]] && awk \"BEGIN { printf \\\"%.1f\\\", \$mb / 1024.0 }\" && return 0
  fi
  echo \"0.0\"
}

VRAM_GB=\$(detect_vram_gb)
PROFILE=\"\$GPU_PROFILE\"
if [[ \"\$PROFILE\" == \"AUTO\" ]]; then
  if awk \"BEGIN { exit !(\$VRAM_GB >= 70.0) }\"; then
    PROFILE=\"A100_80G\"
  elif awk \"BEGIN { exit !(\$VRAM_GB >= 35.0) }\"; then
    PROFILE=\"A100_G4\"
  else
    PROFILE=\"L4\"
  fi
fi

BACKEND=\"\$LLM_BACKEND\"
if [[ \"\$BACKEND\" == \"auto\" ]]; then
  if [[ \"\$PROFILE\" == \"A100_80G\" ]]; then
    BACKEND=\"vllm-litellm\"
  else
    BACKEND=\"ollama\"
  fi
fi

if [[ \"\$PROFILE\" == \"A100_80G\" ]]; then
  # Option C: Heavy primary coder/deliberation + fast parallel secondary + generous KV cache headroom
  PRIMARY_SLM_MODEL=\"\${PRIMARY_SLM_MODEL:-coder-primary}\"
  SECONDARY_SLM_MODEL=\"\${SECONDARY_SLM_MODEL:-general-secondary}\"
  OLLAMA_CONTEXT_LENGTH=\"\${OLLAMA_CONTEXT_LENGTH:-65536}\"
  OLLAMA_NUM_PARALLEL=\"\${OLLAMA_NUM_PARALLEL:-4}\"
elif [[ \"\$PROFILE\" == \"A100_G4\" ]]; then
  PRIMARY_SLM_MODEL=\"\${PRIMARY_SLM_MODEL:-gemma4:12b-it-q8_0}\"
  SECONDARY_SLM_MODEL=\"\${SECONDARY_SLM_MODEL:-qwen3:8b-q8_0}\"
  OLLAMA_CONTEXT_LENGTH=\"\${OLLAMA_CONTEXT_LENGTH:-32768}\"
  OLLAMA_NUM_PARALLEL=\"\${OLLAMA_NUM_PARALLEL:-2}\"
else
  PRIMARY_SLM_MODEL=\"\${PRIMARY_SLM_MODEL:-gemma4:12b}\"
  SECONDARY_SLM_MODEL=\"\${SECONDARY_SLM_MODEL:-qwen3:8b}\"
  OLLAMA_CONTEXT_LENGTH=\"\${OLLAMA_CONTEXT_LENGTH:-8192}\"
  OLLAMA_NUM_PARALLEL=\"\${OLLAMA_NUM_PARALLEL:-2}\"
fi

export PRIMARY_SLM_MODEL SECONDARY_SLM_MODEL OLLAMA_CONTEXT_LENGTH OLLAMA_KV_CACHE_TYPE OLLAMA_FLASH_ATTENTION OLLAMA_NUM_PARALLEL OLLAMA_MAX_LOADED_MODELS OLLAMA_KEEP_ALIVE LLM_BACKEND=\"\$BACKEND\"
[[ -n \"\$OVERWRITE_ENV\" ]] && export OVERWRITE_ENV || unset OVERWRITE_ENV
[[ -n \"\$INSTALL_VOICE_MODELS\" ]] && export INSTALL_VOICE_MODELS || unset INSTALL_VOICE_MODELS
[[ -n \"\$GEMINI_API_KEY\" ]] && export GEMINI_API_KEY || unset GEMINI_API_KEY

echo \"Detected VRAM: \${VRAM_GB} GB -> Profile: \$PROFILE | Backend: \$BACKEND\"
echo \"Primary: \$PRIMARY_SLM_MODEL | Secondary: \$SECONDARY_SLM_MODEL | Context: \$OLLAMA_CONTEXT_LENGTH | KV: \$OLLAMA_KV_CACHE_TYPE | Parallel: \$OLLAMA_NUM_PARALLEL | KeepAlive: \$OLLAMA_KEEP_ALIVE\"

if [[ -d \"\$REPO_DIR/.git\" ]]; then
  git -C \"\$REPO_DIR\" pull --ff-only
else
  git clone https://github.com/God-Lion/agent_pipline.git /content/agent_pipline
fi
cd \"\$REPO_DIR\"
bash deploy/colab/setup.sh

if [[ \"\$BACKEND\" == \"vllm-litellm\" ]]; then
  echo '=== Option C: Writing LiteLLM gateway config ==='
  cat <<LITELLM_EOF > /content/litellm_config.yaml
model_list:
  - model_name: coder-primary
    litellm_params:
      model: openai/\${VLLM_PRIMARY_MODEL}
      api_base: http://127.0.0.1:\${VLLM_PORT}/v1
      api_key: local
      timeout: 60
      rpm: 120

  - model_name: general-secondary
    litellm_params:
      model: openai/qwen3:8b
      api_base: http://127.0.0.1:11434/v1
      api_key: local
      timeout: 30
      rpm: 240

  - model_name: frontier-gemini
    litellm_params:
      model: gemini/gemini-3.8-flash
      api_key: os.environ/GEMINI_API_KEY
      timeout: 180

  - model_name: frontier-deepseek
    litellm_params:
      model: deepseek/deepseek-chat
      api_key: os.environ/DEEPSEEK_API_KEY
      api_base: os.environ/DEEPSEEK_BASE_URL
      timeout: 180

  - model_name: frontier-anthropic
    litellm_params:
      model: anthropic/claude-sonnet-5-5
      api_key: os.environ/ANTHROPIC_API_KEY
      timeout: 180

router_settings:
  routing_strategy: simple-shuffle
  num_retries: 2
  fallbacks:
    - coder-primary: [frontier-gemini, frontier-deepseek]
    - general-secondary: [coder-primary, frontier-gemini]
LITELLM_EOF

  if ! python3 -c 'import vllm, litellm' >/dev/null 2>&1; then
    echo 'Installing vllm and litellm[proxy]...'
    pip install -q 'vllm' 'litellm[proxy]'
  fi

  ENV_FILE=\"\$REPO_DIR/.env\"
  if [[ -f \"\$ENV_FILE\" ]]; then
    for kv in \
      \"PRIMARY_SLM_MODEL=coder-primary\" \
      \"PRIMARY_SLM_BASE_URL=http://127.0.0.1:\${LITELLM_PORT}/v1\" \
      \"SECONDARY_SLM_MODEL=general-secondary\" \
      \"SECONDARY_SLM_BASE_URL=http://127.0.0.1:\${LITELLM_PORT}/v1\" \
      \"CLASSIFY_SLM_PROVIDER=secondary\" \
      \"VOICE_SLM_PROVIDER=primary\" \
      \"SLM_LANES=on\" \
      \"SLM_PRIMARY_SLOTS=2\" \
      \"SLM_SECONDARY_SLOTS=2\" \
      \"SLM_SECONDARY_RESERVE=1\" \
      \"PIPELINE_VRAM_POLICY=1\" \
      \"PIPELINE_VRAM_BUDGET_MB=80000\" \
      \"ROUTER_LEARNING_ENABLED=1\" \
      \"ROUTER_LEARNING_MIN_SAMPLES=4\" \
      \"ROUTER_LEARNING_SUCCESS_FLOOR=0.6\" \
      \"ROUTER_LEARNING_EXPLORATION_RATE=0.05\"; do
      k=\"\${kv%%=*}\"
      if grep -q \"^\${k}=\" \"\$ENV_FILE\"; then
        sed -i \"s|^\${k}=.*|\${kv}|\" \"\$ENV_FILE\"
      else
        echo \"\$kv\" >> \"\$ENV_FILE\"
      fi
    done
  fi
fi
"
}

cmd_start() {
  local env_block
  env_block="$(remote_env_exports)"
  run_remote_bash "set -euo pipefail
$env_block
TUNNEL_LOG=\"/content/start_tunnel.log\"
pkill -f 'deploy/colab/start.py' || true
rm -f \"\$TUNNEL_LOG\"

if [[ \"\$LLM_BACKEND\" == \"vllm-litellm\" ]] || [[ -f /content/litellm_config.yaml && \"\$LLM_BACKEND\" == \"auto\" ]]; then
  echo \"=== Starting vLLM (\$VLLM_PRIMARY_MODEL on :\$VLLM_PORT) & LiteLLM (:\$LITELLM_PORT) ===\"
  pkill -f 'vllm.entrypoints.openai.api_server' || true
  pkill -f 'litellm --config' || true
  sleep 1

  setsid nohup python3 -m vllm.entrypoints.openai.api_server \
    --model \"\$VLLM_PRIMARY_MODEL\" \
    --port \"\$VLLM_PORT\" \
    --max-model-len \"\$VLLM_MAX_MODEL_LEN\" \
    --gpu-memory-utilization \"\$VLLM_GPU_UTIL\" \
    --quantization awq \
    --trust-remote-code \
    >/content/vllm.log 2>&1 </dev/null &
  VLLM_PID=\$!
  disown \"\$VLLM_PID\" 2>/dev/null || true

  echo \"Waiting for vLLM health on :\$VLLM_PORT (PID \$VLLM_PID)...\"
  for _ in \$(seq 1 180); do
    if curl -fsS --max-time 2 \"http://127.0.0.1:\$VLLM_PORT/health\" >/dev/null 2>&1; then
      echo 'vLLM is ready.'
      break
    fi
    if ! kill -0 \"\$VLLM_PID\" 2>/dev/null; then
      echo 'vLLM exited early. Last log lines:'
      tail -n 40 /content/vllm.log || true
      exit 1
    fi
    sleep 1
  done

  setsid nohup litellm --config /content/litellm_config.yaml --host 127.0.0.1 --port \"\$LITELLM_PORT\" \
    >/content/litellm.log 2>&1 </dev/null &
  LITELLM_PID=\$!
  disown \"\$LITELLM_PID\" 2>/dev/null || true

  for _ in \$(seq 1 60); do
    if curl -fsS --max-time 2 \"http://127.0.0.1:\$LITELLM_PORT/health/liveliness\" >/dev/null 2>&1; then
      echo \"LiteLLM is ready on :\$LITELLM_PORT (PID \$LITELLM_PID).\"
      break
    fi
    sleep 0.5
  done
fi

setsid nohup python3 -u \"\$REPO_DIR/deploy/colab/start.py\" --tunnel --port \"\$UI_PORT\" --api-port \"\$API_PORT\" >\"\$TUNNEL_LOG\" 2>&1 </dev/null &
START_PID=\$!
disown \"\$START_PID\" 2>/dev/null || true

UI_URL=\"\"
for _ in \$(seq 1 180); do
  if [[ -f \"\$TUNNEL_LOG\" ]]; then
    if grep -q 'LIVE BROWSER LINK:' \"\$TUNNEL_LOG\"; then
      UI_URL=\$(grep 'LIVE BROWSER LINK:' \"\$TUNNEL_LOG\" | tail -n1)
      break
    fi
    if ! kill -0 \"\$START_PID\" 2>/dev/null; then
      echo 'start.py exited early. Last log lines:'
      tail -n 40 \"\$TUNNEL_LOG\"
      exit 1
    fi
  fi
  sleep 0.5
done

if [[ -n \"\$UI_URL\" ]]; then
  echo \"\$UI_URL\"
  echo \"Running detached in background (PID \$START_PID, log: \$TUNNEL_LOG).\"
else
  echo \"Timed out waiting for LIVE BROWSER LINK; check \$TUNNEL_LOG:\"
  tail -n 30 \"\$TUNNEL_LOG\" || true
fi
"
}

cmd_status() {
  if [[ "$LOCAL_VM" != "1" ]]; then
    require_colab_cli
    echo "=== colab sessions ==="
    colab sessions || true
    echo "=== colab status ($SESSION) ==="
    colab status -s "$SESSION" || true
  fi
  run_remote_bash "$(cat <<REMOTE_EOF
set -euo pipefail
echo '=== API Health ==='
curl -s -H "x-pipeline-client: ui" http://127.0.0.1:8787/api/health
echo ""
echo '=== LiteLLM / vLLM Health ==='
curl -fsS --max-time 2 "http://127.0.0.1:${LITELLM_PORT}/health/liveliness" 2>/dev/null || echo '(litellm down)'
echo ""
curl -fsS --max-time 2 "http://127.0.0.1:${VLLM_PORT}/health" 2>/dev/null || echo '(vllm down)'
echo ""
pgrep -af 'vllm|litellm' || echo '(none)'
echo '=== pipeline.log (last 30 lines) ==='
tail -n 30 /content/pipeline.log 2>/dev/null || echo '(missing)'
echo '=== Active Tunnels ==='
pgrep -af 'cloudflared|pinggy' || echo '(none)'
echo '=== ollama ps ==='
ollama ps 2>/dev/null || echo '(ollama not running)'
echo '=== nvidia-smi ==='
nvidia-smi 2>/dev/null || echo '(no GPU)'
REMOTE_EOF
)"
}

cmd_logs() {
  run_remote_bash "set -euo pipefail
echo '=== /content/pipeline.log ==='
tail -n 60 /content/pipeline.log 2>/dev/null || echo '(missing)'
echo ''
echo '=== /content/vllm.log ==='
tail -n 40 /content/vllm.log 2>/dev/null || echo '(missing)'
echo ''
echo '=== /content/litellm.log ==='
tail -n 40 /content/litellm.log 2>/dev/null || echo '(missing)'
echo ''
echo '=== /content/ollama.log ==='
tail -n 40 /content/ollama.log 2>/dev/null || echo '(missing)'
echo ''
echo '=== /content/cloudflared_ui.log ==='
tail -n 20 /content/cloudflared_ui.log 2>/dev/null || echo '(missing)'
"
}

cmd_switch_models() {
  OVERWRITE_ENV="1"
  cmd_setup
  if [[ "$PRUNE_SMALL_MODELS" == "1" ]]; then
    run_remote_bash "ollama rm gemma3:4b llama3.2:1b || true"
  fi
  echo "Models updated. Re-run './colab.sh start -s $SESSION' to restart the UI/API."
}

cmd_colibri() {
  run_remote_bash "set -euo pipefail
if [[ ! -d /content/colibri/.git ]]; then
  git clone https://github.com/JustVugg/colibri.git /content/colibri
fi
cd /content/colibri/c
make qwen36 CUDA=1 CUDA_ARCH=native
echo 'Colibri built. Configure COLI_CUDA=1, PRIMARY_SLM_BASE_URL (port 8000 /v1), and PRIMARY_SLM_MODEL in /content/agent_pipline/.env.'
"
}

cmd_ssh() {
  require_colab_cli
  exec colab ssh -s "$SESSION" -- bash -lc "cd '$REPO_DIR' 2>/dev/null || cd /content; exec bash -l"
}

cmd_doctor() {
  run_remote_bash "set -euo pipefail; cd '$REPO_DIR' && pnpm agentp doctor --deep"
}

cmd_diagnose() {
  run_remote_bash "set -euo pipefail; cd '$REPO_DIR' && pnpm agentp runs diagnose --latest"
}

cmd_stop() {
  run_remote_bash "pkill -f 'vllm.entrypoints.openai.api_server' || true; pkill -f 'litellm --config' || true" >/dev/null 2>&1 || true
  require_colab_cli
  colab stop -s "$SESSION"
}

cmd_help() {
  sed -n '2,27p' "$0" | sed 's/^# \{0,1\}//'
}

case "$CMD" in
  up)            cmd_new; cmd_setup; cmd_start ;;
  new)           cmd_new ;;
  setup)         cmd_setup ;;
  start)         cmd_start ;;
  status)        cmd_status ;;
  doctor)        cmd_doctor ;;
  diagnose)      cmd_diagnose ;;
  ssh)           cmd_ssh ;;
  logs)          cmd_logs ;;
  switch-models) cmd_switch_models ;;
  colibri)       cmd_colibri ;;
  stop)          cmd_stop ;;
  help|--help|-h) cmd_help ;;
  *)             echo "Unknown command: $CMD" >&2; cmd_help >&2; exit 1 ;;
esac
  up)            cmd_new; cmd_setup; cmd_start ;;
  new)           cmd_new ;;
  setup)         cmd_setup ;;
  start)         cmd_start ;;
  status)        cmd_status ;;
  doctor)        cmd_doctor ;;
  diagnose)      cmd_diagnose ;;
  ssh)           cmd_ssh ;;
  logs)          cmd_logs ;;
  switch-models) cmd_switch_models ;;
  colibri)       cmd_colibri ;;
  stop)          cmd_stop ;;
  help|--help|-h) cmd_help ;;
  *)             echo "Unknown command: $CMD" >&2; cmd_help >&2; exit 1 ;;
esac
