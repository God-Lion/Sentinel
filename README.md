# Sentinel

[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6.svg)](https://www.typescriptlang.org/)
[![Google ADK](https://img.shields.io/badge/Google%20ADK-Multi--Agent-4285F4.svg)](https://github.com/google/adk-js)
[![React](https://img.shields.io/badge/React-19-61DAFB.svg)](https://react.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-FTS5-003B57.svg)](https://sqlite.org/fts5.html)
[![License: Apache 2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

**Local-first autonomous AI agent orchestration with human-in-the-loop control**

Sentinel gives teams of AI agents structured profiles, workflows, tools, budgets, and quality gates. It plans work, builds in a sandboxed workspace, validates results, preserves rollback history, and requires approval for high-impact actions.

Built on [`@google/adk`](https://github.com/google/adk-js), Sentinel supports hosted providers such as Gemini, DeepSeek, Claude, Groq, OpenRouter, and local models through Ollama or LM Studio.

---

## Key Features

### Multi-Agent Workflows
- YAML and Markdown agent profiles
- Directed pipeline stages, routing, and repeat loops
- Quality gates with approval and rollback
- Built-in engineering, enterprise, and personal assistant profiles

### Human Oversight
- Approval gates for high-impact operations
- Executive sign-off in enterprise workflows
- Task Board, goals, alerts, and run history
- Autopilot scheduling without bypassing approval controls

### Local-First Runtime
- SQLite-backed tasks, memory, schedules, lessons, and audit logs
- Optional Redis for distributed leases
- Mnemory hybrid search with SQLite FTS5 and vector support
- Optional Docker sandbox execution

### Operations and Integrations
- React control interface
- Web, Telegram, Slack, Teams, and webhook channels
- MCP bridge and configurable web tools
- Prometheus-style operational telemetry and structured logs

---

## Quick Start

### Prerequisites

- Node.js 24+
- pnpm 10+
- One hosted LLM provider key or a local model server
- Git for Windows' Bash when using Windows host execution

### Installation

```powershell
pnpm install
Copy-Item .env.example .env
```

Configure at least one provider in `.env`. The complete provider, model, sandbox, memory, budget, and scheduler settings are documented in `.env.example`.

### Run Sentinel

```bash
pnpm start
```

This starts the API on `http://127.0.0.1:8787` and the UI on `http://localhost:5173`.

```bash
# Run components separately
pnpm server
pnpm dev

# Validation
pnpm typecheck
pnpm test

# Offline prompt-injection evaluations
pnpm evals
```

Use `pnpm start --check` to run tests before startup, or `pnpm start --skip-checks` to start immediately.

---

## Architecture

```text
                    ┌─────────────────┐
                    │ React UI / API  │
                    └────────┬────────┘
                             │
             ┌───────────────┼───────────────┐
             │               │               │
             ▼               ▼               ▼
      ┌────────────┐  ┌────────────┐  ┌────────────┐
      │  Profiles  │  │ Pipelines  │  │  Channels  │
      └─────┬──────┘  └─────┬──────┘  └─────┬──────┘
            └───────────────┼───────────────┘
                            ▼
                 ┌─────────────────────┐
                 │ Agent Runtime       │
                 │ Memory / Tools / QC │
                 └──────────┬──────────┘
                            │
             ┌──────────────┼──────────────┐
             ▼              ▼              ▼
       ┌──────────┐   ┌──────────┐   ┌──────────┐
       │ SQLite   │   │ Providers│   │ Sandbox  │
       └──────────┘   └──────────┘   └──────────┘
```

### Project Layout

| Path | Responsibility |
|---|---|
| `src/core/kernel/` | Microkernel, capability guards, and runtime kits |
| `src/core/pipelines/` | Workflow stages, routing, loops, and approval gates |
| `src/core/memory/` | Memory, FTS5, vectors, artifacts, and lessons |
| `src/core/board/` | Task Board, Autopilot, goals, and alerts |
| `src/core/scheduler/` | Cron and interval schedules |
| `src/core/runtime/`, `src/core/tools/` | Sandboxes, file operations, MCP, and web tools |
| `src/core/improvement/` | Run history and prompt-change proposals |
| `src/core/channels/` | Web, Telegram, Slack, Teams, and webhooks |
| `src/profiles/` | Built-in and custom agent profiles |
| `src/ui/` | React operator interface |

See [Pipeline documentation](src/core/pipelines/README.md) and [Board documentation](src/core/board/README.md) for subsystem details.

---

## State and Storage

Sentinel stores local state in `db/`:

- `board.db` - tasks, runs, spend, and Autopilot leases
- `schedules.db` - cron and interval schedules
- `memory.db`, `vectors.db` - agent memory and vector search
- `lessons.db` - lessons and prompt improvement data
- `improvement.db` - proposals and run history
- `audit.db` - tamper-evident audit trail
- `idle.db`, `notes.db`, `preferences.db` - idle work and operator preferences

Database paths and backends can be configured with `PIPELINE_*_DB` settings. Redis is optional and enabled by setting `PIPELINE_LEASE=redis`.

---

## Operator CLI

Sentinel includes the `agentp` control-plane CLI with deterministic exit codes and JSON output.

```bash
# Lifecycle and diagnostics
pnpm agentp up --port 8787
pnpm agentp status --json
pnpm agentp reload --drain-ms 5000
pnpm agentp down --drain-ms 5000
pnpm agentp doctor --deep --json

# Run triage and logs
pnpm agentp runs diagnose --latest --json
pnpm agentp logs tail --lines 100
pnpm agentp logs sanitize logs/pipeline.log > sanitized.log

# Authentication and bundle verification
pnpm agentp auth status --json
pnpm agentp bundle export --label pre-reset --json
pnpm agentp bundle verify db/exports/<bundle>.tar.gz --json
```

Exit codes: `0` success, `2` usage or validation, `3` authentication or policy, `4` upstream or timeout, `5` gate or integrity.

---

## Safety Model

- The API binds to loopback and authenticates requests.
- Workspace paths are confined and writes are recorded in a change journal.
- Failed runs can be rolled back.
- High-impact actions require a human approval gate.
- Run and daily token budgets help control provider spend.
- Host shell execution is a tripwire, not a complete security boundary.
- Docker sandbox mode is available for isolated command execution.

For unattended work, Sentinel applies backoff and pauses routines that stop producing useful results.

---

## Monitoring

- `GET /api/health` - provider, memory durability, and active run state
- Task Board - spend, alerts, and Autopilot status
- `improvement.db` - provider and agent usage
- `logs/` - application, pipeline, and operator logs
- `PIPELINE_ALERT_WEBHOOK` - Slack or Discord alerts

---

## Testing and Contributing

```bash
pnpm typecheck
pnpm test
pnpm complexity
pnpm boundaries
```

Before submitting changes:

- Add new `PIPELINE_*` settings to `.env.example`
- Keep UI code from importing runtime code directly from `src/core`
- Run `graphify update .` after structural code changes
- Ensure `pnpm typecheck && pnpm test` passes

---

## Known Limits

- `src/core/server/index.ts` remains a large request handler; route extraction is ongoing.
- Host `bash` on Windows relies on Git for Windows.
- The self-improvement loop is tested with stubbed providers; live proposal behavior depends on model quality.
- Database failures are reported as failed and rolled back; there is not yet a separate environment-blocked state.

---

## License

Sentinel is licensed under the Apache License 2.0. See [LICENSE](LICENSE) if present in the repository.
