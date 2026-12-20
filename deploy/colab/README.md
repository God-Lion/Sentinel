# Running `agent_pipline` in Google Colab

This folder provides a reproducible setup and launcher for running `agent_pipline` on a Colab GPU runtime (T4, L4, or A100).

## Cell 1 — Clone & Setup

```bash
%%bash
git clone https://github.com/God-Lion/agent_pipline.git /content/agent_pipline
cd /content/agent_pipline
# Optional: pass GEMINI_API_KEY="your-key" to use Gemini as the frontier brain;
# leave unset to run 100% locally via Ollama.
bash deploy/colab/setup.sh
```

`setup.sh` installs Node.js 22, `pnpm@10.32.1`, Ollama, `cloudflared`, workspace dependencies, optional Sherpa-ONNX STT/TTS voice models (`INSTALL_VOICE_MODELS=0` to skip), pulls `gemma4:12b` (primary/local SLM) and `qwen3:8b` (secondary SLM) by default, and generates `.env` with `PIPELINE_UI_HOST=127.0.0.1` and `PIPELINE_ALLOWED_HOSTS=*`.

## Cell 2 — Launch UI

### Option A: Public Browser Link via Cloudflare Tunnel (recommended)

```python
!python3 /content/agent_pipline/deploy/colab/start.py --tunnel
```

Wait for `🎉 LIVE BROWSER LINK: https://....trycloudflare.com` and open it in Chrome while keeping the cell running.

> **Note:** `PIPELINE_SELF_IMPROVEMENT` is enforced off (`0`) on Colab by default. Pass `--enable-self-improvement` to `start.py` to opt in and allow `PIPELINE_SELF_IMPROVEMENT=1` from `.env`.

### Option B: Inline Colab Iframe

```python
!python3 /content/agent_pipline/deploy/colab/start.py --iframe
```

### Option C: Local-Only (No Quick Tunnel)

Use this when `trycloudflare.com` DNS is degraded or when using `colab ssh` port-forwarding / a named Cloudflare Tunnel:

```python
!python3 /content/agent_pipline/deploy/colab/start.py --no-tunnel
```

## Cell 3 — Switching Models, Optional Colibri CUDA, & Logs

- **Inspect logs & GPU state:**
  ```bash
  %%bash
  tail -n 30 /content/pipeline.log
  curl -s -H "x-pipeline-client: ui" -H "x-pipeline-token: $(cat /content/agent_pipline/db/api-token)" http://127.0.0.1:8787/api/health
  ollama ps
  nvidia-smi
  ```
- **Switch Ollama models:** pull the new models (`ollama pull <model>`), update `PRIMARY_SLM_MODEL` / `SECONDARY_SLM_MODEL` / `LOCAL_LLM_MODEL` in `/content/agent_pipline/.env`, and re-run Cell 2 (`start.py` automatically stops old `vite`, server, and `cloudflared` processes).
- **Optional Colibri CUDA backend:** clone `https://github.com/JustVugg/colibri.git`, build with `make qwen36 CUDA=1 CUDA_ARCH=native`, start `openai_server.py` on `:8000`, and point `PRIMARY_SLM_BASE_URL=http://127.0.0.1:8000/v1` and `COLI_CUDA=1` in `.env`.

## Cell 4 — Sync & Parse Colab Logs Locally (Windows)

1. In Colab, run the Google Drive log-sync cell (copies `/content/pipeline.log`, `/content/ollama.log`, and `/content/agent_pipline/logs/*.log` into `MyDrive/agent_pipline_logs`).
2. On Windows PowerShell, pull and summarize the logs locally into `./colab-logs/` (`summary.md`, `parsed_logs.json`, and `raw/`):
   ```powershell
   # One-time pull & parse
   python .\scripts\pull_colab_logs.py --source-dir "G:\My Drive\agent_pipline_logs"

   # Continuous polling every 15 seconds while iterating on Colab
   python .\scripts\pull_colab_logs.py --source-dir "G:\My Drive\agent_pipline_logs" --watch 15
   ```

## Updating Code & Restarting Only the API Server on Colab

After pushing commits to GitHub, pull and restart only the API server (`src/server/index.ts`) from `colab ssh` (or a notebook `%%bash` cell) without dropping the Vite UI, the live `trycloudflare.com` tunnel, or models loaded in Ollama VRAM:

```bash
bash /content/agent_pipline/deploy/colab/update.sh
```

Or from `/content/agent_pipline`:

```bash
pnpm colab:update
```

To also restart Ollama with updated GPU context/KV-cache settings (`OLLAMA_CONTEXT_LENGTH=16384`, `OLLAMA_KV_CACHE_TYPE=q8_0`, `VOICE_SLM_PROVIDER=primary`, `CLASSIFY_SLM_PROVIDER=secondary`, `PIPELINE_CHAT_THINKING=auto`, `PIPELINE_WORKSPACE=/content/agent_pipline`, `*_ALLOWED_ROOTS=/content/agent_pipline`, `PIPELINE_GRAPH_LIVE_REFRESH=1`, `PIPELINE_SELF_IMPROVEMENT=0` by default, and raised GPU chat snapshot budgets) and refresh the Graphify code graph while keeping Vite and the Cloudflare tunnel alive:

```bash
pnpm --dir /content/agent_pipline colab:update -- --restart-ollama --refresh-graph
```

To opt in to self-improvement (leaving `PIPELINE_SELF_IMPROVEMENT` as configured in `.env`), pass `--enable-self-improvement`:

```bash
pnpm --dir /content/agent_pipline colab:update -- --restart-ollama --refresh-graph --enable-self-improvement
```

## SSH Access via Named Cloudflare Tunnel

To enable key-only `root` SSH on the Colab VM alongside `start.py --tunnel` and `update.sh` (without modifying either script):

```bash
%%bash
cd /content/agent_pipline
# Optional: set CF_SSH_TOKEN and CF_SSH_HOST in Colab Secrets or env
bash deploy/colab/setup_ssh_tunnel.sh
# or: pnpm colab:ssh
```

On Windows PowerShell, either pull the key automatically from Google Drive and connect:

```powershell
.\deploy\colab\ssh.ps1 -HostName "ssh.example.com"
# Uses G:\My Drive\colab_ssh\id_ed25519 -> ~/.ssh/colab_id_ed25519 (pass -KeepDriveKey to keep the Drive copy)
```

Or save the printed key manually:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.ssh" | Out-Null
notepad "$env:USERPROFILE\.ssh\colab_id_ed25519"
# Paste the printed key, save, then run the ssh command printed by setup_ssh_tunnel.sh
```

## Exporting Session State Before a Colab Runtime Reset

Bundle WAL-safe snapshots of `db/{board,chat,memory,lessons,preferences,run_state,schedules,improvement}.db`, recent secret-redacted `logs/*.log` (plus `/content/{pipeline,ollama}.log` when present), `git status`/`HEAD`, and a SHA-256 `manifest.json` into a `.tar.gz` archive (excluding `.env` and `db/api-token`):

```bash
# Create bundle in db/exports/ and optionally copy to Google Drive
bash /content/agent_pipline/scripts/export_session_bundle.sh --label colab --drive /content/drive/MyDrive/agent_pipline_sessions
```

Or download directly from the running API server:

```bash
curl -fL -H "x-pipeline-client: ui" http://127.0.0.1:8787/api/session/export -o session-bundle.tar.gz
```
