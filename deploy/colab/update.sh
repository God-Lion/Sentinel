#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Google Colab Update & API Server Restart for agent_pipline
#
# Pulls the latest commits from GitHub (fast-forward only), installs workspace
# dependencies when package manifests changed (or --install is passed), and
# restarts ONLY the API server (`src/server/index.ts`) so Vite (:5173),
# cloudflared (keeping the live trycloudflare.com URL), and Ollama (keeping
# loaded models in GPU VRAM) remain uninterrupted.
# ==============================================================================

if [ -d /tools/node/bin ] && [[ ":${PATH}:" != *":/tools/node/bin:"* ]]; then
  export PATH="/tools/node/bin:${PATH}"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"
ORIG_ARGS=("$@")

BRANCH=""
DEPLOY_MODE="${DEPLOY_MODE:-source}"
DIST_URL="${DIST_URL:-}"
SHA256_ARG="${DIST_SHA256:-}"
RELEASES_DIR="${RELEASES_DIR:-/content/releases}"
CURRENT_LINK="${CURRENT_LINK:-/content/current}"
FORCE_INSTALL=0
RESTART_OLLAMA=0
REFRESH_GRAPH=0
ENABLE_SELF_IMPROVEMENT=0
CANARY_MODE=0
API_PORT_ARG=""
TIMEOUT_SEC=60

while [ $# -gt 0 ]; do
  case "$1" in
    --)
      shift
      ;;
    --branch)
      [ $# -ge 2 ] || { echo "✖ --branch requires a value" >&2; exit 2; }
      BRANCH="$2"
      shift 2
      ;;
    --mode)
      [ $# -ge 2 ] || { echo "✖ --mode requires source|bundle" >&2; exit 2; }
      DEPLOY_MODE="$2"
      shift 2
      ;;
    --dist-url)
      [ $# -ge 2 ] || { echo "✖ --dist-url requires a URL or local tarball path" >&2; exit 2; }
      DIST_URL="$2"
      DEPLOY_MODE="bundle"
      shift 2
      ;;
    --sha256)
      [ $# -ge 2 ] || { echo "✖ --sha256 requires a checksum or .sha256 file path" >&2; exit 2; }
      SHA256_ARG="$2"
      shift 2
      ;;
    --install)
      FORCE_INSTALL=1
      shift
      ;;
    --restart-ollama)
      RESTART_OLLAMA=1
      shift
      ;;
    --refresh-graph)
      REFRESH_GRAPH=1
      shift
      ;;
    --enable-self-improvement)
      ENABLE_SELF_IMPROVEMENT=1
      shift
      ;;
    --canary)
      CANARY_MODE=1
      shift
      ;;
    --api-port)
      [ $# -ge 2 ] || { echo "✖ --api-port requires a value" >&2; exit 2; }
      API_PORT_ARG="$2"
      shift 2
      ;;
    --timeout)
      [ $# -ge 2 ] || { echo "✖ --timeout requires a value" >&2; exit 2; }
      TIMEOUT_SEC="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bash deploy/colab/update.sh [OPTIONS]

Options:
  --branch <name>    Git branch to pull from origin (default: current branch or main)
  --mode <mode>      Deploy mode: source (default) or bundle (dist/ release tarball)
  --dist-url <src>   Tarball URL (GitHub Release) or local path (e.g. Drive); implies --mode bundle
  --sha256 <val>     Expected SHA-256 hex digest or .sha256 file path for bundle verification
  --canary           Require SHA-256, verify /api/health ok:true + agentp doctor --deep, and rollback on failure
  --install          Force `pnpm install` even if package manifests did not change
  --restart-ollama   Restart Ollama with updated GPU context/KV settings and pre-warm models
  --refresh-graph    Ensure graphify[mcp] is installed and refresh graphify-out/graph.json
  --api-port <port>  API health-check port (default: SERVER_PORT from .env or 8787)
  --timeout <sec>    Seconds to wait for API server health (default: 60)
  -h, --help         Show this help message
EOF
      exit 0
      ;;
    *)
      echo "✖ Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

read_env_var() {
  local key="$1"
  local env_file="${REPO_ROOT}/.env"
  [ -f "${env_file}" ] || return 0
  local line
  line="$(grep -E "^[[:space:]]*${key}=" "${env_file}" | tail -n 1 || true)"
  if [ -n "${line}" ]; then
    local val="${line#*=}"
    val="${val%$'\r'}"
    val="${val#\"}"
    val="${val%\"}"
    val="${val#\'}"
    val="${val%\'}"
    printf '%s' "${val}"
  fi
}

API_PORT="${API_PORT_ARG:-${SERVER_PORT:-$(read_env_var SERVER_PORT)}}"
API_PORT="${API_PORT:-8787}"

if [ -z "${BRANCH}" ]; then
  BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  if [ -z "${BRANCH}" ] || [ "${BRANCH}" = "HEAD" ]; then
    BRANCH="main"
  fi
fi

# Auto-restore GitHub SSH key & gh auth from Google Drive or .env token when available
bash "${SCRIPT_DIR}/setup_github_ssh.sh" --restore-only || true
bash "${SCRIPT_DIR}/setup_github_auth.sh" --restore-only || true

SSH_REMOTE_VAL="${PIPELINE_GIT_SSH_REMOTE:-$(read_env_var PIPELINE_GIT_SSH_REMOTE)}"
if [ "${SSH_REMOTE_VAL}" = "1" ]; then
  mkdir -p "${HOME}/.ssh"
  touch "${HOME}/.ssh/known_hosts"
  if ! grep -q "github.com" "${HOME}/.ssh/known_hosts" 2>/dev/null; then
    ssh-keyscan -t ed25519,rsa github.com >> "${HOME}/.ssh/known_hosts" 2>/dev/null || true
  fi
  CUR_ORIGIN="$(git remote get-url origin 2>/dev/null || true)"
  if [[ "${CUR_ORIGIN}" =~ ^https://github\.com/([^/]+/[^/.]+)(\.git)?$ ]]; then
    git remote set-url origin "git@github.com:${BASH_REMATCH[1]}.git"
    echo "✔ Switched origin remote to git@github.com:${BASH_REMATCH[1]}.git"
  fi
fi

if [ "${DEPLOY_MODE}" = "bundle" ]; then
  if [ -z "${DIST_URL}" ]; then
    echo "✖ --mode bundle requires --dist-url <url-or-local-path> (or DIST_URL env var)" >&2
    exit 2
  fi
  if [ -d /content ]; then
    LOG_FILE="/content/pipeline.log"
    DB_DIR_VAL="${PIPELINE_DB_DIR:-$(read_env_var PIPELINE_DB_DIR)}"
    DB_DIR_VAL="${DB_DIR_VAL:-/content/db}"
  else
    mkdir -p "${REPO_ROOT}/logs"
    LOG_FILE="${REPO_ROOT}/logs/colab-pipeline.log"
    DB_DIR_VAL="${PIPELINE_DB_DIR:-$(read_env_var PIPELINE_DB_DIR)}"
    DB_DIR_VAL="${DB_DIR_VAL:-${REPO_ROOT}/db}"
  fi
  mkdir -p "${RELEASES_DIR}" "${DB_DIR_VAL}"

  TMP_TAR="/tmp/agent_pipline-bundle-$$.tar.gz"
  TMP_SHA="/tmp/agent_pipline-bundle-$$.sha256"
  cleanup_bundle_tmp() {
    rm -f "${TMP_TAR}" "${TMP_SHA}" 2>/dev/null || true
  }
  trap cleanup_bundle_tmp EXIT

  if [[ "${DIST_URL}" =~ ^https?:// ]]; then
    echo "▶ Downloading bundle from ${DIST_URL}..."
    curl -fsSL -o "${TMP_TAR}" "${DIST_URL}"
    if [ -z "${SHA256_ARG}" ]; then
      curl -fsSL -o "${TMP_SHA}" "${DIST_URL}.sha256" 2>/dev/null || true
    fi
  else
    echo "▶ Copying local bundle from ${DIST_URL}..."
    cp -f "${DIST_URL}" "${TMP_TAR}"
    if [ -z "${SHA256_ARG}" ] && [ -f "${DIST_URL}.sha256" ]; then
      cp -f "${DIST_URL}.sha256" "${TMP_SHA}"
    fi
  fi

  EXPECTED_SHA=""
  if [ -n "${SHA256_ARG}" ]; then
    if [ -f "${SHA256_ARG}" ]; then
      EXPECTED_SHA="$(awk '{print $1}' "${SHA256_ARG}" | head -n 1)"
    else
      EXPECTED_SHA="${SHA256_ARG}"
    fi
  elif [ -f "${TMP_SHA}" ]; then
    EXPECTED_SHA="$(awk '{print $1}' "${TMP_SHA}" | head -n 1)"
  fi

  ACTUAL_SHA="$(sha256sum "${TMP_TAR}" | awk '{print $1}')"
  if [ -n "${EXPECTED_SHA}" ]; then
    if [ "${ACTUAL_SHA}" != "${EXPECTED_SHA}" ]; then
      echo "✖ SHA-256 mismatch! Expected ${EXPECTED_SHA}, got ${ACTUAL_SHA}" >&2
      exit 1
    fi
    echo "✔ SHA-256 verified: ${ACTUAL_SHA}"
  elif [ "${CANARY_MODE}" -eq 1 ]; then
    echo "✖ --canary requires a valid SHA-256 checksum (--sha256 or .sha256 sidecar)" >&2
    exit 1
  else
    echo "⚠ No SHA-256 provided/found; proceeding with digest ${ACTUAL_SHA}"
  fi

  RELEASE_ID="$(date -u +%Y%m%d%H%M%S)-${ACTUAL_SHA:0:8}"
  RELEASE_DIR="${RELEASES_DIR}/${RELEASE_ID}"
  mkdir -p "${RELEASE_DIR}"
  echo "▶ Extracting bundle into ${RELEASE_DIR}..."
  tar -xzf "${TMP_TAR}" -C "${RELEASE_DIR}"

  if [ -f "${REPO_ROOT}/.env" ] && [ ! -f "${RELEASE_DIR}/.env" ]; then
    cp -f "${REPO_ROOT}/.env" "${RELEASE_DIR}/.env"
  elif [ -f "${CURRENT_LINK}/.env" ] && [ ! -f "${RELEASE_DIR}/.env" ]; then
    cp -f "${CURRENT_LINK}/.env" "${RELEASE_DIR}/.env"
  fi

  echo "▶ Installing production dependencies (native ABI match)..."
  (cd "${RELEASE_DIR}" && CI=true pnpm install --prod --frozen-lockfile)

  PREV_RELEASE="$(readlink -f "${CURRENT_LINK}" 2>/dev/null || true)"
  ln -sfn "${RELEASE_DIR}" "${CURRENT_LINK}"
  echo "✔ Atomically switched ${CURRENT_LINK} -> ${RELEASE_DIR}"

  rollback_canary() {
    local reason="$1"
    echo "✖ Canary verification failed: ${reason}" >&2
    if [ -n "${PREV_RELEASE}" ] && [ -d "${PREV_RELEASE}" ]; then
      ln -sfn "${PREV_RELEASE}" "${CURRENT_LINK}"
      echo "↩ Rolled back ${CURRENT_LINK} -> ${PREV_RELEASE}" >&2
    fi
    exit 1
  }

  OLD_NODE_PIDS="$(pgrep -f 'dist/server/index\.js|src/server/index\.ts' || true)"
  if [ -n "${OLD_NODE_PIDS}" ]; then
    echo "▶ Stopping prior API server PID(s): $(echo "${OLD_NODE_PIDS}" | tr '\n' ' ')"
    for pid in ${OLD_NODE_PIDS}; do kill -TERM "${pid}" 2>/dev/null || true; done
    for _ in $(seq 1 20); do
      pgrep -f 'dist/server/index\.js|src/server/index\.ts' >/dev/null 2>&1 || break
      sleep 0.5
    done
    for pid in ${OLD_NODE_PIDS}; do kill -9 "${pid}" 2>/dev/null || true; done
  fi

  echo "▶ Starting compiled server (NODE_ENV=production node ${CURRENT_LINK}/dist/server/index.js)..."
  (
    cd "${CURRENT_LINK}"
    NODE_ENV=production \
    PIPELINE_DB_DIR="${DB_DIR_VAL}" \
    PIPELINE_UI_DIST="${CURRENT_LINK}/dist" \
    PIPELINE_API_AUTH=on \
    PIPELINE_AUTO_HEAL=0 \
    PIPELINE_IDLE_AUTO_EXECUTE=0 \
    PIPELINE_SELF_IMPROVEMENT="${ENABLE_SELF_IMPROVEMENT:-0}" \
    nohup node "${CURRENT_LINK}/dist/server/index.js" >> "${LOG_FILE}" 2>&1 &
  )

  for _ in $(seq 1 "${TIMEOUT_SEC}"); do
    BODY="$(curl -sS -w $'\n%{http_code}' --max-time 2 -H 'x-pipeline-client: ui' "http://127.0.0.1:${API_PORT}/api/health" 2>/dev/null || true)"
    CODE="${BODY##*$'\n'}"
    PAYLOAD="${BODY%$'\n'*}"
    if [ "${CODE}" = "200" ] || { [ "${CANARY_MODE}" -eq 0 ] && [ "${CODE}" = "401" ]; }; then
      if [ "${CANARY_MODE}" -eq 1 ]; then
        echo "${PAYLOAD}" | grep -q '"ok"[[:space:]]*:[[:space:]]*true' || rollback_canary "/api/health missing ok:true"
        if [ -f "${CURRENT_LINK}/bin/agentp.mjs" ]; then
          PIPELINE_DB_DIR="${DB_DIR_VAL}" node "${CURRENT_LINK}/bin/agentp.mjs" doctor --deep --json >/dev/null || rollback_canary "agentp doctor --deep failed"
        else
          PIPELINE_DB_DIR="${DB_DIR_VAL}" pnpm exec tsx src/cli/index.ts doctor --deep --json >/dev/null || rollback_canary "agentp doctor --deep failed"
        fi
        echo "✔ Canary verified on :${API_PORT} (release: ${RELEASE_ID}, health=200 ok:true, doctor --deep=ok)"
      else
        echo "✔ Bundle server listening on :${API_PORT} (release: ${RELEASE_ID}, http=${CODE})"
      fi
      exit 0
    fi
    sleep 1
  done
  if [ "${CANARY_MODE}" -eq 1 ]; then
    rollback_canary "timed out waiting for healthy bundle server on :${API_PORT}"
  fi
  echo "✖ Timed out waiting for bundle server on :${API_PORT}. Last log lines:" >&2
  tail -n 30 "${LOG_FILE}" >&2 || true
  exit 1
fi

echo "▶ Updating ${REPO_ROOT} from origin/${BRANCH}..."
OLD_HEAD="$(git rev-parse HEAD)"
git fetch origin "${BRANCH}"
git pull --ff-only origin "${BRANCH}"
NEW_HEAD="$(git rev-parse HEAD)"

if [ "${OLD_HEAD}" = "${NEW_HEAD}" ]; then
  echo "✔ Already up to date at $(git log -1 --oneline)"
else
  echo "✔ Updated: ${OLD_HEAD:0:7} -> $(git log -1 --oneline)"
  if [ -z "${COLAB_UPDATE_REEXEC:-}" ] && git diff --name-only "${OLD_HEAD}" "${NEW_HEAD}" | grep -qx 'deploy/colab/update.sh'; then
    echo "↻ Reloading updated deploy/colab/update.sh..."
    exec env COLAB_UPDATE_REEXEC=1 bash "${SCRIPT_DIR}/update.sh" "${ORIG_ARGS[@]}"
  fi
fi

MANIFEST_CHANGED=0
if [ "${OLD_HEAD}" != "${NEW_HEAD}" ]; then
  if git diff --name-only "${OLD_HEAD}" "${NEW_HEAD}" | grep -Eq '^(package\.json|pnpm-lock\.yaml)$'; then
    MANIFEST_CHANGED=1
  fi
fi

DEPS_MISSING=0
if [ ! -d "${REPO_ROOT}/node_modules" ] || \
   [ ! -d "${REPO_ROOT}/node_modules/jose" ] || \
   [ ! -d "${REPO_ROOT}/node_modules/tsx" ] || \
   [ ! -d "${REPO_ROOT}/node_modules/better-sqlite3" ] || \
   [ ! -d "${REPO_ROOT}/node_modules/vite" ] || \
   [ ! -d "${REPO_ROOT}/node_modules/@vitejs/plugin-react" ]; then
  DEPS_MISSING=1
fi

INSTALL_LOCK="${REPO_ROOT}/.pipeline/pnpm-install.lock"
cleanup_install_lock() {
  rm -f "${INSTALL_LOCK}" 2>/dev/null || true
}
trap cleanup_install_lock EXIT

if [ "${FORCE_INSTALL}" -eq 1 ] || [ "${MANIFEST_CHANGED}" -eq 1 ] || [ "${DEPS_MISSING}" -eq 1 ]; then
  mkdir -p "${REPO_ROOT}/.pipeline"
  printf '%s\n' "$$" > "${INSTALL_LOCK}"
  if [ "${DEPS_MISSING}" -eq 1 ] && [ "${FORCE_INSTALL}" -eq 0 ] && [ "${MANIFEST_CHANGED}" -eq 0 ]; then
    echo "⚠ Missing required packages in node_modules (e.g. jose/tsx/vite); restoring with pnpm install..."
  else
    echo "▶ Installing dependencies with pnpm..."
  fi
  CI=true pnpm install --frozen-lockfile || CI=true pnpm install
  rm -f "${INSTALL_LOCK}"
fi

RUNTIME_OVERRIDES_FILE="${PIPELINE_RUNTIME_OVERRIDES_FILE:-${PIPELINE_DB_DIR:-${REPO_ROOT}/db}/runtime-defaults.json}"
mkdir -p "$(dirname "${RUNTIME_OVERRIDES_FILE}")"

write_runtime_override() {
  local bucket="$1"
  local key="$2"
  local val="$3"
  python3 - "${RUNTIME_OVERRIDES_FILE}" "${bucket}" "${key}" "${val}" <<'PY'
import json, os, sys
from datetime import datetime, timezone
from pathlib import Path
p, bucket, key, val = Path(sys.argv[1]), sys.argv[2], sys.argv[3], sys.argv[4]
data = {"version": 1, "updatedAt": "", "defaults": {}, "enforced": {}}
if p.exists():
    try:
        loaded = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            data["defaults"].update(loaded.get("defaults") or {})
            data["enforced"].update(loaded.get("enforced") or {})
    except Exception:
        pass
data[bucket][key] = val
data["updatedAt"] = datetime.now(timezone.utc).isoformat()
tmp = p.with_suffix(".tmp")
tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
os.replace(tmp, p)
PY
}

ensure_env_default() {
  local key="$1"
  local val="$2"
  write_runtime_override defaults "${key}" "${val}"
  if [ -z "${!key:-}" ] && [ -z "$(read_env_var "${key}")" ]; then
    export "${key}=${val}"
  fi
}

enforce_env_value() {
  local key="$1"
  local val="$2"
  write_runtime_override enforced "${key}" "${val}"
  export "${key}=${val}"
}

# Critical safety & Colab slot flags are always enforced on restart
enforce_env_value PIPELINE_API_AUTH on
enforce_env_value PIPELINE_UI_HOST 127.0.0.1
enforce_env_value PIPELINE_AUTO_HEAL 0
enforce_env_value PIPELINE_IDLE_AUTO_EXECUTE 0
enforce_env_value SLM_PRIMARY_SLOTS 1

# PIPELINE_SELF_IMPROVEMENT is opt-in on Colab: enforced off unless --enable-self-improvement
# is passed, in which case whatever is in .env applies.
if [ "${ENABLE_SELF_IMPROVEMENT:-0}" = "1" ]; then
  echo "ℹ PIPELINE_SELF_IMPROVEMENT left as configured in .env (opt-in via --enable-self-improvement)"
else
  enforce_env_value PIPELINE_SELF_IMPROVEMENT 0
fi

ensure_env_default OLLAMA_MAX_LOADED_MODELS 2
ensure_env_default OLLAMA_CONTEXT_LENGTH 16384
ensure_env_default OLLAMA_KV_CACHE_TYPE q8_0
ensure_env_default LOCAL_LLM_CONTEXT_LENGTH 16384
ensure_env_default PIPELINE_VRAM_POLICY 1
ensure_env_default PIPELINE_VRAM_BUDGET_MB 22000
ensure_env_default VOICE_BARGE_CONFIRM_MS 850
ensure_env_default PIPELINE_WORKSPACE "${REPO_ROOT}"
ensure_env_default PIPELINE_ALLOWED_ROOTS "${REPO_ROOT}"
ensure_env_default GODLION_ALLOWED_ROOTS "${REPO_ROOT}"
ensure_env_default SOFTWARE_ENGINEERING_ALLOWED_ROOTS "${REPO_ROOT}"
ensure_env_default IMPROVER_ALLOWED_ROOTS "${REPO_ROOT}"
ensure_env_default PIPELINE_GRAPH_LIVE_REFRESH 1
ensure_env_default PRIMARY_SLM_TIMEOUT_MS 60000
ensure_env_default PRIMARY_SLM_FIRST_TOKEN_MS 90000
ensure_env_default PRIMARY_SLM_STALL_MS 45000
ensure_env_default SECONDARY_SLM_TIMEOUT_MS 30000
ensure_env_default VOICE_SLM_PROVIDER primary
ensure_env_default CLASSIFY_SLM_PROVIDER secondary
ensure_env_default PIPELINE_CHAT_THINKING auto
ensure_env_default PIPELINE_CHAT_BASE_CHARS 8000
ensure_env_default PIPELINE_CHAT_CONTEXT_CHARS 20000
ensure_env_default PIPELINE_CHAT_FOCUS_CHARS 4000
ensure_env_default PIPELINE_CHAT_CONTEXT_CHARS_VOICE 4000
ensure_env_default PIPELINE_RATE_LIMIT on
ensure_env_default PIPELINE_RATE_LIMIT_MAX 600
ensure_env_default PIPELINE_RATE_LIMIT_WINDOW 60
ensure_env_default PIPELINE_CHAT_MAX_TOKENS 1500
ensure_env_default PIPELINE_VOICE_MAX_TOKENS 260
ensure_env_default VOICE_SPOKEN_CHARS 450
ensure_env_default INTENT_CLASSIFIER_TIMEOUT_MS 15000
ensure_env_default PIPELINE_MAX_READ_CHARS 24000
ensure_env_default PIPELINE_GIT_AUTHOR_NAME synthetic-brain
ensure_env_default PIPELINE_GIT_AUTHOR_EMAIL synthetic-brain@users.noreply.github.com

GIT_BOT_NAME="${PIPELINE_GIT_AUTHOR_NAME:-$(read_env_var PIPELINE_GIT_AUTHOR_NAME)}"
GIT_BOT_EMAIL="${PIPELINE_GIT_AUTHOR_EMAIL:-$(read_env_var PIPELINE_GIT_AUTHOR_EMAIL)}"
GIT_BOT_NAME="${GIT_BOT_NAME:-synthetic-brain}"
GIT_BOT_EMAIL="${GIT_BOT_EMAIL:-synthetic-brain@users.noreply.github.com}"
if [ -z "$(git config --global user.name 2>/dev/null || true)" ]; then
  git config --global user.name "${GIT_BOT_NAME}"
  echo "✔ Set global git user.name=${GIT_BOT_NAME}"
fi
if [ -z "$(git config --global user.email 2>/dev/null || true)" ]; then
  git config --global user.email "${GIT_BOT_EMAIL}"
  echo "✔ Set global git user.email=${GIT_BOT_EMAIL}"
fi
if [ -z "$(git config --local user.name 2>/dev/null || true)" ]; then
  git config --local user.name "${GIT_BOT_NAME}"
  echo "✔ Set repo git user.name=${GIT_BOT_NAME}"
fi
if [ -z "$(git config --local user.email 2>/dev/null || true)" ]; then
  git config --local user.email "${GIT_BOT_EMAIL}"
  echo "✔ Set repo git user.email=${GIT_BOT_EMAIL}"
fi
if [ "$(git config --bool push.autoSetupRemote 2>/dev/null || true)" != "true" ]; then
  git config push.autoSetupRemote true
  echo "✔ Set repo git push.autoSetupRemote=true"
fi
if command -v gh >/dev/null 2>&1; then
  GH_TOK="${PIPELINE_GH_TOKEN:-$(read_env_var PIPELINE_GH_TOKEN)}"
  [ -n "${GH_TOK}" ] || GH_TOK="${GH_TOKEN:-$(read_env_var GH_TOKEN)}"
  if [ -n "${GH_TOK}" ]; then
    GH_TOKEN="${GH_TOK}" gh auth setup-git >/dev/null 2>&1 || true
  elif gh auth status >/dev/null 2>&1; then
    gh auth setup-git >/dev/null 2>&1 || true
  fi
fi

if [ "${REFRESH_GRAPH}" -eq 1 ] || [ ! -f "${REPO_ROOT}/graphify-out/graph.json" ]; then
  if [ "${REFRESH_GRAPH}" -eq 0 ]; then
    echo "▶ graphify-out/graph.json missing; building Graphify code graph..."
  else
    echo "▶ Refreshing Graphify code graph..."
  fi
  if ! python3 -c "import graphify" >/dev/null 2>&1; then
    echo "▶ Installing graphifyy[mcp]..."
    (pip install -q "graphifyy[mcp]" 2>/dev/null || pip3 install -q "graphifyy[mcp]" 2>/dev/null || true)
  fi
  if command -v python3 >/dev/null 2>&1 && python3 -c "import graphify" >/dev/null 2>&1; then
    python3 -m graphify extract src --code-only || true
  elif command -v graphify >/dev/null 2>&1; then
    graphify extract src --code-only || graphify update . || true
  fi
  if [ -f "${REPO_ROOT}/graphify-out/graph.json" ]; then
    echo "✔ Graphify code graph ready at graphify-out/graph.json"
  else
    echo "⚠ graphify-out/graph.json still missing after refresh attempt."
  fi
fi

if [ "${RESTART_OLLAMA}" -eq 1 ]; then
  OLLAMA_LOG="/content/ollama.log"
  [ -d /content ] || OLLAMA_LOG="${REPO_ROOT}/logs/ollama.log"
  mkdir -p "$(dirname "${OLLAMA_LOG}")"

  CUDA_DEV_VAL="${CUDA_VISIBLE_DEVICES:-$(read_env_var CUDA_VISIBLE_DEVICES)}"
  OLLAMA_PAR_VAL="${OLLAMA_NUM_PARALLEL:-$(read_env_var OLLAMA_NUM_PARALLEL)}"
  OLLAMA_MAX_VAL="${OLLAMA_MAX_LOADED_MODELS:-$(read_env_var OLLAMA_MAX_LOADED_MODELS)}"
  OLLAMA_CTX_VAL="${OLLAMA_CONTEXT_LENGTH:-$(read_env_var OLLAMA_CONTEXT_LENGTH)}"
  OLLAMA_KV_VAL="${OLLAMA_KV_CACHE_TYPE:-$(read_env_var OLLAMA_KV_CACHE_TYPE)}"
  PRIMARY_M_VAL="${PRIMARY_SLM_MODEL:-$(read_env_var PRIMARY_SLM_MODEL)}"
  SECONDARY_M_VAL="${SECONDARY_SLM_MODEL:-$(read_env_var SECONDARY_SLM_MODEL)}"

  CUDA_DEV_VAL="${CUDA_DEV_VAL:-0}"
  OLLAMA_PAR_VAL="${OLLAMA_PAR_VAL:-2}"
  OLLAMA_MAX_VAL="${OLLAMA_MAX_VAL:-2}"
  OLLAMA_CTX_VAL="${OLLAMA_CTX_VAL:-16384}"
  OLLAMA_KV_VAL="${OLLAMA_KV_VAL:-q8_0}"
  PRIMARY_M_VAL="${PRIMARY_M_VAL:-gemma4:12b}"
  SECONDARY_M_VAL="${SECONDARY_M_VAL:-qwen3:8b}"

  OLLAMA_PIDS="$(pgrep -x ollama || true)"
  if [ -n "${OLLAMA_PIDS}" ]; then
    echo "▶ Stopping Ollama process(es): $(echo "${OLLAMA_PIDS}" | tr '\n' ' ')"
    pkill -TERM -x ollama || true
    for _ in $(seq 1 20); do
      if ! pgrep -x ollama >/dev/null 2>&1; then
        break
      fi
      sleep 0.5
    done
    if pgrep -x ollama >/dev/null 2>&1; then
      pkill -9 -x ollama || true
    fi
  fi

  if [ -f "${OLLAMA_LOG}" ]; then
    OLLAMA_LOG_BYTES="$(wc -c < "${OLLAMA_LOG}" 2>/dev/null || echo 0)"
    if [ "${OLLAMA_LOG_BYTES}" -gt 5242880 ]; then
      mv -f "${OLLAMA_LOG}" "${OLLAMA_LOG}.prev"
    fi
  fi

  echo "▶ Starting Ollama (ctx=${OLLAMA_CTX_VAL}, kv=${OLLAMA_KV_VAL}, parallel=${OLLAMA_PAR_VAL}, debug=${OLLAMA_DEBUG:-WARN})..."
  CUDA_VISIBLE_DEVICES="${CUDA_DEV_VAL}" \
  OLLAMA_NUM_PARALLEL="${OLLAMA_PAR_VAL}" \
  OLLAMA_MAX_LOADED_MODELS="${OLLAMA_MAX_VAL}" \
  OLLAMA_CONTEXT_LENGTH="${OLLAMA_CTX_VAL}" \
  OLLAMA_KV_CACHE_TYPE="${OLLAMA_KV_VAL}" \
  OLLAMA_KEEP_ALIVE="${OLLAMA_KEEP_ALIVE:--1}" \
  OLLAMA_FLASH_ATTENTION="${OLLAMA_FLASH_ATTENTION:-1}" \
  OLLAMA_MAX_QUEUE="${OLLAMA_MAX_QUEUE:-64}" \
  OLLAMA_LOAD_TIMEOUT="${OLLAMA_LOAD_TIMEOUT:-5m}" \
  OLLAMA_DEBUG="${OLLAMA_DEBUG:-WARN}" \
  nohup ollama serve > "${OLLAMA_LOG}" 2>&1 &

  for _ in $(seq 1 20); do
    if curl -fsS --max-time 2 http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done

  echo "▶ Pre-warming ${SECONDARY_M_VAL} and ${PRIMARY_M_VAL} into GPU VRAM (think:false warm-up)..."
  for _m in "${SECONDARY_M_VAL}" "${PRIMARY_M_VAL}"; do
    _t0=$(date +%s)
    if curl -fsS --max-time 180 http://127.0.0.1:11434/api/chat \
      -H 'Content-Type: application/json' \
      -d "{\"model\":\"${_m}\",\"messages\":[{\"role\":\"user\",\"content\":\"Say ready.\"}],\"think\":false,\"stream\":false,\"keep_alive\":-1,\"options\":{\"num_predict\":8,\"temperature\":0}}" >/dev/null; then
      echo "  ✔ warmed ${_m} in $(( $(date +%s) - _t0 ))s"
    else
      echo "  ⚠ warm-up failed for ${_m} after $(( $(date +%s) - _t0 ))s"
    fi
  done
fi

if [ -d /content ]; then
  LOG_FILE="/content/pipeline.log"
else
  mkdir -p "${REPO_ROOT}/logs"
  LOG_FILE="${REPO_ROOT}/logs/colab-pipeline.log"
fi

OLD_PIDS="$(pgrep -f 'src/server/index\.ts' || true)"
START_MJS_RUNNING=0
if pgrep -f 'scripts/start\.mjs' >/dev/null 2>&1; then
  START_MJS_RUNNING=1
fi

if [ -n "${OLD_PIDS}" ]; then
  echo "▶ Gracefully draining API server via agentp (fallback PIDs: $(echo "${OLD_PIDS}" | tr '\n' ' '))"
  pnpm exec tsx src/cli/index.ts down --drain-ms 5000 >/dev/null 2>&1 || true
  for pid in ${OLD_PIDS}; do
    if kill -0 "${pid}" 2>/dev/null; then
      kill -TERM "${pid}" 2>/dev/null || true
    fi
  done
  for _ in $(seq 1 20); do
    SURVIVING=""
    for pid in ${OLD_PIDS}; do
      if kill -0 "${pid}" 2>/dev/null; then
        SURVIVING="${SURVIVING} ${pid}"
      fi
    done
    if [ -z "${SURVIVING}" ]; then
      break
    fi
    sleep 0.5
  done
  for pid in ${OLD_PIDS}; do
    if kill -0 "${pid}" 2>/dev/null; then
      echo "⚠ Force-killing lingering API PID ${pid}..."
      kill -9 "${pid}" 2>/dev/null || true
    fi
  done
fi

if [ "${START_MJS_RUNNING}" -eq 1 ] && [ -n "${OLD_PIDS}" ]; then
  echo "▶ Waiting for scripts/start.mjs to respawn the API server..."
else
  if [ "${START_MJS_RUNNING}" -eq 1 ]; then
    echo "⚠ scripts/start.mjs is running but no API server PID was alive (likely halted after crash loop); starting API server directly..."
  else
    echo "▶ Starting API server directly in background (log: ${LOG_FILE})..."
  fi
  nohup pnpm exec tsx src/server/index.ts >> "${LOG_FILE}" 2>&1 &
fi

API_AUTH_VAL="${PIPELINE_API_AUTH:-$(read_env_var PIPELINE_API_AUTH)}"
API_TOKEN_VAL="${PIPELINE_API_TOKEN:-$(read_env_var PIPELINE_API_TOKEN)}"
API_TOKEN_FILE_VAL="${PIPELINE_API_TOKEN_FILE:-$(read_env_var PIPELINE_API_TOKEN_FILE)}"
DB_DIR_VAL="${PIPELINE_DB_DIR:-$(read_env_var PIPELINE_DB_DIR)}"
if [ -z "${API_TOKEN_FILE_VAL}" ]; then
  API_TOKEN_FILE_VAL="${DB_DIR_VAL:-${REPO_ROOT}/db}/api-token"
fi
if [ -z "${API_TOKEN_VAL}" ] && [ -f "${API_TOKEN_FILE_VAL}" ]; then
  API_TOKEN_VAL="$(tr -d '[:space:]' < "${API_TOKEN_FILE_VAL}" || true)"
fi

CURL_AUTH_ARGS=(-H "x-pipeline-client: ui")
if ! [[ "${API_AUTH_VAL,,}" =~ ^(off|0|false|no|disabled?)$ ]] && [ -n "${API_TOKEN_VAL}" ]; then
  CURL_AUTH_ARGS+=(-H "x-pipeline-token: ${API_TOKEN_VAL}")
fi

find_new_api_pids() {
  local current
  current="$(pgrep -f 'src/server/index\.ts' || true)"
  local pid old is_old
  for pid in ${current}; do
    is_old=0
    for old in ${OLD_PIDS}; do
      if [ "${pid}" = "${old}" ]; then
        is_old=1
        break
      fi
    done
    if [ "${is_old}" -eq 0 ]; then
      echo "${pid}"
    fi
  done
}

HEALTH_BODY=""
NEW_PIDS=""
FALLBACK_STARTED=0
WAIT_START="$(date +%s)"
DEADLINE=$(( WAIT_START + TIMEOUT_SEC ))
while [ "$(date +%s)" -lt "${DEADLINE}" ]; do
  NEW_PIDS="$(find_new_api_pids)"
  if [ -z "${NEW_PIDS}" ] && [ "${START_MJS_RUNNING}" -eq 1 ] && [ "${FALLBACK_STARTED}" -eq 0 ] && [ $(( $(date +%s) - WAIT_START )) -ge 12 ]; then
    echo "⚠ scripts/start.mjs did not respawn the API server within 12s; starting it directly..."
    nohup pnpm exec tsx src/server/index.ts >> "${LOG_FILE}" 2>&1 &
    FALLBACK_STARTED=1
  fi
  if [ -n "${NEW_PIDS}" ]; then
    RESP="$(curl -sS --max-time 2 "${CURL_AUTH_ARGS[@]}" -w $'\n%{http_code}' "http://127.0.0.1:${API_PORT}/api/health" 2>/dev/null || true)"
    CODE="${RESP##*$'\n'}"
    if [ "${CODE}" = "200" ]; then
      HEALTH_BODY="${RESP%$'\n'*}"
      break
    fi
  fi
  sleep 1
done

if [ -z "${HEALTH_BODY}" ]; then
  echo "✖ Timed out after ${TIMEOUT_SEC}s waiting for new API server on :${API_PORT}. Last log lines:" >&2
  if [ -f "${LOG_FILE}" ]; then
    tail -n 30 "${LOG_FILE}" >&2 || true
  fi
  exit 1
fi

echo "✔ API server restarted on :${API_PORT}"
echo "  Commit : $(git log -1 --oneline)"
echo "  API PID: $(echo "${NEW_PIDS}" | tr '\n' ' ')"
echo "  Health : ${HEALTH_BODY}"
echo "  Daemons: vite=$(pgrep -f 'vite/bin/vite\.js' | tr '\n' ',' | sed 's/,$//' || true) cloudflared=$(pgrep -x cloudflared | tr '\n' ',' | sed 's/,$//' || true) ollama=$(pgrep -x ollama | tr '\n' ',' | sed 's/,$//' || true)"

UI_PORT="${PIPELINE_UI_PORT:-$(read_env_var PIPELINE_UI_PORT)}"
UI_PORT="${UI_PORT:-5173}"
if pgrep -f 'vite/bin/vite\.js' >/dev/null 2>&1; then
  UI_PROXY_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 -H "x-pipeline-client: ui" "http://127.0.0.1:${UI_PORT}/api/health" 2>/dev/null || true)"
  if [ "${UI_PROXY_CODE}" = "401" ]; then
    echo "⚠ Running Vite process on :${UI_PORT} is not injecting x-pipeline-token (likely started with PIPELINE_UI_HOST=0.0.0.0)."
    echo "  Re-run 'python3 deploy/colab/start.py --tunnel' once so Vite restarts on 127.0.0.1."
  fi
fi
