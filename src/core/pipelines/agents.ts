import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { LlmAgent } from '@google/adk';
import { parseAgentDefinition, type AgentDefinition } from './agent_format.js';

export { parseAgentDefinition, formatAgentDefinition, type AgentDefinition } from './agent_format.js';

/** What the application supplies for the agents it loads; the engine knows none of it. */
export type AgentConfig = ConstructorParameters<typeof LlmAgent>[0];

export interface AgentDefaults {
  /** The model for a definition whose `model` is `inherit` (the default). Called each time an agent is built. */
  model?: (agentRole?: string) => AgentConfig['model'];
  /** Runs after every model call of every agent (for example token accounting). */
  afterModel?: AgentConfig['afterModelCallback'];
  /** Turns a definition's `persona:` id into the instruction block prepended to its body. */
  persona?: (personaId: string) => string;
}

export function readAgentDefinition(name: string, dir: string): AgentDefinition {
  const file = join(dir, `${name}.md`);
  const def = parseAgentDefinition(readFileSync(file, 'utf8'), file);
  if (def.name !== name) throw new Error(`Agent definition ${file}: frontmatter name "${def.name}" does not match the file name`);
  return def;
}

/** `dev-ops` -> `DevOpsAgent`: the runtime name ADK, logs and telemetry see. */
export function toAgentName(definitionName: string): string {
  return definitionName.split('-').map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('') + 'Agent';
}

/** Names of every agent definition in `dir` (`README.md` and files starting with `_` are ignored), sorted. */
export function discoverAgentNames(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f.toLowerCase() !== 'readme.md' && !f.startsWith('_'))
    .map((f) => basename(f, '.md'))
    .sort();
}

/**
 * What one application's agent definitions are built from: the tools they may list in `tools:` and the defaults for
 * model, model callback and persona. Each application owns a library, so several can live in one process.
 * Register the tools and configure the defaults first, then load: a definition that lists a tool nobody registered,
 * or inherits a model nobody configured, fails at load.
 */
export class AgentLibrary {
  private readonly tools = new Map<string, unknown>();
  private defaults: AgentDefaults = {};

  /** Sets the defaults agents are built with. Later calls override the fields they name. */
  configure(next: AgentDefaults): void {
    this.defaults = { ...this.defaults, ...next };
  }

  /** Makes a tool available to agent definitions as `name`. */
  registerTool(name: string, tool: unknown): void {
    if (this.tools.has(name)) throw new Error(`Tool "${name}" is already registered`);
    this.tools.set(name, tool);
  }

  toolNames(): string[] {
    return [...this.tools.keys()];
  }

  /** Builds the ADK agent for `<dir>/<name>.md`. */
  load(name: string, dir: string): LlmAgent {
    return this.build(name, readAgentDefinition(name, dir));
  }

  /**
   * Builds an agent from definition text kept in code, for an agent the engine itself ships (it is not in any profile's
   * folder). `label` names the source in errors. The definition's name must be `name`, like a file's.
   */
  loadSource(name: string, source: string, label = `${name} (built in)`): LlmAgent {
    const def = parseAgentDefinition(source, label);
    if (def.name !== name) throw new Error(`Agent definition ${label}: frontmatter name "${def.name}" does not match "${name}"`);
    return this.build(name, def);
  }

  resolveFrontierModel(modelName: string = process.env.GEMINI_MODEL || 'gemini-3.8-flash'): string {
    return modelName;
  }

  private build(name: string, def: AgentDefinition): LlmAgent {
    const tools = def.tools.map((toolName) => {
      const tool =
        this.tools.get(toolName) ??
        this.tools.get(toolName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()) ??
        this.tools.get(toolName.replace(/Tool$/i, '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase());
      if (!tool) {
        throw new Error(
          `Agent definition ${name}.md lists unknown tool "${toolName}" (registered: ${this.toolNames().join(', ') || 'none; register tools with registerTool before the agents load'})`
        );
      }
      return tool;
    });

    let instruction = def.instruction;
    if (def.persona) {
      if (!this.defaults.persona) {
        throw new Error(`Agent definition ${name}.md names persona "${def.persona}", but no persona resolver is configured (configure({ persona }))`);
      }
      instruction = `${this.defaults.persona(def.persona)}\n\n${def.instruction}`;
    }

    const agentName = toAgentName(name);
    let model: AgentConfig['model'];
    if (def.model === 'inherit') {
      if (!this.defaults.model) {
        throw new Error(`Agent definition ${name}.md inherits its model, but no default model is configured (configure({ model }))`);
      }
      model = this.defaults.model(agentName);
    } else {
      model = def.model;
    }

    const agent = new LlmAgent({
      name: agentName,
      model,
      afterModelCallback: this.defaults.afterModel,
      description: def.description,
      instruction,
      tools: tools as any[],
    });
    (agent as any).library = this;
    return agent;
  }

  /**
   * Loads every agent definition in `dir`, keyed by definition name, so dropping in a new `*.md` adds an agent with
   * no code change (restart to pick it up). A broken definition throws.
   */
  loadAll(dir: string): Map<string, LlmAgent> {
    return new Map(discoverAgentNames(dir).map((name) => [name, this.load(name, dir)] as const));
  }
}
