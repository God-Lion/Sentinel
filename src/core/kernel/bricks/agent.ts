/**
 * Lazy LegoBrick adapters for agent execution & LLM transport:
 * `agent:runner`, `agent:context`, `agent:decisions`, `llm:transport`.
 *
 * Uses lazy `import()` so `lean-colab` does not eagerly load unused cloud/frontier
 * transports when `LLM_PROVIDER=local` and `FRONTIER_MODELS_ENABLED=false`.
 */
import { z } from 'zod';
import type { LazyBrickDescriptor, LegoBrick } from '../contracts.js';

export const agentRunnerBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'agent:runner',
  version: '1.0.0',
  provides: ['agent:runner'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const runnerMod = await import('../../execution/agent_runner.js');
    return {
      id: 'agent:runner',
      version: '1.0.0',
      provides: ['agent:runner'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'agent:runner': runnerMod },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const agentContextBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'agent:context',
  version: '1.0.0',
  provides: ['agent:context'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const ctxMod = await import('../../context_synthesis/index.js');
    return {
      id: 'agent:context',
      version: '1.0.0',
      provides: ['agent:context'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'agent:context': ctxMod },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const agentDecisionsBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'agent:decisions',
  version: '1.0.0',
  provides: ['agent:decisions'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const decisionsMod = await import('../../telemetry/decision_receipts.js');
    return {
      id: 'agent:decisions',
      version: '1.0.0',
      provides: ['agent:decisions'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'agent:decisions': decisionsMod },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const llmTransportBrick: LazyBrickDescriptor<{
  provider?: string;
  frontierEnabled?: boolean;
}> = {
  id: 'llm:transport',
  version: '1.0.0',
  provides: ['llm', 'llm:transport'],
  activation: 'lazy',
  permissions: [{ kind: 'egress', hosts: ['127.0.0.1', 'localhost'], allowLoopback: true }],
  envKeys: ['LLM_PROVIDER', 'FRONTIER_MODELS_ENABLED', 'OLLAMA_BASE_URL'],
  load: async (): Promise<LegoBrick<{ provider?: string; frontierEnabled?: boolean }>> => {
    const routerMod = await import('../../models/router.js');
    return {
      id: 'llm:transport',
      version: '1.0.0',
      provides: ['llm', 'llm:transport'],
      activation: 'lazy',
      permissions: [{ kind: 'egress', hosts: ['127.0.0.1', 'localhost'], allowLoopback: true }],
      envKeys: ['LLM_PROVIDER', 'FRONTIER_MODELS_ENABLED', 'OLLAMA_BASE_URL'],
      configSchema: z
        .object({
          provider: z.string().optional(),
          frontierEnabled: z.boolean().optional(),
        })
        .default({}),
      async mount(ctx) {
        const provider = ctx.config.provider ?? process.env.LLM_PROVIDER ?? 'local';
        const frontierEnabled =
          ctx.config.frontierEnabled ?? process.env.FRONTIER_MODELS_ENABLED !== 'false';
        const api = {
          provider,
          frontierEnabled,
          router: routerMod,
          fetch: ctx.fetch,
        };
        return {
          exports: { llm: api, 'llm:transport': api },
          health: () => ({ status: 'ok', detail: `provider=${provider} frontier=${frontierEnabled}` }),
          dispose: () => {},
        };
      },
    };
  },
};

export const AGENT_LEAF_BRICKS: readonly LazyBrickDescriptor<any>[] = [
  agentRunnerBrick,
  agentContextBrick,
  agentDecisionsBrick,
  llmTransportBrick,
];
