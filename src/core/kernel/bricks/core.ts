/**
 * Lazy LegoBrick adapters for foundational core singletons:
 * `core:runtime`, `core:config`, `core:errors`.
 *
 * Strictly leaf-only via dynamic `import()` inside `load()` to prevent circular imports.
 */
import { z } from 'zod';
import type { LazyBrickDescriptor, LegoBrick } from '../contracts.js';

export const coreRuntimeBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'core:runtime',
  version: '1.0.0',
  provides: ['runtime', 'core:runtime'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const runtimeMod = await import('../../runtime/index.js');
    return {
      id: 'core:runtime',
      version: '1.0.0',
      provides: ['runtime', 'core:runtime'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { runtime: runtimeMod, 'core:runtime': runtimeMod },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const coreConfigBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'core:config',
  version: '1.0.0',
  provides: ['config', 'core:config'],
  activation: 'lazy',
  permissions: [],
  envKeys: ['LLM_PROVIDER', 'FRONTIER_MODELS_ENABLED', 'AGENTP_KIT'],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const configMod = await import('../../config/env.js');
    return {
      id: 'core:config',
      version: '1.0.0',
      provides: ['config', 'core:config'],
      activation: 'lazy',
      permissions: [],
      envKeys: ['LLM_PROVIDER', 'FRONTIER_MODELS_ENABLED', 'AGENTP_KIT'],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { config: configMod, 'core:config': configMod },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const coreErrorsBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'core:errors',
  version: '1.0.0',
  provides: ['errors', 'core:errors'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const errorsMod = await import('../../execution/errors.js');
    return {
      id: 'core:errors',
      version: '1.0.0',
      provides: ['errors', 'core:errors'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { errors: errorsMod, 'core:errors': errorsMod },
          health: () => ({ status: 'ok' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const CORE_FOUNDATION_BRICKS: readonly LazyBrickDescriptor<any>[] = [
  coreRuntimeBrick,
  coreConfigBrick,
  coreErrorsBrick,
];
