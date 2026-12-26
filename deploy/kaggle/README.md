# Running Sentinel standalone on a Kaggle Notebook

Sentinel's UI no longer imports the sibling SeraFort platform packages, so a
plain clone of this repository is enough on Kaggle. The notebook runs Sentinel
as a **single production bundle** (`dist/server/index.js` serves both the built
React UI and `/api`) and exposes it through a Cloudflare Quick Tunnel.

## Requirements

- Kaggle notebook with **Internet enabled** (Settings → Internet; requires a
  phone-verified Kaggle account).
- An LLM provider key, e.g. `GEMINI_API_KEY` (default `LLM_PROVIDER=gemini`) or
  `DEEPSEEK_API_KEY` with `LLM_PROVIDER=deepseek`.
- A GPU is not required when using a hosted LLM provider.

## Cell 1 — Get the code

```bash
%%bash
cd /kaggle/working
git clone https://github.com/God-Lion/Sentinel.git Sentinel
# Or upload/clone your fork to /kaggle/working/Sentinel instead.
# (If the repository is private, clone with a GitHub PAT:
#  https://<user>:<token>@github.com/God-Lion/Sentinel.git)
```

## Cell 2 — Install Node, pnpm, dependencies, and build

```bash
%%bash
cd /kaggle/working/Sentinel
GEMINI_API_KEY="your-key-here" bash deploy/kaggle/setup.sh
```

For DeepSeek:

```bash
%%bash
cd /kaggle/working/Sentinel
LLM_PROVIDER=deepseek DEEPSEEK_API_KEY="your-key-here" bash deploy/kaggle/setup.sh
```

`setup.sh` installs Node.js 22, `pnpm@10.32.1`, and `cloudflared` into local
paths, runs `pnpm install`, writes a standalone `.env` (with `PIPELINE_ALLOWED_HOSTS=*`,
`PIPELINE_API_AUTH=on`, and random production secrets), then runs
`vite build` and `pnpm build` so `dist/` contains both the UI and the server.
If `.env` already exists it is kept and only missing required keys are added.

## Cell 3 — Start Sentinel and open the link

```bash
!python3 /kaggle/working/Sentinel/deploy/kaggle/start.py
```

Wait for:

```text
LIVE BROWSER LINK: https://<random>.trycloudflare.com/?token=<bootstrap-token>
```

Open that link in Chrome while keeping the cell running. The one-time token
sets an `HttpOnly` session cookie and redirects to the UI. Do not share the
link.

- After editing code/pulling updates, use `--rebuild`:
  `!python3 /kaggle/working/Sentinel/deploy/kaggle/start.py --rebuild`
- To run without a tunnel (e.g. for debugging):
  `!python3 /kaggle/working/Sentinel/deploy/kaggle/start.py --no-tunnel`
- Logs: `/kaggle/working/Sentinel/logs/kaggle-pipeline.log`
- State (SQLite databases): `/kaggle/working/Sentinel/db/`

## Troubleshooting

- **`Failed to resolve import "@serafort/ui-tokens/css"`**: you are on an older
  checkout or a worktree; pull the latest code where Sentinel's UI is
  self-contained.
- **Tunnel unavailable**: if `trycloudflare.com` is blocked, install/use another
  tunnel such as `ngrok http 8787` or Pinggy, and open
  `https://<your-tunnel-host>/?token=$(cat /kaggle/working/Sentinel/db/api-token)`.
  `PIPELINE_ALLOWED_HOSTS=*` is already set for tunnel hosts.
- **Provider key missing**: edit `/kaggle/working/Sentinel/.env` and restart
  Cell 3.
- **Notebook stops when the cell finishes**: Cell 3 must stay running while you
  use the UI. Kaggle also stops sessions after inactivity and has a maximum
  session duration; state in `/kaggle/working/Sentinel/db/` persists in the
  notebook output.
