#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Configure, authenticate & persist GitHub CLI (`gh`) auth for agent_pipline
# on headless environments (e.g. Google Colab).
#
# - Restores ~/.config/gh/hosts.yml from Google Drive when available.
# - Authenticates non-interactively if --token, PIPELINE_GH_TOKEN, or GH_TOKEN
#   is provided (env or .env).
# - Otherwise runs headless device-code login (`BROWSER=true gh auth login`)
#   with clear instructions for Colab terminals.
# - Backs up ~/.config/gh/hosts.yml to Google Drive so `gh pr create` survives
#   Colab runtime resets, and runs `gh auth setup-git` + `gh auth status`.
#
# Usage:
#   pnpm colab:github-auth                      # restore or interactive device login
#   pnpm colab:github-auth -- --token ghp_xxx   # non-interactive PAT login
#   pnpm colab:github-auth -- --status          # check auth status only
#   pnpm colab:github-auth -- --force           # re-authenticate even if logged in
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

TOKEN_ARG=""
STATUS_ONLY=0
FORCE_LOGIN=0
RESTORE_ONLY=0
DRIVE_ROOT="/content/drive/MyDrive"
DRIVE_SECRETS_DIR="${PIPELINE_DRIVE_SECRETS_DIR:-${DRIVE_ROOT}/agent_pipline_secrets}"
GH_HOSTS="${HOME}/.config/gh/hosts.yml"
DRIVE_GH_HOSTS="${DRIVE_SECRETS_DIR}/gh-hosts.yml"

while [ $# -gt 0 ]; do
  case "$1" in
    --)
      shift
      ;;
    --token)
      [ $# -ge 2 ] || { echo "✖ --token requires a value" >&2; exit 2; }
      TOKEN_ARG="$2"
      shift 2
      ;;
    --status)
      STATUS_ONLY=1
      shift
      ;;
    --force)
      FORCE_LOGIN=1
      shift
      ;;
    --restore-only)
      RESTORE_ONLY=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bash deploy/colab/setup_github_auth.sh [OPTIONS]

Options:
  --token <pat>   Authenticate non-interactively with a GitHub Personal Access Token
  --status        Verify current gh auth status without prompting to log in
  --restore-only  Non-interactive restore from Drive or PIPELINE_GH_TOKEN/GH_TOKEN only
  --force         Re-authenticate even if gh is already logged in
  -h, --help      Show this help message
EOF
      exit 0
      ;;
    *)
      echo "✖ Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if ! command -v gh >/dev/null 2>&1; then
  echo "✖ GitHub CLI (gh) is not installed. Run deploy/colab/setup.sh or install gh first." >&2
  exit 1
fi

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

DRIVE_MOUNTED=0
if [ -d "${DRIVE_ROOT}" ] || [ -d "${DRIVE_SECRETS_DIR}" ]; then
  DRIVE_MOUNTED=1
fi

# 1. Auto-restore gh auth from Google Drive when local hosts.yml is missing
if [ "${FORCE_LOGIN}" -eq 0 ] && [ ! -f "${GH_HOSTS}" ] && [ -f "${DRIVE_GH_HOSTS}" ]; then
  mkdir -p "$(dirname "${GH_HOSTS}")"
  cp "${DRIVE_GH_HOSTS}" "${GH_HOSTS}"
  chmod 600 "${GH_HOSTS}"
  echo "✔ Restored gh CLI auth from Google Drive (${DRIVE_GH_HOSTS})"
fi

backup_to_drive() {
  if [ "${DRIVE_MOUNTED}" -eq 1 ] && [ -f "${GH_HOSTS}" ]; then
    mkdir -p "${DRIVE_SECRETS_DIR}"
    cp "${GH_HOSTS}" "${DRIVE_GH_HOSTS}"
    echo "✔ Backed up gh CLI auth to Google Drive (${DRIVE_GH_HOSTS})"
  fi
}

if [ "${STATUS_ONLY}" -eq 1 ]; then
  gh auth status
  exit $?
fi

# 2. Check if already authenticated
if [ "${FORCE_LOGIN}" -eq 0 ] && gh auth status >/dev/null 2>&1; then
  echo "✔ GitHub CLI is already authenticated."
  gh auth setup-git >/dev/null 2>&1 || true
  backup_to_drive
  gh auth status
  exit 0
fi

# 3. Non-interactive token login when --token / PIPELINE_GH_TOKEN / GH_TOKEN is available
TOKEN_VAL="${TOKEN_ARG:-${PIPELINE_GH_TOKEN:-${GH_TOKEN:-}}}"
if [ -z "${TOKEN_VAL}" ]; then
  TOKEN_VAL="$(read_env_var PIPELINE_GH_TOKEN)"
fi
if [ -z "${TOKEN_VAL}" ]; then
  TOKEN_VAL="$(read_env_var GH_TOKEN)"
fi

if [ -n "${TOKEN_VAL}" ]; then
  echo "▶ Authenticating GitHub CLI non-interactively via token..."
  printf '%s\n' "${TOKEN_VAL}" | gh auth login -h github.com -p ssh --with-token
elif [ "${RESTORE_ONLY}" -eq 1 ]; then
  exit 0
else
  echo ""
  echo "================================================================================"
  echo "GitHub CLI headless login (Colab):"
  echo "  1. Copy the 8-character one-time code printed below."
  echo "  2. Open https://github.com/login/device in your local browser and authorize."
  echo "  3. Press Enter here and wait for 'Authentication complete' (do NOT press Ctrl+C)."
  echo "================================================================================"
  echo ""
  BROWSER=true gh auth login -h github.com -p ssh --skip-ssh-key -w
fi

# 4. Configure git credential integration, back up to Drive, and verify
gh auth setup-git >/dev/null 2>&1 || true
backup_to_drive

echo ""
gh auth status
echo "✔ GitHub CLI authentication ready for PR creation!"
