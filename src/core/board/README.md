# `src/core/board`: the Task Board on the server

The board used to live in each browser. It is now kept by the server (`PIPELINE_BOARD_DB`, default `db/board.db`), so every
browser shows the same one, a task can be assigned to an agent, agents can add to it, and the board can start work by itself.

| File | Role |
|---|---|
| `types.ts` | What a task is, shared with the UI (type-only). Statuses, assignee, settings and their defaults. |
| `store.ts` | SQLite. Two rules live here so no caller can break them: a task in `todo` has an assignee, and at most one task is `running` (`claim` is one statement). Also the spend ledger (`board_runs`), the settings and the lease. |
| `service.ts` | The operator's side (create, edit, run, decide, stop, import) and what turns a task into a run. Settles how a run ended, queues what agents asked for, and has the planner derive follow-ups. |
| `guards.ts` | Pure limits on work made without a person. Shared by agent requests and the planner. |
| `tools.ts` | `board_list_tasks` and `board_create_task`, for an agent definition's `tools:`. |
| `planner.ts`, `planner_agent.ts` | The account of a finished run the planner reads, and the planner agent itself (a profile may replace it with its own `agents/task-planner.md`). |
| `autopilot.ts` | The worker that starts To Do tasks when a person has switched it on. |
| `goal_planner.ts`, `goal_planner_agent.ts` | The account of where a goal stands that the goal planner reads each round, and the planner agent itself (a profile may replace it with its own `agents/goal-planner.md`). |
| `triage.ts` | Pure: which backlog ideas to suggest putting away (untouched 30 days, no goal, nothing depends on it; or a repeat of an older idea). It only suggests: `BoardService.archive`/`restore` act, on a person's click, and an archived task is kept. A turned-down suggestion is remembered (`board_triage_dismissed`) until the task is edited. |
| `failures.ts` | Pure: is a run's error the model provider's trouble (rate limit, outage, no balance) or the work's? How long to back off. |
| `alerts.ts` | Tells a person that unattended work needs them: log, the Board, and an optional `PIPELINE_ALERT_WEBHOOK`. |

## A task is not a run

Each run of a task is an ordinary `InitiativeService.submit()` with the task's id as the initiative id, so the human approval
gate, the change policy, the sandbox, the journal and the quality gate apply to it unchanged. The board adds a place to queue
work, who it is for, and a durable record of how it ended. Backlog is an idea nobody has taken; To Do is assigned and ready.

A task is assigned to `team` (the profile's pipeline) or to one agent (`src/core/app/assigned_workflow.ts`, see the pipelines
README): that agent works on its own under the same journal, gate and quality gate.

## What keeps unattended work safe

- **Care is only ever added.** A task an agent or the planner makes never carries `autonomous` (the operator's own waiver of
  the gate), inherits its parent's `highImpact` and may only raise it, and never exceeds its parent's budget or priority.
- **Nothing before a sign-off survives.** What an agent asks for during a run is held and queued only when the run ends
  without an error and not at the gate, in a veto or a stop.
- **Work cannot run away.** A follow-up is one level deeper than its parent (`maxDepth`), a run may add `maxTasksPerRun`,
  agents may have `maxOpenAgentTasks` open, a task and everything from it may spend `treeBudgetUsd`, and the same work
  (fingerprint: app, assignee, what, where) is never queued twice. The planner's own cost counts toward the tree.
- **Autopilot is off until switched on**, starts one task at a time, never approves anything, waits while anything else runs, a
  planner is reading, or `maxPendingApprovals` runs wait for a decision, stops for the day at `dailyBudgetUsd`, switches itself
  off after three failed runs in a row, and does not start a high-impact task in a profile with no human gate
  (`humanApproval: none`), because nobody would sign it off.
- **Money is estimated.** The app counts tokens, not dollars: `usdPerMillionTokens` (default `PIPELINE_USD_PER_MTOK`, then 1)
  turns them into the figures the budgets use. Set it to your model's real price.

## Goals: work that creates its own work

Everything above runs what is already on the board. A **goal** is what keeps the loop going when the board is empty: a standing
objective a person sets (title, what is to be achieved, how to tell it is achieved, a budget, a number of planning rounds).
Only a person makes one; no agent and not the planner can.

When Autopilot finds nothing it can start, it asks the **goal planner** about the active goal that has waited longest (one goal
per look, only when the goal has no open tasks, so each round is about a finished wave). The planner reads the objective, the
success criteria, what the goal has cost and how every task made for it ended, and answers `continue` (with the next tasks),
`complete` (the criteria are met) or `blocked` (it needs a person, and says what). It has read tools only and proposes; the board
decides what to take:

- **Care is only ever added**, as everywhere: what it makes is never `autonomous`, is at least as `highImpact` as the goal, and has
  no higher priority than the goal. Each task is the root of its own line of work, so follow-ups from it are bounded like any other,
  and they carry the goal's id so their cost counts toward it.
- **The goal's own limits.** `budgetUsd` covers the planner's turns and every run of every task made for the goal. A planner turn
  that uses up what was left adds nothing. `maxRounds` bounds the planning rounds. Tasks of a goal that is paused, or has used its
  budget, are not started. The planner's turns also count toward the day's budget and Autopilot's `maxPendingApprovals` and
  `maxOpenAgentTasks` limits apply as usual.
- **Never the same work twice**: a task already made for the goal, in any state, is refused, and a round that adds nothing usable
  stops the goal instead of going round again.
- **It stops and asks** (status `blocked`, with the reason, and an alert) when the planner says so, when the budget or rounds are
  used up, when the last three tasks failed with none finishing in between, or when the planner itself failed three times in a row
  (it waits a minute, doubling, between tries).
- **With or without a human.** `autoQueue` off (the default): what the planner adds waits in the Backlog for a person to move to To
  Do. On: it goes to To Do and Autopilot runs it, so the loop needs nobody. The human approval gate, change policy and quality gate
  still apply to each task, and a high-impact task still parks for a person where the profile has the gate.

Routes: `GET|POST /api/board/goals`, `GET|PATCH|DELETE /api/board/goals/:id`, and `POST /api/board/goals/:id/plan` (a person asks
for the next step now, whether or not Autopilot is on). `status` is set to `active` or `paused` only; `active` also resumes a goal
that is blocked or complete. The Board shows them in the Goals panel. Goals are kept in `board_goals` of `PIPELINE_BOARD_DB`, and
a task's `goal_id` column is added to a board made before goals existed.

## When nobody is watching

**The morning digest** (`digest.ts`, `GET /api/board/digest?hours=12[&format=markdown]`) answers "what happened while I was away" from
what the board stored, so it survives a restart (alerts do not): what needs a person (the gate, failures, open alerts), what got done,
the branch and pull request each worktree run pushed (`TaskResult.pullRequest`; the service pushes and opens the PR, it never merges),
what it cost (board runs, planner turns, and UI/schedule/routine runs) and what is queued.

Set `PIPELINE_DIGEST_AT=07:00` (server-local) and, with `PIPELINE_ALERT_WEBHOOK`, it is posted once a day: `BoardService.sendDigestIfDue`
runs from every tick of the server holding Autopilot's lease (Autopilot may be off). It covers the time since the last digest (the first:
12 h), is sent late if the server was down at that time, is marked sent (`board_meta.digest_sent_at`) only after the webhook accepted
it (a refused one is retried after 10 min, through the alerts' circuit breaker), and is cut to 1900 characters for chat. `POST
/api/board/digest/send` posts it now, to try the webhook.

Everything that can stall the loop is raised as an alert (`alerts.ts`: once, then reminded, cleared when it ends) to the log, to the
Board, to `GET /api/board/alerts`, and to `PIPELINE_ALERT_WEBHOOK` when that is set:

- **A run waits at the approval gate.** The server that holds Autopilot's lease (whether or not Autopilot is on) reminds every
  `approvalReminderMinutes` (default 60) and, after `approvalExpiryHours` (default 24), discards the run: nothing had been applied,
  the task fails with that reason, the slot is freed and the work behind it goes on. `0` turns either off. When the approvals that
  may wait (`maxPendingApprovals`) are all taken, Autopilot is stalled, and that is a critical alert.
- **The model provider fails a run** (429/5xx, overloaded, quota, no balance, network). That is not the work's fault, so it does
  not count toward the three-failures switch-off. A task Autopilot started goes back to To Do (`maxAutoRetries`, default 2, then it
  fails with the provider's words), Autopilot waits a minute, doubling to half an hour, and after six failures in a row it switches
  itself off and says so. A run a person started just fails: they are looking at the card. A failed quality gate, or an agent that
  used up its model calls, is the work's failure and is not retried.
- **A restart kills a run.** One Autopilot started goes back to To Do **once** (a second kill fails it, so a task that crashes the
  server cannot do it forever). The journal that undoes an agent's writes is in memory, so what the killed run had already written
  stays in the workspace, and the task's note says so.
- **A run goes on and on.** Agent turns have their own timeouts, but nothing else bounded a whole run. One Autopilot started that is
  still going after `runDeadlineMinutes` (default 120, `0`: no limit) is stopped the way an operator stops it (its changes are rolled
  back) and the task **fails**, which counts toward the three-failures switch-off. If the stop is not honoured within a minute the
  task is failed anyway, so one hung run cannot hold the one-at-a-time board for ever. A run a person started has no limit.
- **Nobody sees the code break.** A run Autopilot starts, or a schedule fires, is *unattended*: after it changes code, the project's
  `test` script runs as well as its type-check (the type-check goes first, and a failure stops the rest, rolls back and fails the
  run). `AUTO_VERIFY_TESTS=0` turns that off; `AUTO_VERIFY=0` turns all automatic verification off. A run a person starts keeps the
  type-check only, unless `AUTO_VERIFY_TESTS=1`. A run that parks at the gate and is approved by a person resumes as theirs.
- **Also alerted:** Autopilot switching itself off, and the day's budget used up.

## Servers sharing a board file

Autopilot is held by one server at a time (a lease in the file). A task that was running when its process stopped is closed
when a server starts: a task's claim names its process (`host:pid:suffix`), so one claimed by a process that is gone from this
machine is closed at once, and one claimed by a process that is still there (a second server on the same file) is left alone.
A claim from another machine cannot be checked and is taken to be gone. A run parked at the approval gate is looked for in
the server's own memory and the suspended-runs file, so a second server does not see the first one's parked runs.
