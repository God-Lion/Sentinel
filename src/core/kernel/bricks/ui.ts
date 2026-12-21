/**
 * Lazy LegoBrick adapters for UI surfaces:
 * `ui:studio`, `ui:cli`.
 *
 * Respects the strict `src/ui/` boundary (never value-imports React/TSX modules into Node core).
 */
import { z } from 'zod';
import type { LazyBrickDescriptor, LegoBrick } from '../contracts.js';

export const uiStudioBrick: LazyBrickDescriptor<{ host: string; port: number; enabled: boolean }> = {
  id: 'ui:studio',
  version: '1.0.0',
  provides: ['ui:studio'],
  activation: 'lazy',
  permissions: [],
  envKeys: ['PORT', 'VITE_API_URL'],
  load: async (): Promise<LegoBrick<{ host: string; port: number; enabled: boolean }>> => ({
    id: 'ui:studio',
    version: '1.0.0',
    provides: ['ui:studio'],
    activation: 'lazy',
    permissions: [],
    envKeys: ['PORT', 'VITE_API_URL'],
    configSchema: z
      .object({
        host: z.string().default('127.0.0.1'),
        port: z.number().int().positive().default(5173),
        enabled: z.boolean().default(true),
      })
      .default({ host: '127.0.0.1', port: 5173, enabled: true }),
    async mount(ctx) {
      const surface = {
        kind: 'studio',
        host: ctx.config.host,
        port: ctx.config.port,
        enabled: ctx.config.enabled,
      };
      return {
        exports: { 'ui:studio': surface },
        health: () => ({ status: 'ok', detail: `${surface.host}:${surface.port}` }),
        dispose: () => {},
      };
    },
  }),
};

export const uiCliBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'ui:cli',
  version: '1.0.0',
  provides: ['ui:cli'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const cliCatalog = await import('../../../cli/catalog.js');
    return {
      id: 'ui:cli',
      version: '1.0.0',
      provides: ['ui:cli'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'ui:cli': cliCatalog },
          health: () => ({ status: 'ok', detail: 'agentp-cli' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const uiWizardBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'ui:wizard',
  version: '1.0.0',
  provides: ['wizard', 'ui:wizard'],
  activation: 'lazy',
  permissions: [
    { kind: 'egress', hosts: ['127.0.0.1', 'localhost'], allowLoopback: true },
    { kind: 'fs', mode: 'write', globs: ['agentp.profile.json'] },
  ],
  envKeys: ['OLLAMA_BASE_URL', 'AGENTP_KIT'],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const wizardMod = await import('../../ops/wizard.js');
    return {
      id: 'ui:wizard',
      version: '1.0.0',
      provides: ['wizard', 'ui:wizard'],
      activation: 'lazy',
      permissions: [
        { kind: 'egress', hosts: ['127.0.0.1', 'localhost'], allowLoopback: true },
        { kind: 'fs', mode: 'write', globs: ['agentp.profile.json'] },
      ],
      envKeys: ['OLLAMA_BASE_URL', 'AGENTP_KIT'],
      configSchema: z.object({}).default({}),
      async mount(ctx) {
        const api = {
          buildValidatedProfile: wizardMod.buildValidatedProfile,
          writeValidatedProfile: wizardMod.writeValidatedProfile,
          checkLocalOllama: (opts?: { baseUrl?: string; requiredModels?: string[] }) =>
            wizardMod.checkLocalOllama({ ...opts, fetch: ctx.fetch }),
        };
        return {
          exports: { wizard: api, 'ui:wizard': api },
          health: () => ({ status: 'ok', detail: 'interactive-setup-wizard' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const UI_LEAF_BRICKS: readonly LazyBrickDescriptor<any>[] = [
  uiStudioBrick,
  uiCliBrick,
  uiWizardBrick,
];
