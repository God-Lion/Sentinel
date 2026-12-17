# `src/core/workspace`: a workspace that is remembered, and suggestions made for it

Connecting a folder (Mission Control, `POST /api/connect`) gives it an **identity** that is the same every time it is connected,
and its own database. Quick Prompts (Board) and Quick Missions (Studio) are made from that workspace instead of being a fixed list.

| File | Role |
|---|---|
| `identity.ts` | Pure crypto: one key per folder however its path is spelled, block hashing, ledger verification. |
| `store.ts` | SQLite. `registry.db` (which folders) and one `<id>.db` per workspace: the ledger and what its people pick. `PIPELINE_WORKSPACE_DB` (folder, default `db/workspaces`; `off` = memory). |
| `analyze.ts` | Reads a folder (one listing, one manifest): language, stack, tests, CI, Docker, README... |
| `suggestions.ts` | Pure: folder + history + feedback -> ranked suggestions and the companion's note. |
| `service.ts` | Ties them to the server: connect, ledger writes for tasks, history gathering, feedback. |

## The id and the ledger

The first block of a workspace's ledger carries the folder, its name and a random nonce; its hash is the genesis hash and the id is
`ws-` + its first 24 hex characters. Every later block hashes `prevHash, seq, time, kind, ref, data`, so changing or removing a block
breaks every hash after it (`GET /api/workspaces/:id/verify`). It is **tamper-evident** (keep the head hash somewhere else to
notice a rewrite), not tamper-proof and not a signature. Blocks: `workspace.connected`, `task.created` (made by a person),
`task.settled` (outcome, changed files, deliverable and memory ids, cost), `prompt.used`, `mission.used`, `suggestion.dismissed`.
A task is attributed by its `workspaceRoot`; a folder never connected has no ledger. Resetting memory does not touch the ledger.

## What is suggested, and why

- **The folder**: no tests -> tests; no CI -> CI; a UI or API framework -> accessibility / hardening; ready-made presets that name a
  folder the workspace lacks are dropped.
- **What happened here**: a failed task comes back as a narrower step, finished work gets a review, a saved deliverable becomes a
  mission to build from, lessons and recorded decisions become checks. Memories written by agents carry `workspaceRoot` and `taskId`.
- **What people pick**: picked families rank higher, a dismissal hides a suggestion for a week (for good after three), a pick is not
  repeated for a day. `DELETE /api/workspaces/:id/feedback` forgets it.
- **The companion note** reads how recent runs ended (two failures in a row, three successes, days away). It does not read anyone's
  words and does not claim to know how anyone feels.
