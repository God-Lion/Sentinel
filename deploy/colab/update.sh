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

BRANCH=""
FORCE_INSTALL=0
API_PORT_ARG=""
TIMEOUT_SEC=60

while [ $# -gt 0 ]; do
  case "$1" in
    --branch)
      [ $# -ge 2 ] || { echo "✖ --branch requires a value" >&2; exit 2; }
      BRANCH="$2"
      shift 2
      ;;
    --install)
      FORCE_INSTALL=1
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
  --install          Force `pnpm install` even if package manifests did not change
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

echo "▶ Updating ${REPO_ROOT} from origin/${BRANCH}..."
OLD_HEAD="$(git rev-parse HEAD)"
git fetch origin "${BRANCH}"
git pull --ff-only origin "${BRANCH}"
NEW_HEAD="$(git rev-parse HEAD)"

if [ "${OLD_HEAD}" = "${NEW_HEAD}" ]; then
  echo "✔ Already up to date at $(git log -1 --oneline)"
else
  echo "✔ Updated: ${OLD_HEAD:0:7} -> $(git log -1 --oneline)"
fi

MANIFEST_CHANGED=0
if [ "${OLD_HEAD}" != "${NEW_HEAD}" ]; then
  if git diff --name-only "${OLD_HEAD}" "${NEW_HEAD}" | grep -Eq '^(package\.json|pnpm-lock\.yaml)$'; then
    MANIFEST_CHANGED=1
  fi
fi

if [ "${FORCE_INSTALL}" -eq 1 ] || [ "${MANIFEST_CHANGED}" -eq 1 ]; then
  echo "▶ Installing dependencies with pnpm..."
  pnpm install --frozen-lockfile || pnpm install
fi

if [ -f "${REPO_ROOT}/.env" ] && ! grep -Eq '^[[:space:]]*OLLAMA_MAX_LOADED_MODELS=' "${REPO_ROOT}/.env"; then
  echo "OLLAMA_MAX_LOADED_MODELS=2" >> "${REPO_ROOT}/.env"
  echo "✔ Added OLLAMA_MAX_LOADED_MODELS=2 to .env"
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
  echo "▶ Stopping API server process(es): $(echo "${OLD_PIDS}" | tr '\n' ' ')"
  pkill -TERM -f 'src/server/index\.ts' || true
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

if [ "${START_MJS_RUNNING}" -eq 1 ]; then
  echo "▶ Waiting for scripts/start.mjs to respawn the API server..."
else
  echo "▶ Starting API server directly in background (log: ${LOG_FILE})..."
  nohup pnpm exec tsx src/server/index.ts >> "${LOG_FILE}" 2>&1 &
fi

API_AUTH_VAL="${PIPELINE_API_AUTH:-$(read_env_var PIPELINE_API_AUTH)}"
API_TOKEN_VAL="${PIPELINE_API_TOKEN:-$(read_env_var PIPELINE_API_TOKEN)}"
if [ -z "${API_TOKEN_VAL}" ] && [ -f "${REPO_ROOT}/db/api-token" ]; then
  API_TOKEN_VAL="$(tr -d '[:space:]' < "${REPO_ROOT}/db/api-token" || true)"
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
DEADLINE=$(( $(date +%s) + TIMEOUT_SEC ))
while [ "$(date +%s)" -lt "${DEADLINE}" ]; do
  NEW_PIDS="$(find_new_api_pids)"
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
