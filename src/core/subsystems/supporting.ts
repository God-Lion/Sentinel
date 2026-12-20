/**
 * Unified Supporting Subsystems descriptors over the existing domain modules:
 * `telemetry`, `security`, `trust`, `tenancy`, and `workspace`.
 *
 * Each descriptor exposes a single `SubsystemDescriptor` contract (`name`, `kind`,
 * `requiredDb`, `start()`, `drain()`, `health()`, `dispose()`) without replacing
 * direct imports from the underlying domain modules.
 */
import { assertProductionSecurityBoundaries } from '../security/provenance.js';
import { registerDynamicSecretsFromEnv } from '../telemetry/log_sanitizer.js';
import { closeDecisionReceiptStore } from '../telemetry/decision_receipts.js';
import { getRequestTenant } from '../tenancy/tenant_context.js';
import type { SubsystemDescriptor, SubsystemRegistry } from './registry.js';

export interface SupportingSubsystemDeps {
  auditStore?: { count(): number; close(): void };
  trust?: { close(): void };
  workspaceStore?: { close?: () => void };
  onDrainTelemetry?: () => void | Promise<void>;
  env?: NodeJS.ProcessEnv;
}

/** Creates the 5 core supporting subsystem descriptors (`telemetry`, `security`, `trust`, `tenancy`, `workspace`). */
export function createSupportingSubsystemDescriptors(deps: SupportingSubsystemDeps = {}): SubsystemDescriptor[] {
  const env = deps.env ?? process.env;

  const telemetry: SubsystemDescriptor = {
    name: 'telemetry',
    kind: 'telemetry',
    requiredDb: 'audit.db',
    start() {
      registerDynamicSecretsFromEnv(env);
    },
    async drain() {
      await deps.onDrainTelemetry?.();
    },
    health() {
      if (!deps.auditStore) return { ok: true, status: 'ready', detail: 'audit store not attached' };
      const rows = deps.auditStore.count();
      return { ok: true, status: 'ready', detail: `${rows} audit row(s)` };
    },
    dispose() {
      deps.auditStore?.close();
      closeDecisionReceiptStore();
    },
  };

  const security: SubsystemDescriptor = {
    name: 'security',
    kind: 'security',
    start() {
      assertProductionSecurityBoundaries(env);
      registerDynamicSecretsFromEnv(env);
    },
    health() {
      try {
        assertProductionSecurityBoundaries(env);
        return { ok: true, status: 'ready' };
      } catch (err) {
        return {
          ok: false,
          status: 'degraded',
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };

  const trust: SubsystemDescriptor = {
    name: 'trust',
    kind: 'trust',
    requiredDb: 'trust.db',
    health() {
      return { ok: true, status: deps.trust ? 'ready' : 'stopped' };
    },
    dispose() {
      deps.trust?.close();
    },
  };

  const tenancy: SubsystemDescriptor = {
    name: 'tenancy',
    kind: 'tenancy',
    health() {
      const ctx = getRequestTenant();
      return {
        ok: true,
        status: 'ready',
        detail: ctx ? `tenant=${ctx.tenantId}` : 'default-scope',
      };
    },
  };

  const workspace: SubsystemDescriptor = {
    name: 'workspace',
    kind: 'workspace',
    requiredDb: 'workspace.db',
    health() {
      return { ok: true, status: deps.workspaceStore ? 'ready' : 'stopped' };
    },
    dispose() {
      deps.workspaceStore?.close?.();
    },
  };

  return [security, telemetry, trust, tenancy, workspace];
}

/** Registers all 5 core supporting subsystems into `registry` and returns an idempotent disposer. */
export function registerSupportingSubsystems(
  registry: SubsystemRegistry,
  deps: SupportingSubsystemDeps = {}
): () => void {
  const disposers = createSupportingSubsystemDescriptors(deps).map((d) => registry.register(d));
  return () => {
    for (const unregister of disposers) unregister();
  };
}
