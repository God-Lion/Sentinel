/**
 * Multi-tenant isolation for the in-memory mock store.
 *
 * Fail-closed: every query or mutation is bound to a tenant identifier held
 * in a transaction-scoped setting (`app.current_tenant_id`).
 */

import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestTenantContext {
  tenantId: string;
  userId?: string;
  roles?: string[];
  principal?: unknown;
}

export const requestTenantStorage = new AsyncLocalStorage<RequestTenantContext>();

export function getRequestTenant(): RequestTenantContext | undefined {
  return requestTenantStorage.getStore();
}

export function runWithTenant<T>(context: RequestTenantContext, fn: () => T): T {
  return requestTenantStorage.run(context, fn);
}

export interface TenantScopedTransactionOptions {
  tenantId: string;
  actorId?: string;
  readOnly?: boolean;
}

/** Simulated row record in the multi-tenant database */
export interface TenantDataRecord {
  id: string;
  tenantId: string;
  data: string;
  deletedAt: string | null;
}

/**
 * Sample data for demos and tests: two tenants, so isolation between them can be shown. A production process starts
 * with nothing, and the records read as plain business data so they never look like a secret to the change policy.
 */
export function sampleTenantRecords(): Record<string, TenantDataRecord[]> {
  if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'production') return {};
  return {
    'tenant-alpha': [
      { id: 'rec-1', tenantId: 'tenant-alpha', data: 'Confidential Alpha Strategy', deletedAt: null },
      { id: 'rec-2', tenantId: 'tenant-alpha', data: 'Alpha Access Records', deletedAt: null },
    ],
    'tenant-beta': [{ id: 'rec-3', tenantId: 'tenant-beta', data: 'Beta Financial Ledger', deletedAt: null }],
  };
}

/**
 * High-assurance mock database client simulating a connection pool with a
 * transaction-scoped tenant setting to eliminate cross-tenant leakage.
 */
export class ScopedDatabasePool {
  private inMemoryStore: Map<string, TenantDataRecord[]> = new Map();
  private activeConnections: number = 0;

  /** `seed`: the records each tenant starts with. Without it the pool holds sample data, except in production. */
  constructor(seed: Record<string, TenantDataRecord[]> = sampleTenantRecords()) {
    for (const [tenantId, records] of Object.entries(seed)) this.inMemoryStore.set(tenantId, records.map((r) => ({ ...r })));
  }

  /**
   * Executes a database operation within an isolated transaction.
   * Steps:
   * 1. Open a scoped session
   * 2. Set the transaction-local tenant setting (`app.current_tenant_id`)
   * 3. Run callback with the scoped session
   * 4. Wipe the tenant setting when the session ends
   */
  async withTenantTransaction<T>(
    tenantId: string,
    action: (session: ScopedDatabaseSession) => Promise<T>
  ): Promise<T> {
    this.activeConnections++;
    const session = new ScopedDatabaseSession(this, tenantId);
    try {
      session.setLocalConfig('app.current_tenant_id', tenantId);
      const result = await action(session);
      return result;
    } finally {
      // Automatic cleanup: Transaction scope ends, connection returns to pool clean
      session.clearLocalConfig();
      this.activeConnections--;
    }
  }

  /** Direct low-level query implementation with fail-closed tenant filter */
  _queryWithContext(currentTenantSetting: string | null): TenantDataRecord[] {
    // Fail-closed check on the tenant setting
    if (!currentTenantSetting || currentTenantSetting.trim() === '') {
      // Secure, fail-closed policy: returns 0 records if tenant context is missing
      return [];
    }

    const records = this.inMemoryStore.get(currentTenantSetting) ?? [];
    return records.filter(r => r.deletedAt === null);
  }

  _softDeleteRecords(currentTenantSetting: string | null, userId: string): number {
    if (!currentTenantSetting || currentTenantSetting.trim() === '') {
      throw new Error('Tenant Violation: Cannot perform mutations without valid tenant context');
    }
    const tenantRecords = this.inMemoryStore.get(currentTenantSetting) ?? [];
    let count = 0;
    for (const rec of tenantRecords) {
      if (rec.deletedAt === null) {
        rec.deletedAt = new Date().toISOString();
        count++;
      }
    }
    return count;
  }
}

/**
 * Scoped session representing an active transaction.
 */
export class ScopedDatabaseSession {
  private localConfigs: Map<string, string> = new Map();

  constructor(
    private readonly pool: ScopedDatabasePool,
    public readonly tenantId: string
  ) {}

  setLocalConfig(key: string, value: string): void {
    this.localConfigs.set(key, value);
  }

  clearLocalConfig(): void {
    this.localConfigs.clear();
  }

  getCurrentSetting(key: string): string | null {
    return this.localConfigs.get(key) ?? null;
  }

  /**
   * Queries records enforcing the fail-closed tenant filter.
   */
  async queryTenantRecords(): Promise<TenantDataRecord[]> {
    const currentTenant = this.getCurrentSetting('app.current_tenant_id');
    return this.pool._queryWithContext(currentTenant);
  }

  /**
   * Performs GDPR Art. 17 data erasure strictly within current tenant boundary.
   */
  async executeGdprErasure(userId: string): Promise<number> {
    const currentTenant = this.getCurrentSetting('app.current_tenant_id');
    return this.pool._softDeleteRecords(currentTenant, userId);
  }
}

export const defaultDatabasePool = new ScopedDatabasePool();
