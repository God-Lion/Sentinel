#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Configure & persist GitHub SSH (+ gh CLI) access for agent_pipline on Colab
#
# - Automatically restores your SSH key & gh auth from Google Drive
#   (/content/drive/MyDrive/agent_pipline_secrets) when Drive is mounted, so you
#   never have to re-add an SSH key to GitHub after a Colab runtime reset.
# - Automatically backs up your SSH key & gh auth to Google Drive once created.
# - Configures ~/.ssh/config for github.com, seeds ~/.ssh/known_hosts, switches
#   `origin` to git@github.com:..., sets synthetic-brain git identity, and sets
#   push.autoSetupRemote=true.
#
# Usage:
#   pnpm colab:github-ssh                # configure/generate/backup key & print pubkey
#   pnpm colab:github-ssh -- --test      # also verify `ssh -T git@github.com`
#   bash deploy/colab/setup_github_ssh.sh --restore-only  # silent auto-restore hook
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

RUN_TEST=0
RESTORE_ONLY=0
KEY_PATH="${PIPELINE_SSH_KEY_PATH:-${HOME}/.ssh/id_ed25519_github}"
DRIVE_ROOT="/content/drive/MyDrive"
DRIVE_SECRETS_DIR="${PIPELINE_DRIVE_SECRETS_DIR:-${DRIVE_ROOT}/agent_pipline_secrets}"

while [ $# -gt 0 ]; do
  case "$1" in
    --)
      shift
      ;;
    --test)
      RUN_TEST=1
      shift
      ;;
    --restore-only)
      RESTORE_ONLY=1
      shift
      ;;
    --key)
      [ $# -ge 2 ] || { echo "✖ --key requires a path" >&2; exit 2; }
      KEY_PATH="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: bash deploy/colab/setup_github_ssh.sh [--key <path>] [--test] [--restore-only]"
      exit 0
      ;;
    *)
      echo "✖ Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

KEY_BASENAME="$(basename "${KEY_PATH}")"
DRIVE_MOUNTED=0
if [ -d "${DRIVE_ROOT}" ] || [ -d "${DRIVE_SECRETS_DIR}" ]; then
  DRIVE_MOUNTED=1
fi

# Prefer existing user key if the default dedicated key doesn't exist locally or on Drive
if [ ! -f "${KEY_PATH}" ] \
  && [ "${KEY_PATH}" = "${HOME}/.ssh/id_ed25519_github" ] \
  && [ ! -f "${DRIVE_SECRETS_DIR}/id_ed25519_github" ] \
  && [ -f "${HOME}/.ssh/id_ed25519" ]; then
  KEY_PATH="${HOME}/.ssh/id_ed25519"
  KEY_BASENAME="$(basename "${KEY_PATH}")"
fi

DRIVE_KEY="${DRIVE_SECRETS_DIR}/${KEY_BASENAME}"
DRIVE_PUB="${DRIVE_SECRETS_DIR}/${KEY_BASENAME}.pub"
GH_HOSTS="${HOME}/.config/gh/hosts.yml"
DRIVE_GH_HOSTS="${DRIVE_SECRETS_DIR}/gh-hosts.yml"

# In --restore-only mode, exit silently unless a saved Drive key or local key exists
if [ "${RESTORE_ONLY}" -eq 1 ] && [ ! -f "${KEY_PATH}" ] && [ ! -f "${DRIVE_KEY}" ]; then
  exit 0
fi

mkdir -p "${HOME}/.ssh"
chmod 700 "${HOME}/.ssh"

RESTORED_FROM_DRIVE=0
if [ ! -f "${KEY_PATH}" ] && [ -f "${DRIVE_KEY}" ]; then
  cp "${DRIVE_KEY}" "${KEY_PATH}"
  [ -f "${DRIVE_PUB}" ] && cp "${DRIVE_PUB}" "${KEY_PATH}.pub"
  RESTORED_FROM_DRIVE=1
  echo "✔ Restored GitHub SSH key from Google Drive (${DRIVE_KEY})"
elif [ ! -f "${KEY_PATH}" ]; then
  echo "▶ Generating SSH key at ${KEY_PATH}..."
  ssh-keygen -t ed25519 -C "synthetic-brain@agent_pipline" -f "${KEY_PATH}" -N ""
else
  [ "${RESTORE_ONLY}" -eq 0 ] && echo "✔ Using existing SSH key at ${KEY_PATH}"
fi

chmod 600 "${KEY_PATH}"
[ -f "${KEY_PATH}.pub" ] && chmod 644 "${KEY_PATH}.pub"

# Backup SSH key to Google Drive if mounted and not yet backed up
if [ "${DRIVE_MOUNTED}" -eq 1 ]; then
  mkdir -p "${DRIVE_SECRETS_DIR}"
  if [ ! -f "${DRIVE_KEY}" ]; then
    cp "${KEY_PATH}" "${DRIVE_KEY}"
    [ -f "${KEY_PATH}.pub" ] && cp "${KEY_PATH}.pub" "${DRIVE_PUB}"
    echo "✔ Backed up GitHub SSH key to Google Drive (${DRIVE_KEY})"
  fi

  # Also restore or back up gh CLI auth so `gh pr create` survives Colab resets
  if [ ! -f "${GH_HOSTS}" ] && [ -f "${DRIVE_GH_HOSTS}" ]; then
    mkdir -p "$(dirname "${GH_HOSTS}")"
    cp "${DRIVE_GH_HOSTS}" "${GH_HOSTS}"
    chmod 600 "${GH_HOSTS}"
    echo "✔ Restored gh CLI auth from Google Drive (${DRIVE_GH_HOSTS})"
  elif [ -f "${GH_HOSTS}" ] && [ ! -f "${DRIVE_GH_HOSTS}" ]; then
    cp "${GH_HOSTS}" "${DRIVE_GH_HOSTS}"
    echo "✔ Backed up gh CLI auth to Google Drive (${DRIVE_GH_HOSTS})"
  fi
fi

# Seed github.com host key so automated git push never prompts interactively
KNOWN_HOSTS="${HOME}/.ssh/known_hosts"
touch "${KNOWN_HOSTS}"
chmod 644 "${KNOWN_HOSTS}"
if ! grep -q "github.com" "${KNOWN_HOSTS}" 2>/dev/null; then
  [ "${RESTORE_ONLY}" -eq 0 ] && echo "▶ Adding github.com to ${KNOWN_HOSTS}..."
  ssh-keyscan -t ed25519,rsa github.com >> "${KNOWN_HOSTS}" 2>/dev/null || true
fi

# Configure ~/.ssh/config for github.com
SSH_CONFIG="${HOME}/.ssh/config"
touch "${SSH_CONFIG}"
chmod 600 "${SSH_CONFIG}"
if ! grep -Eq '^[[:space:]]*Host[[:space:]]+github\.com([[:space:]]|$)' "${SSH_CONFIG}"; then
  cat <<EOF >> "${SSH_CONFIG}"

Host github.com
  HostName github.com
  User git
  IdentityFile ${KEY_PATH}
  IdentitiesOnly yes
  StrictHostKeyChecking accept-new
EOF
  [ "${RESTORE_ONLY}" -eq 0 ] && echo "✔ Added github.com block to ${SSH_CONFIG}"
fi

# Switch origin remote from HTTPS to SSH
CURRENT_URL="$(git remote get-url origin 2>/dev/null || true)"
if [[ "${CURRENT_URL}" =~ ^https://github\.com/([^/]+/[^/.]+)(\.git)?$ ]]; then
  SLUG="${BASH_REMATCH[1]}"
  SSH_URL="git@github.com:${SLUG}.git"
  git remote set-url origin "${SSH_URL}"
  echo "✔ Switched origin remote: ${CURRENT_URL} -> ${SSH_URL}"
elif [[ "${CURRENT_URL}" == git@github.com:* ]]; then
  [ "${RESTORE_ONLY}" -eq 0 ] && echo "✔ origin already uses SSH: ${CURRENT_URL}"
fi

# Ensure git identity & auto-upstream
git config user.name "${PIPELINE_GIT_AUTHOR_NAME:-synthetic-brain}"
git config user.email "${PIPELINE_GIT_AUTHOR_EMAIL:-synthetic-brain@users.noreply.github.com}"
git config push.autoSetupRemote true

# Persist PIPELINE_GIT_SSH_REMOTE=1 in .env (skip rewrite when already set to avoid triggering Vite/server reloads)
if [ -f "${REPO_ROOT}/.env" ]; then
  if grep -Eq '^[[:space:]]*PIPELINE_GIT_SSH_REMOTE=1([[:space:]]*$|[[:space:]]+#)' "${REPO_ROOT}/.env"; then
    :
  elif grep -Eq '^[[:space:]]*PIPELINE_GIT_SSH_REMOTE=' "${REPO_ROOT}/.env"; then
    sed -i.bak -E 's/^[[:space:]]*PIPELINE_GIT_SSH_REMOTE=.*/PIPELINE_GIT_SSH_REMOTE=1/' "${REPO_ROOT}/.env" && rm -f "${REPO_ROOT}/.env.bak"
  else
    echo "PIPELINE_GIT_SSH_REMOTE=1" >> "${REPO_ROOT}/.env"
  fi
fi

if [ "${RESTORE_ONLY}" -eq 0 ] && [ "${RESTORED_FROM_DRIVE}" -eq 0 ] && [ -f "${KEY_PATH}.pub" ]; then
  echo ""
  echo "================================================================================"
  echo "Add this public SSH key to GitHub (one time only):"
  echo "  • Account key : https://github.com/settings/ssh/new"
  echo "  • Or Deploy key (with write access): https://github.com/God-Lion/agent_pipline/settings/keys/new"
  echo "================================================================================"
  cat "${KEY_PATH}.pub"
  echo "================================================================================"
fi

if [ "${RUN_TEST}" -eq 1 ]; then
  echo ""
  echo "▶ Testing SSH connection to github.com..."
  SSH_OUT="$(ssh -o BatchMode=yes -T git@github.com 2>&1 || true)"
  echo "${SSH_OUT}"
  if echo "${SSH_OUT}" | grep -qi "successfully authenticated"; then
    echo "✔ GitHub SSH authentication verified!"
  else
    echo "✖ GitHub SSH authentication failed. Add the public key above to GitHub, then re-run: pnpm colab:github-ssh -- --test" >&2
    exit 1
  fi
fi
