/**
 * Lazy LegoBrick adapters for security subsystems:
 * `sec:guard`, `sec:audit`, `sec:vault`.
 */
import { z } from 'zod';
import type { LazyBrickDescriptor, LegoBrick } from '../contracts.js';

export const secGuardBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'sec:guard',
  version: '1.0.0',
  provides: ['guard', 'sec:guard'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const [guardMod, capMod] = await Promise.all([
      import('../guard.js'),
      import('../../security/capabilities.js'),
    ]);
    return {
      id: 'sec:guard',
      version: '1.0.0',
      provides: ['guard', 'sec:guard'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        const api = { ...guardMod, ...capMod };
        return {
          exports: { guard: api, 'sec:guard': api },
          health: () => ({ status: 'ok', detail: 'capability-guard' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const secAuditBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'sec:audit',
  version: '1.0.0',
  provides: ['audit', 'sec:audit'],
  activation: 'lazy',
  permissions: [{ kind: 'db', tables: ['audit_events'] }],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const auditMod = await import('../../telemetry/audit_store.js');
    return {
      id: 'sec:audit',
      version: '1.0.0',
      provides: ['audit', 'sec:audit'],
      activation: 'lazy',
      permissions: [{ kind: 'db', tables: ['audit_events'] }],
      configSchema: z.object({}).default({}),
      async mount(ctx) {
        ctx.assertPermission({ kind: 'db', table: 'audit_events' });
        return {
          exports: { audit: auditMod, 'sec:audit': auditMod },
          health: () => ({ status: 'ok', detail: 'hmac-audit-store' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const secVaultBrick: LazyBrickDescriptor<Record<string, never>> = {
  id: 'sec:vault',
  version: '1.0.0',
  provides: ['vault', 'sec:vault'],
  activation: 'lazy',
  permissions: [],
  load: async (): Promise<LegoBrick<Record<string, never>>> => {
    const vaultMod = await import('../../security/jitCredentials.js');
    return {
      id: 'sec:vault',
      version: '1.0.0',
      provides: ['vault', 'sec:vault'],
      activation: 'lazy',
      permissions: [],
      configSchema: z.object({}).default({}),
      async mount() {
        return {
          exports: { vault: vaultMod, 'sec:vault': vaultMod },
          health: () => ({ status: 'ok', detail: 'jit-credentials' }),
          dispose: () => {},
        };
      },
    };
  },
};

export const secPairingBrick: LazyBrickDescriptor<{ dbPath: string }> = {
  id: 'sec:pairing',
  version: '1.0.0',
  requires: ['sec:identity'],
  provides: ['pairing', 'sec:pairing'],
  activation: 'lazy',
  permissions: [{ kind: 'db', tables: ['paired_devices'] }],
  load: async (): Promise<LegoBrick<{ dbPath: string }>> => {
    const { DevicePairingService } = await import('../../security/pairing.js');
    return {
      id: 'sec:pairing',
      version: '1.0.0',
      requires: ['sec:identity'],
      provides: ['pairing', 'sec:pairing'],
      activation: 'lazy',
      permissions: [{ kind: 'db', tables: ['paired_devices'] }],
      configSchema: z.object({ dbPath: z.string().default(':memory:') }).default({ dbPath: ':memory:' }),
      async mount(ctx) {
        ctx.assertPermission({ kind: 'db', table: 'paired_devices' });
        const service = new DevicePairingService({
          dbPath: ctx.config.dbPath,
          onAudit: (ev) => ctx.publish('security.pairing.audit', ev),
        });
        return {
          exports: { pairing: service, 'sec:pairing': service },
          health: () => ({ status: 'ok', detail: `${service.listDevices().length} paired device(s)` }),
          dispose: () => {
            service.close();
          },
        };
      },
    };
  },
};

export const SECURITY_LEAF_BRICKS: readonly LazyBrickDescriptor<any>[] = [
  secGuardBrick,
  secAuditBrick,
  secVaultBrick,
  secPairingBrick,
];
