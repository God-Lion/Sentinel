# `src/core/pipelines`: the generic workflow engine

A workflow is a folder, `<workflows dir>/<id>/`, holding a `pipeline.yaml` and the `prompts/*.md` its stages use.
Every such folder is loaded at startup (restart to pick up a new one), validated, and runnable with
`runWorkflow(ctx, definition, request, host)`. Adding a workflow needs no change under `src/core/pipelines`.

The engine ships no definitions of its own and keeps no per-application state: no directories, registries or hosts are
global. An application (`createApplication`, `src/core/app`) owns what it loads, and hands the loaders its directories, so
any number of applications can be built, and served, in one process.

| File | Role |
|---|---|
| `workflow_spec.ts` | The grammar: stages, routing, flow steps, results. Everything a definition names must resolve and every expression must compile, so a typo stops startup instead of a run. |
| `workflows.ts` | Finds and loads the definitions in a directory (`loadWorkflows(agents, dir)`); binds each stage to one of the given agents and its prompt. |
| `expr.ts` | The expression and template language (`{{ request.title \| lower }}`, `{{#if}}`, `plan.stages.x && y`). |
| `router.ts` | Evaluates a definition's `routing:` into a plan: which stages run, whether approval is needed, the rosters. |
| `engine.ts` | The interpreter (`runWorkflow`), the approval gate, ADK node/workflow factories, the `WorkflowHost` contract. |
| `nodes.ts` | Node packs: loads `<name>.yaml` (`loadNodePack`) against a `NodePackEnvironment` (the application's workflows, agents and hosts) and builds each declared ADK node from its registered type (`registerNodeType`). |
| `structured.ts` | Structured replies: a stage's `schema` makes its agent answer with JSON, which is parsed, checked and sent back once when invalid. |
| `agents.ts` | `AgentLibrary`: turns `<agents dir>/*.md` into ADK agents from what the application registers on its own library (`registerTool`, and `configure` for the default model, model callback and persona resolver). |

Everything specific to an application lives outside `src/core`: its domain types, its host (workspace, journal,
sessions, telemetry, SLA, artifacts), its tools, personas and model choice, its operations and the typed surface over
its nodes. `createApplication` builds its agent library (tools and defaults), loads and validates every agent and
workflow, builds its host and loads its pack at startup, so a broken definition stops startup. `src/core/pipelines` imports nothing from the application.

## What the engine does and does not know

The engine interprets steps: `stage`, `parallel`, `let`, `set`, `if`, `finish`, `approval`, `guard` (a
zero-standing-privilege session), `repeat` (with `carry` and `until`), `verify`, `track_changes`, `rollback`,
`discard_changes`, `sla` and `call`. It knows nothing about what a workflow is for. Anything that touches the
outside world, and every domain operation (`call: <name>`, a stage `action:`), comes from the `WorkflowHost` passed
in, so a workflow that needs a new capability adds it to the host. Before the first step the engine checks that
the host provides every action and operation the definition uses, so a missing one fails before any side effect.

An `approval` step that is not approved never continues: a suspended or rejected branch ends the run whether or
not it names a result.

## Structured handoffs

A stage that names a `schema` gets JSON back instead of prose. The host supplies the schemas by name
(`WorkflowHost.schemas`; this project's are in `src/core/app/handoffs.ts`). The engine adds the JSON Schema and a format
instruction to the stage's prompt, parses the agent's final reply (a bare object, a fenced block, or an object inside
prose), and checks it. An invalid reply goes back to the agent once, with the problems and the rejected reply quoted (every
turn starts a new session). Then `reply` in `output` is the parsed object, so a deliverable is built from what the agent
decided instead of from fixed text:

```yaml
product_management:
  agent: product-manager
  prompt: product-management
  schema: prd_draft
  output:
    initiativeId: "{{ request.initiativeId }}"      # the pipeline's facts are added here, not asked of the agent
    acceptanceCriteria: "{{ reply.acceptanceCriteria }}"
  invalid:                                          # the agent answered, but never with a valid reply
    initiativeId: "{{ request.initiativeId }}"
    acceptanceCriteria: [The change works as described]
```

`invalid` and `fallback` are different on purpose: `fallback` covers an agent that failed (and so also an outage), `invalid`
only an agent that answered badly. A stage with a `schema` and no `invalid` fails the run when the reply stays invalid. A
workflow that names a schema the host does not provide is refused before its first step. It is done in the prompt, not with
the model's own structured-output mode, because these agents also call tools and a model cannot do both in one turn.

## Escalations: a run that becomes more careful as it learns

What an agent says (a triage read of the request, a CISO verdict) or what happens (two failed attempts) can change the
plan, but only upward. `routing.escalations` lists the conditions; a `reroute` step applies the ones that now hold:

```yaml
routing:
  escalations:
    - when: "stages.triage.risk == 'high'"       # an expression over the run so far
      approval: true                              # require the approval gate
      reason: "Triage judged this high-risk: {{ stages.triage.reasoning }}"
    - when: "plan.stages.software_engineer && stages.triage.needsDesign"
      stages: [ux_ui_design]                      # switch these stages on
      reason: The change affects what users see
flow:
  - stage: triage
  - reroute: {}                                    # may add stages and raise the plan's approval
  - stage: ux_ui_design                            # runs now if it was just switched on
```

An escalation can switch stages on or require approval, never the reverse, and each applies once, so whatever feeds
it (an agent that may be wrong) can cost time but cannot make a run less safe. After a `reroute`, `added` lists the
stages it switched on, `plan.escalations` says why, and `plan.approvalRaised` is set when approval was added. The flow
decides its gate from the plan afterwards, and should also honour a decision already in state, so a run that is re-entered
after a suspension cannot be talked out of what the human decided.

Also new in the grammar: `into: name` on a `stage` step keeps its output under a name even when it is not recorded in
`stages`, `loop` is `{ iteration: 0 }` and `added` is `[]` before anything has set them, and `contains(list, value)` is an
expression function.

## A task for one agent

A board task can be assigned to one agent (`assignee: { kind: 'agent', agentId: 'code-reviewer' }` on the initiative) instead of
the team. Such a request does not run the profile's `pipeline.yaml`: `createApplication` makes a workflow for it from the
profile's agents (`src/core/app/assigned_workflow.ts`, one `agent_<name>` stage per agent, routed by `assignee == '<name>'`),
parses it like any other, and keeps it out of `app.workflows` so the profile's own checks and catalog describe only the
team. It keeps what makes an unattended agent safe: the change journal and rollback, the zero-standing-privilege session,
the sandbox and change policy (they are in the tools), the quality gate, and, when the profile has a human approval gate
(`humanApproval` is not `none`), the gate for a high-impact request, decided before the agent's first turn. It has no
escalations and no retry loop: one pass, and a failed gate rolls the changes back. The verification commands of the request run
through the profile's `dev-ops` agent, so a profile without one verifies nothing for an assigned task.

## Nodes and node types

The ADK nodes an application exposes are declared in a node pack, `<node packs dir>/<pack>.yaml`, one entry per node
with a `type`. Built-in types: `orchestrator` (runs a workflow), `workflow` (an ADK Workflow around an
orchestrator), `approval` (a workflow's human gate), `stage` (one stage on its own), `agent` (one agent turn from
a prompt template) and `alias`. What used to be TypeScript input adapters are templates over `input`:

```yaml
- name: LeadArchitectNode
  type: stage
  workflow: enterprise          # an alias from the pack's `workflows:`
  stage: lead_architect
  scope:
    request: "{{ input.initiative ?? input }}"
```

Any number of packs can coexist. A different kind of node is one call, and every pack can then use it:

```ts
registerNodeType('constant', {
  keys: ['value'],
  validate: (spec, pack, fail) => { if (spec.value === undefined) fail('needs "value"'); },
  create: (spec, pack) => ({ name: spec.name, handler: async () => spec.value }),
});
```

## Adding a workflow

1. Create `<workflows dir>/<id>/pipeline.yaml` and any `prompts/*.md`. Prompts use `{{name}}` variables supplied by the stage's `vars`.
2. Run it: `runWorkflow(ctx, getWorkflow('<id>'), request, host)` with a host you provide, or expose it as nodes in a pack (`<node packs dir>/<pack>.yaml`) whose `host:` you registered.
3. Test it with a fake host (see `test/workflow_engine.test.ts`).
