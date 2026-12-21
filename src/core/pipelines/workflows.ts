import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { LlmAgent } from '@google/adk';
import { renderTemplate } from './expr.js';
import { TOP_LEVEL_KEYS, parseStageSpec, parseWorkflowSpec, type StageDefinition, type WorkflowSpec } from './workflow_spec.js';

export type { StageDefinition, WorkflowSpec } from './workflow_spec.js';
export { renderTemplate };

export const PIPELINE_FILE_NAME = 'pipeline.yaml';
export const PROMPTS_DIR_NAME = 'prompts';

export interface WorkflowSources {
  /** Agents a stage may bind to, keyed by definition name. */
  agents: ReadonlyMap<string, LlmAgent>;
  readPrompt: (name: string) => string;
}

/**
 * One workflow: its stages (agent binding, prompt, routing flag), routing rules, flow and results, validated
 * against the agent registry. The engine (`engine.ts`) runs it; this class only answers questions about it.
 */
export class WorkflowDefinition {
  constructor(
    readonly id: string,
    readonly description: string | undefined,
    readonly stages: ReadonlyMap<string, StageDefinition>,
    readonly maxRemediationIterations: number,
    private readonly agents: ReadonlyMap<string, LlmAgent>,
    readonly spec: WorkflowSpec
  ) {}

  stage(stageId: string): StageDefinition {
    const stage = this.stages.get(stageId);
    if (!stage) throw new Error(`Workflow "${this.id}" has no stage "${stageId}". Stages: ${[...this.stages.keys()].join(', ')}`);
    return stage;
  }

  /** The agent bound to a stage. Stages that are pure code (`action` without `agent`) have none. */
  agent(stageId: string): LlmAgent {
    const name = this.stage(stageId).agent;
    if (!name) throw new Error(`Workflow "${this.id}" stage "${stageId}" has no agent (it is a code-only stage)`);
    const agent = this.agents.get(name);
    if (!agent) throw new Error(`Workflow "${this.id}" stage "${stageId}" uses unknown agent "${name}"`);
    return agent;
  }

  /** The stage's prompt with its placeholders filled in. */
  prompt(stageId: string, vars: Record<string, unknown>): string {
    const stage = this.stage(stageId);
    if (stage.template === undefined) throw new Error(`Workflow "${this.id}" stage "${stageId}" has no prompt template`);
    return renderTemplate(stage.template, vars, `${this.id}/${stageId}`);
  }

  /**
   * Whether the routing plan switches this stage on. A stage that declares a `requires` flag reads that flag
   * from the plan; otherwise `plan.stages[id]` decides, and a plan without a stage table runs every stage.
   */
  isRequired(plan: object, stageId: string): boolean {
    const stage = this.stage(stageId);
    const fields = plan as Record<string, unknown>;
    if (stage.requires) {
      const value = fields[stage.requires];
      if (typeof value !== 'boolean') {
        throw new Error(`Workflow "${this.id}" stage "${stageId}" requires "${stage.requires}", which is not a boolean flag on the execution plan`);
      }
      return value;
    }
    const table = fields.stages as Record<string, boolean> | undefined;
    return table && stageId in table ? Boolean(table[stageId]) : true;
  }
}

function parseWorkflowStage(
  stageId: string,
  raw: any,
  sources: WorkflowSources,
  fail: (message: string) => never
): StageDefinition {
  const base = parseStageSpec(stageId, raw, fail);

  if (raw.agent === undefined && base.action === undefined) fail(`stage "${stageId}" is missing "agent"`);
  if (raw.agent !== undefined) {
    if (typeof raw.agent !== 'string' || !raw.agent) fail(`stage "${stageId}" has an invalid "agent"`);
    if (!sources.agents.has(raw.agent)) {
      fail(`stage "${stageId}" uses agent "${raw.agent}", which has no agent definition (have: ${[...sources.agents.keys()].join(', ')})`);
    }
  }

  let template: string | undefined;
  if (raw.prompt !== undefined) {
    if (typeof raw.prompt !== 'string' || !raw.prompt) fail(`stage "${stageId}" has an invalid "prompt"`);
    try {
      template = sources.readPrompt(raw.prompt).replace(/\r\n/g, '\n').trimEnd();
    } catch {
      fail(`stage "${stageId}" uses prompt "${raw.prompt}", but ${PROMPTS_DIR_NAME}/${raw.prompt}.md could not be read`);
    }
  }

  return { ...base, agent: raw.agent, template };
}

/** Parses and validates one workflow definition; every name it mentions must resolve, so a typo fails at startup. */
export function parseWorkflow(id: string, source: string, sources: WorkflowSources): WorkflowDefinition {
  const fail = (message: string): never => {
    throw new Error(`Workflow "${id}" (${PIPELINE_FILE_NAME}): ${message}`);
  };

  const doc: any = parse(source);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) fail('must be a YAML mapping');
  for (const key of Object.keys(doc)) if (!TOP_LEVEL_KEYS.has(key)) fail(`unknown top-level key "${key}"`);

  const stagesDoc = doc.stages;
  if (!stagesDoc || typeof stagesDoc !== 'object' || Array.isArray(stagesDoc) || Object.keys(stagesDoc).length === 0) {
    fail('"stages" must be a non-empty mapping');
  }
  if (doc.description !== undefined && typeof doc.description !== 'string') fail('"description" must be a string');

  const maxIterations = doc.remediation?.max_iterations ?? 3;
  if (!Number.isInteger(maxIterations) || maxIterations < 1) fail('"remediation.max_iterations" must be an integer >= 1');

  const stages = new Map<string, StageDefinition>();
  for (const [stageId, raw] of Object.entries<any>(stagesDoc)) {
    stages.set(stageId, parseWorkflowStage(stageId, raw, sources, fail));
  }

  const spec = parseWorkflowSpec(doc, new Set(stages.keys()), maxIterations, fail);
  return new WorkflowDefinition(id, doc.description, stages, maxIterations, sources.agents, spec);
}

/** Ids of every workflow in `dir`: each sub-folder that contains a `pipeline.yaml`, sorted. */
export function discoverWorkflowIds(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => !name.startsWith('_') && statSync(join(dir, name)).isDirectory() && existsSync(join(dir, name, PIPELINE_FILE_NAME)))
    .sort();
}

export function loadWorkflow(id: string, agents: ReadonlyMap<string, LlmAgent>, dir: string): WorkflowDefinition {
  const folder = join(dir, id);
  return parseWorkflow(id, readFileSync(join(folder, PIPELINE_FILE_NAME), 'utf8'), {
    agents,
    readPrompt: (name) => readFileSync(join(folder, PROMPTS_DIR_NAME, `${name}.md`), 'utf8'),
  });
}

/** Loads every workflow found in `dir`, keyed by id. A broken definition throws. */
export function loadWorkflows(agents: ReadonlyMap<string, LlmAgent>, dir: string): Map<string, WorkflowDefinition> {
  return new Map(discoverWorkflowIds(dir).map((id) => [id, loadWorkflow(id, agents, dir)] as const));
}
