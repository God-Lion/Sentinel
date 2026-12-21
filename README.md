# agent_pipline

A local-first platform that runs teams of AI agents as workflows, with a human approval gate where it matters. You give a **profile**
(a folder of agents, prompts and a workflow, written as YAML and Markdown) a task; it plans, builds in a sandboxed workspace, checks
its own work against a quality gate, and rolls back what fails. A task board, a scheduler and an "Autopilot" can run it with nobody
watching, within budgets you set.

Built on [`@google/adk`](https://github.com/google/adk-js) (TypeScript). The models can be Gemini, DeepSeek, Claude, or a model on
your own machine (LM Studio, Ollama).

## Run it

```bash
pnpm install
cp .env.example .env        # fill in a provider; every setting is listed and explained in it
pnpm start                  # typecheck (a warning only), then the API on :8787 and the UI on :5173   (--check also runs the tests first and stops if they fail; --skip-checks goes straight to the servers)
pnpm test                   # the suite (no network, no Redis, no keys; your .env is kept out of it)
pnpm typecheck
```

Only `pnpm start` is needed day to day. `pnpm server` runs the API alone, `pnpm dev` the UI alone, `pnpm evals` the offline
prompt-injection corpus.

## What is in it

| Where | What |
|---|---|
| `src/core/kernel/` | Microkernel + Lego Brick runtime: topological boot, capability/egress guard, and composable kits (`minimal`, `headless`, `full`, `daemon`). |
| `src/core/memory/` | Cognitive memory & Hippocampus bus: in-process Mnemory engine with SQLite FTS5 + `int8`-quantized hybrid vector search (`vectors.db`) and local artifact/lesson stores. |
| `src/core/pipelines/` | The workflow engine: it interprets a profile's `pipeline.yaml` (stages, routing, `repeat` loops, approval gates). Knows nothing about what a workflow is for. [README](src/core/pipelines/README.md) |
| `src/profiles/godlion/`, `src/profiles/serafort/`, `src/profiles/assistant/` | The built-in profiles (an engineering team; an enterprise one with executive sign-off; Seraph, the personal assistant). Built-in profiles are read-only in the UI; yours go in `profiles/`. |
| `src/core/app/` | The application layer: builds a profile into something runnable (agents, host operations, quality gate, schemas). |
| `src/core/server/` | The HTTP API and the service that runs initiatives (`initiative_service.ts`). |
| `src/core/board/` | The Task Board, Autopilot, goals, alerts. [README](src/core/board/README.md) |
| `src/core/scheduler/` | Cron and interval schedules. |
| `src/core/entity/` | The "entity": idle-time routines (dream, patrol, reflect, ideate, orient), health, quarantine of a broken workspace. |
| `src/core/a2a/` | The personal assistant that routes requests to the right profile. |
| `src/core/channels/` | Chat and webhooks (web, Telegram, Slack, Teams, generic). |
| `src/core/runtime/`, `src/core/tools/` | The sandbox: workspace files, bash, change journal and rollback, MCP bridge, web fetch. |
| `src/core/improvement/` | Run history, and agents proposing changes to other agents' prompts for a person to approve. |
| `src/ui/` | The React UI. It takes only `import type` from `core` (enforced by a test); code both sides run is in `src/profiles/shared/`. |

## Where state lives

SQLite files under `db/` (git-ignored): `board.db` (tasks, runs, spend, the Autopilot lease), `schedules.db`, `improvement.db` (run
history, proposals, routine cooldowns), `lessons.db`, `memory.db` (what the agents remember), `audit.db` (hash-chained audit trail),
`notes.db`, `preferences.db`, `idle.db`, and the assistant's `a2a_*.db`. Each can be moved or switched to in-process with a
`PIPELINE_*_DB` setting. Nothing needs Redis unless you ask for it (`PIPELINE_LEASE=redis`).

`scripts/purge_self_maintenance.ts` cleans run history and lessons that a runaway self-reflection loop once left behind (dry run by default).

## How it stays safe

- **The API is local and authenticated.** It listens on `127.0.0.1`, checks the origin, and every request except webhooks needs a token
  (`db/api-token`; the UI dev server adds it for you). It can also accept access tokens from the sibling Authentication service
  (`PIPELINE_AUTH_*`). Webhooks refuse requests with no secret configured.
- **Agents work in a sandbox.** Paths are confined to the workspace; a change journal records every write so a failed run is rolled back;
  `bash` runs behind a screen of dangerous commands and can run inside a locked-down Docker container (`PIPELINE_SANDBOX_RUNTIME=docker`).
  The screen is a tripwire, not a boundary: on the host, bash is only as confined as your user is.
- **A human gate** sits in front of work marked high-impact (and, in the enterprise profile, a Co-CEO sign-off). Autopilot never lifts it.
- **Spending is bounded.** A per-run token ceiling (`PIPELINE_RUN_MAX_TOKENS`), a daily budget that counts every run (UI, schedule, board,
  the entity's own), per-provider prices (a local model is free), and a loop that stops retrying when the checks cannot run here.
- **Unattended work backs off.** An idle routine that fails is retried later and later, and one that produces nothing for six runs is paused
  for a week; both tell you once.

## Knowing what it is doing

- `GET /api/health` (with the token): provider, whether memory is durable, how many runs are going.
- The board shows spend today, Autopilot's state and alerts; `PIPELINE_ALERT_WEBHOOK` sends them to Slack or Discord.
- Every run records which provider answered and which agents spent the most (`improvement.db`, `run_stats.usage_json`).
- Logs are in `logs/` (`PIPELINE_LOG_MODE`).

## Known limits

- Mnemory runs fully in-process by default using SQLite FTS5 + `int8`-quantized dense hybrid vector search (`db/vectors.db` + `db/memory.db`); an external Qdrant server is optional (`QDRANT_HOST`).
- The self-improvement loop (agents proposing prompt changes) has been built and tested with stubbed models but has not yet produced a
  proposal from a live run.
- A run that fails its quality gate because a database is down is reported failed and rolled back (it stops early now, but there is no
  separate "blocked by environment" state).
- On Windows, the host `bash` option relies on Git for Windows' bash.
- `src/core/server/index.ts` is a single large request handler; route groups are only partly split into `routes/`.

## Contributing

`pnpm typecheck && pnpm test` must pass. A new `PIPELINE_*` setting must be added to `.env.example` (a test checks). The UI must not import
runtime code from `src/core`. After changing code, `graphify update .` keeps the knowledge graph in `graphify-out/` current.

## Operator CLI (`agentp`)

`agent_pipline` ships a unified control-plane CLI (`pnpm agentp` or `agentp` via `package.json` `bin`) with strict stdout/stderr separation, deterministic exit codes (`0` ok, `2` usage/validation, `3` auth/policy, `4` upstream/timeout, `5` gate/integrity), and `--json` envelopes for scripting.

```bash
# Lifecycle & diagnostics (lease-safe, no pkill -f)
pnpm agentp up --port 8787
pnpm agentp status --json
pnpm agentp reload --drain-ms 5000
pnpm agentp down --drain-ms 5000
pnpm agentp doctor --deep --json

# Loop-aware run triage & redacted logs
pnpm agentp runs diagnose --latest --json
pnpm agentp logs tail --lines 100
pnpm agentp logs sanitize /content/pipeline.log > sanitized.log

# Auth checks (never prints raw tokens) & WAL-safe bundle verification
pnpm agentp auth status --json
pnpm agentp bundle export --label pre-reset --json
pnpm agentp bundle verify db/exports/<bundle>.tar.gz --json

# Shell completions (bash, zsh, fish, powershell)
pnpm agentp completions bash > ~/.local/share/bash-completion/completions/agentp
```
