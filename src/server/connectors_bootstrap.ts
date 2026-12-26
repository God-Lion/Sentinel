/**
 * Runtime bootstrap for external Lego connectors (`ConnectorMarketplace`).
 *
 * Lives in `src/server/` so `connectors/*` never imports `src/core/*` and
 * `src/core/*` stays domain-agnostic.
 */
import { join } from 'node:path';
import type { Alerts } from '../core/board/alerts.js';
import type { AuditStore } from '../core/telemetry/audit_store.js';

interface MinimalTriageItem {
  dedupeKey?: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  summary: string;
  envelope?: unknown;
  metadata?: Record<string, unknown>;
}

export interface MarketplaceHandle {
  discover(): unknown[];
  install(id: string, options?: { config?: Record<string, unknown>; autoMount?: boolean }): Promise<unknown>;
  isMounted(id: string): boolean;
  listMounted(): Array<{ id: string; version: string; mountedAt: string; toolCount: number }>;
  health(id?: string): Promise<Record<string, { status: string; detail?: string }>>;
  unmountAll(): Promise<void>;
}

export interface ConnectorsBootstrapOptions {
  env?: NodeJS.ProcessEnv;
  connectorsDir?: string;
  statePath?: string;
  alerts?: Alerts;
  auditStore?: AuditStore;
  fetch?: typeof globalThis.fetch;
}

let sharedMarketplace: MarketplaceHandle | undefined;

export function getSharedConnectorMarketplace(): MarketplaceHandle | undefined {
  return sharedMarketplace;
}

export function resetSharedConnectorMarketplace(): void {
  sharedMarketplace = undefined;
}

async function loadMarketplaceClass(): Promise<new (options: Record<string, unknown>) => MarketplaceHandle> {
  const specifier = '../../connectors/marketplace/index.js';
  const mod = (await import(/* @vite-ignore */ specifier)) as {
    ConnectorMarketplace: new (options: Record<string, unknown>) => MarketplaceHandle;
  };
  return mod.ConnectorMarketplace;
}

function parsePrivateJwk(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export async function bootstrapConnectorsFromEnv(
  options: ConnectorsBootstrapOptions = {}
): Promise<MarketplaceHandle> {
  const env = options.env ?? process.env;
  const ConnectorMarketplaceCtor = await loadMarketplaceClass();
  const marketplace = new ConnectorMarketplaceCtor({
    connectorsDir: options.connectorsDir ?? join(process.cwd(), 'connectors'),
    statePath: options.statePath,
    fetch: options.fetch,
    onEmit: (connectorId: string, topic: string, payload: unknown) => {
      if (topic === 'connector.triage' && payload && typeof payload === 'object') {
        const item = payload as MinimalTriageItem;
        const kind =
          connectorId === 'serafort'
            ? 'serafort_posture_degraded'
            : connectorId === 'arelis'
              ? 'arelis_health_degraded'
              : 'provider_trouble';
        options.alerts?.raise({
          key: item.dedupeKey ?? `${connectorId}:${item.title}`,
          kind,
          severity: item.severity,
          title: item.title,
          detail: item.summary,
          repeatAfterMs: 300_000,
        });
        options.auditStore?.append({
          runId: `connector-${connectorId}-${Date.now()}`,
          tenantId: String((item.metadata as Record<string, unknown> | undefined)?.tenantId ?? connectorId),
          workflowName: `connector.${connectorId}.triage`,
          taskTree: {
            connectorId,
            dedupeKey: item.dedupeKey ?? null,
            severity: item.severity,
            title: item.title,
            summary: item.summary,
            envelope: item.envelope,
            metadata: item.metadata ?? {},
          },
          tokenCount: 0,
          durationMs: 0,
          actorId: `connector:${connectorId}`,
          timestamp: new Date().toISOString(),
        });
      } else if (topic === 'connector.triage_resolved' && payload && typeof payload === 'object') {
        const resolved = payload as { dedupeKey?: string };
        if (resolved.dedupeKey) {
          options.alerts?.resolve(resolved.dedupeKey);
        }
      }
    },
    onLog: (
      connectorId: string,
      level: 'info' | 'warn' | 'error',
      message: string,
      meta?: Record<string, unknown>
    ) => {
      const prefix = `[Connector:${connectorId}] ${message}`;
      if (level === 'error') console.error(prefix, meta ?? '');
      else if (level === 'warn') console.warn(prefix, meta ?? '');
      else console.log(prefix, meta ?? '');
    },
  });

  marketplace.discover();

  // Auto-mount SeraFort connector when observer credentials are configured.
  const sfUrl = env.SERAFORT_URL?.trim();
  const sfTenant = env.SERAFORT_TENANT_ID?.trim();
  const sfObsToken = env.SERAFORT_AGENT_TOKEN?.trim();
  const sfObsDid = env.SERAFORT_AGENT_DID?.trim();
  const sfObsJwk = parsePrivateJwk(env.SERAFORT_AGENT_PRIVATE_JWK);
  if (sfUrl && sfTenant && sfObsToken && sfObsDid && sfObsJwk) {
    const sfConfig: Record<string, unknown> = {
      baseUrl: sfUrl,
      tenantId: sfTenant,
      observer: {
        token: sfObsToken,
        agentDid: sfObsDid,
        privateJwk: sfObsJwk,
      },
      failClosed: true,
    };
    const sfGatedToken = env.SERAFORT_GATED_AGENT_TOKEN?.trim();
    const sfGatedDid = env.SERAFORT_GATED_AGENT_DID?.trim();
    const sfGatedJwk = parsePrivateJwk(env.SERAFORT_GATED_AGENT_PRIVATE_JWK);
    if (sfGatedToken && sfGatedDid && sfGatedJwk) {
      sfConfig.gated = {
        token: sfGatedToken,
        agentDid: sfGatedDid,
        privateJwk: sfGatedJwk,
      };
    }
    try {
      await marketplace.install('serafort', { config: sfConfig, autoMount: true });
    } catch (err) {
      console.warn('[ConnectorsBootstrap] Failed to mount serafort connector:', err instanceof Error ? err.message : String(err));
    }
  }

  // Auto-mount Arelis connector when observer/worker token is configured.
  const arUrl = env.ARELIS_URL?.trim();
  const arObsToken = (env.ARELIS_OBSERVER_TOKEN || env.ARELIS_WORKER_TOKEN)?.trim();
  if (arUrl && arObsToken) {
    const arConfig: Record<string, unknown> = {
      baseUrl: arUrl,
      tenantId: env.ARELIS_TENANT_ID?.trim() || 'arelis',
      observer: {
        token: arObsToken,
        subject: env.ARELIS_OBSERVER_SUBJECT?.trim() || 'sentinel:arelis-observer',
        scopes: ['arelis:worker'],
      },
      failClosed: true,
    };
    const arGatedToken = env.ARELIS_GATED_TOKEN?.trim();
    if (arGatedToken) {
      arConfig.gated = {
        token: arGatedToken,
        subject: env.ARELIS_GATED_SUBJECT?.trim() || 'sentinel:arelis-gated',
        scopes: ['arelis:submit'],
      };
    }
    const c1 = env.ARELIS_ATTESTATION_C1?.trim();
    const c2 = env.ARELIS_ATTESTATION_C2?.trim();
    if (c1 && c2) {
      arConfig.stagingAttestations = { c1, c2 };
    }
    try {
      await marketplace.install('arelis', { config: arConfig, autoMount: true });
    } catch (err) {
      console.warn('[ConnectorsBootstrap] Failed to mount arelis connector:', err instanceof Error ? err.message : String(err));
    }
  }

  sharedMarketplace = marketplace;
  return marketplace;
}
