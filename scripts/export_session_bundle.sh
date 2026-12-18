#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Deterministic Colab / Local Session-State Bundle Exporter
#
# Bundles WAL-safe snapshots of db/{board,chat,memory,lessons,preferences,
# run_state,schedules,improvement}.db, recent sanitized logs/*.log (plus Colab
# /content/{pipeline,ollama}.log when present), git status/HEAD, and a SHA-256
# manifest into a `.tar.gz` archive — strictly excluding `.env` and secrets.
#
# Usage:
#   bash scripts/export_session_bundle.sh
#   bash scripts/export_session_bundle.sh --label colab --drive /content/drive/MyDrive/agent_pipline_sessions
# ==============================================================================

if [ -d /tools/node/bin ] && [[ ":${PATH}:" != *":/tools/node/bin:"* ]]; then
  export PATH="/tools/node/bin:${PATH}"
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

exec pnpm exec tsx "${REPO_ROOT}/scripts/export_session_bundle.ts" "$@"
