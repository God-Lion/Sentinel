#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Configure GitHub SSH push access for agent_pipline (Colab / Linux)
#
# - Uses an existing ~/.ssh/id_ed25519_github (or ~/.ssh/id_ed25519) key, or
#   generates a new ed25519 key dedicated to synthetic-brain on this runtime.
# - Configures ~/.ssh/config for github.com with IdentitiesOnly=yes and
#   StrictHostKeyChecking=accept-new, and seeds ~/.ssh/known_hosts.
# - Switches the repo's `origin` remote from HTTPS to git@github.com:...
# - Sets PIPELINE_GIT_SSH_REMOTE=1 in .env and push.autoSetupRemote=true in git.
#
# Usage:
#   pnpm colab:github-ssh          # generate/configure key, switch origin to SSH, print pubkey
#   pnpm colab:github-ssh -- --test  # also verify `ssh -T git@github.com`
# ==============================================================================

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
cd "${REPO_ROOT}"

RUN_TEST=0
KEY_PATH="${PIPELINE_SSH_KEY_PATH:-${HOME}/.ssh/id_ed25519_github}"

while [ $# -gt 0 ]; do
  case "$1" in
    --)
      shift
      ;;
    --test)
      RUN_TEST=1
      shift
      ;;
    --key)
      [ $# -ge 2 ] || { echo "✖ --key requires a path" >&2; exit 2; }
      KEY_PATH="$2"
      shift 2
      ;;
    -h|--help)
      echo "Usage: bash deploy/colab/setup_github_ssh.sh [--key <path>] [--test]"
      exit 0
      ;;
    *)
      echo "✖ Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

mkdir -p "${HOME}/.ssh"
chmod 700 "${HOME}/.ssh"

# Prefer existing user key if the default dedicated key doesn't exist yet
if [ ! -f "${KEY_PATH}" ] && [ "${KEY_PATH}" = "${HOME}/.ssh/id_ed25519_github" ] && [ -f "${HOME}/.ssh/id_ed25519" ]; then
  KEY_PATH="${HOME}/.ssh/id_ed25519"
fi

if [ ! -f "${KEY_PATH}" ]; then
  echo "▶ Generating SSH key at ${KEY_PATH}..."
  ssh-keygen -t ed25519 -C "synthetic-brain@agent_pipline" -f "${KEY_PATH}" -N ""
else
  echo "✔ Using existing SSH key at ${KEY_PATH}"
fi
chmod 600 "${KEY_PATH}"
[ -f "${KEY_PATH}.pub" ] && chmod 644 "${KEY_PATH}.pub"

# Seed github.com host key so automated git push never prompts interactively
KNOWN_HOSTS="${HOME}/.ssh/known_hosts"
touch "${KNOWN_HOSTS}"
chmod 644 "${KNOWN_HOSTS}"
if ! grep -q "github.com" "${KNOWN_HOSTS}" 2>/dev/null; then
  echo "▶ Adding github.com to ${KNOWN_HOSTS}..."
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
  echo "✔ Added github.com block to ${SSH_CONFIG}"
else
  echo "✔ ${SSH_CONFIG} already has a Host github.com block"
fi

# Switch origin remote from HTTPS to SSH
CURRENT_URL="$(git remote get-url origin 2>/dev/null || true)"
if [[ "${CURRENT_URL}" =~ ^https://github\.com/([^/]+/[^/.]+)(\.git)?$ ]]; then
  SLUG="${BASH_REMATCH[1]}"
  SSH_URL="git@github.com:${SLUG}.git"
  git remote set-url origin "${SSH_URL}"
  echo "✔ Switched origin remote: ${CURRENT_URL} -> ${SSH_URL}"
elif [[ "${CURRENT_URL}" == git@github.com:* ]]; then
  echo "✔ origin already uses SSH: ${CURRENT_URL}"
else
  echo "⚠ Leaving origin unchanged (${CURRENT_URL:-none})"
fi

# Ensure git identity & auto-upstream
git config user.name "${PIPELINE_GIT_AUTHOR_NAME:-synthetic-brain}"
git config user.email "${PIPELINE_GIT_AUTHOR_EMAIL:-synthetic-brain@users.noreply.github.com}"
git config push.autoSetupRemote true

# Persist PIPELINE_GIT_SSH_REMOTE=1 in .env
if [ -f "${REPO_ROOT}/.env" ]; then
  if grep -Eq '^[[:space:]]*PIPELINE_GIT_SSH_REMOTE=' "${REPO_ROOT}/.env"; then
    sed -i.bak -E 's/^[[:space:]]*PIPELINE_GIT_SSH_REMOTE=.*/PIPELINE_GIT_SSH_REMOTE=1/' "${REPO_ROOT}/.env" && rm -f "${REPO_ROOT}/.env.bak"
  else
    echo "PIPELINE_GIT_SSH_REMOTE=1" >> "${REPO_ROOT}/.env"
  fi
fi

if [ -f "${KEY_PATH}.pub" ]; then
  echo ""
  echo "================================================================================"
  echo "Add this public SSH key to GitHub:"
  echo "  • Account key : https://github.com/settings/ssh/new"
  echo "  • Or Deploy key (with write access): https://github.com/God-Lion/agent_pipline/settings/keys/new"
  echo "================================================================================"
  cat "${KEY_PATH}.pub"
  echo "================================================================================"
fi

if [ "${RUN_TEST}" -eq 1 ]; then
  echo ""
  echo "▶ Testing SSH connection to github.com..."
  # GitHub returns exit code 1 on successful auth ("Hi <user>! You've successfully authenticated...")
  SSH_OUT="$(ssh -o BatchMode=yes -T git@github.com 2>&1 || true)"
  echo "${SSH_OUT}"
  if echo "${SSH_OUT}" | grep -qi "successfully authenticated"; then
    echo "✔ GitHub SSH authentication verified!"
  else
    echo "✖ GitHub SSH authentication failed. Add the public key above to GitHub, then re-run: pnpm colab:github-ssh -- --test" >&2
    exit 1
  fi
fi
