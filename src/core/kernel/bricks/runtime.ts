/**
 * Lazy LegoBrick adapters for runtime/automation/extension subsystems:
 * `voice:transcription`, `proc:supervisor`, `auto:cron`, `ext:plugins`.
 */
import { z } from 'zod';
import type { LazyBrickDescriptor, LegoBrick } from '../contracts.js';

export const voiceTranscriptionBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'voice:transcription',
  version: '1.0.0',
  provides: ['voice:transcription'],
  activation: 'lazy',
  permissions: [],
  envKeys: ['PIPELINE_VOICE_STT', 'LOCAL_STT_WS_URL'],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const sttMod = await import('../../voice/local_stt_ws.js');
    return {
      id: 'voice:transcription',
      version: '1.0.0',
      provides: ['voice:transcription'],
      activation: 'lazy',
      permissions: [],
      envKeys: ['PIPELINE_VOICE_STT', 'LOCAL_STT_WS_URL'],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'voice:transcription': sttMod },
          health: () => ({ status: 'ok', detail: 'local-stt' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const procSupervisorBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'proc:supervisor',
  version: '1.0.0',
  provides: ['proc:supervisor'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const registryMod = await import('../../subsystems/registry.js');
    return {
      id: 'proc:supervisor',
      version: '1.0.0',
      provides: ['proc:supervisor'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'proc:supervisor': registryMod },
          health: () => ({ status: 'ok', detail: 'subsystem-registry' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const autoCronBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'auto:cron',
  version: '1.0.0',
  provides: ['auto:cron'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const schedulerMod = await import('../../scheduler/index.js');
    return {
      id: 'auto:cron',
      version: '1.0.0',
      provides: ['auto:cron'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { 'auto:cron': schedulerMod },
          health: () => ({ status: 'ok', detail: 'cron-scheduler' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const extPluginsBrick: LazyBrickDescriptor<{ enabled: boolean; dbPath: string }> = {
  id: 'ext:plugins',
  version: '1.0.0',
  provides: ['plugins', 'ext:plugins'],
  activation: 'lazy',
  permissions: [{ kind: 'db', tables: ['plugin_state'] }],
  envKeys: ['AGENTP_PLUGINS_ENABLED'],
  load: async (): Promise<LegoBrick<{ enabled: boolean; dbPath: string }>> => {
    const { PluginHost } = await import('../../plugins/host.js');
    return {
      id: 'ext:plugins',
      version: '1.0.0',
      provides: ['plugins', 'ext:plugins'],
      activation: 'lazy',
      permissions: [{ kind: 'db', tables: ['plugin_state'] }],
      envKeys: ['AGENTP_PLUGINS_ENABLED'],
      configSchema: z
        .object({
          enabled: z.boolean().default(false),
          dbPath: z.string().default(':memory:'),
        })
        .default({ enabled: false, dbPath: ':memory:' }),
      async mount(ctx) {
        ctx.assertPermission({ kind: 'db', table: 'plugin_state' });
        const enabled = ctx.config.enabled || process.env.AGENTP_PLUGINS_ENABLED === 'true';
        const host = new PluginHost({ dbPath: ctx.config.dbPath });
        return {
          exports: { plugins: host, 'ext:plugins': host },
          health: () => ({ status: 'ok', detail: `${enabled ? 'enabled' : 'standby'}:${host.list().length} plugin(s)` }),
          dispose: async () => {
            await host.shutdown();
          },
        };
      },
    };
  },
};

export const opsUpdateBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'ops:update',
  version: '1.0.0',
  provides: ['update', 'ops:update'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const updateMod = await import('../../ops/update.js');
    return {
      id: 'ops:update',
      version: '1.0.0',
      provides: ['update', 'ops:update'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { update: updateMod, 'ops:update': updateMod },
          health: () => ({ status: 'ok', detail: 'signed-manifest-updater' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const RUNTIME_LEAF_BRICKS: readonly LazyBrickDescriptor<any>[] = [
  voiceTranscriptionBrick,
  procSupervisorBrick,
  autoCronBrick,
  extPluginsBrick,
  opsUpdateBrick,
];
