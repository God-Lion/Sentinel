/**
 * Connector Marketplace
 *
 * Manages the full lifecycle of external Lego connectors outside Sentinel core:
 *   - Discovery from `connectors/<id>/connector.manifest.json` or programmatic registration
 *   - Search & catalog browsing
 *   - Install / Uninstall (add or remove connectors depending on user need)
 *   - Mount / Unmount at runtime with clean AbortController teardown and tool cleanup
 *   - Persistent JSON state (optional) so installed connectors survive restarts
 *
 * Completely domain-agnostic: knows nothing about RLS, tenants, agents, Serafort, or SaaS apps.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  isTierAllowedForIdentity,
  validateConnectorManifest,
  writeJsonAtomic,
  type ActorIdentity,
  type CapabilityTier,
  type ConnectorHealth,
  type ConnectorHostContext,
  type ConnectorInstance,
  type ConnectorManifest,
  type ConnectorModule,
  type ConnectorToolDescriptor,
  type ConnectorTrustTier,
} from '../sdk/index.js';

export interface MarketplaceCatalogEntry {
  manifest: ConnectorManifest;
  source: 'filesystem' | 'registered';
  directory?: string;
  entrypointPath?: string;
  module?: ConnectorModule<any, any>;
}

export interface InstalledConnectorRecord {
  id: string;
  version: string;
  installedAt: string;
  enabled: boolean;
  config: Record<string, unknown>;
}

export interface MarketplaceStateFile {
  version: 1;
  installed: Record<string, InstalledConnectorRecord>;
}

export interface MountedConnectorRecord<TApi = unknown> {
  manifest: ConnectorManifest;
  instance: ConnectorInstance<TApi>;
  controller: AbortController;
  mountedAt: string;
  toolNames: Set<string>;
}

export interface ConnectorMarketplaceOptions {
  /** Root directory containing external connector folders (defaults to `<cwd>/connectors`). */
  connectorsDir?: string;
  /** Optional JSON file path to persist installed connectors and configs. Omit for in-memory mode. */
  statePath?: string;
  /** Fetch implementation injected into mounted connectors (e.g. capability-scoped fetch). */
  fetch?: typeof globalThis.fetch;
  /** Hook invoked whenever a connector registers a tool on mount. */
  onRegisterTool?: (connectorId: string, tool: ConnectorToolDescriptor) => (() => void) | void;
  /** Hook invoked whenever a connector unregisters a tool on unmount. */
  onUnregisterTool?: (connectorId: string, toolName: string) => void;
  /** Hook invoked when a connector emits a generic event or triage item. */
  onEmit?: (connectorId: string, topic: string, payload: unknown) => void;
  /** Structured logger hook. */
  onLog?: (connectorId: string, level: 'info' | 'warn' | 'error', message: string, meta?: Record<string, unknown>) => void;
}

const RESERVED_DIRS = new Set(['sdk', 'marketplace', 'node_modules', 'dist']);

export class ConnectorMarketplace {
  private readonly connectorsDir: string;
  private readonly statePath?: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly onRegisterTool?: ConnectorMarketplaceOptions['onRegisterTool'];
  private readonly onUnregisterTool?: ConnectorMarketplaceOptions['onUnregisterTool'];
  private readonly onEmit?: ConnectorMarketplaceOptions['onEmit'];
  private readonly onLog?: ConnectorMarketplaceOptions['onLog'];

  private readonly catalogMap = new Map<string, MarketplaceCatalogEntry>();
  private readonly installedMap = new Map<string, InstalledConnectorRecord>();
  private readonly mountedMap = new Map<string, MountedConnectorRecord>();
  private readonly toolRegistry = new Map<string, { connectorId: string; tool: ConnectorToolDescriptor; dispose?: () => void }>();

  constructor(options: ConnectorMarketplaceOptions = {}) {
    this.connectorsDir = resolve(options.connectorsDir ?? join(process.cwd(), 'connectors'));
    this.statePath = options.statePath ? resolve(options.statePath) : undefined;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.onRegisterTool = options.onRegisterTool;
    this.onUnregisterTool = options.onUnregisterTool;
    this.onEmit = options.onEmit;
    this.onLog = options.onLog;

    this.loadState();
  }

  // ==========================================================================
  // 1. Discovery & Catalog Registration
  // ==========================================================================

  /**
   * Scans `connectorsDir` for subdirectories containing `connector.manifest.json`
   * and registers valid connectors in the marketplace catalog.
   */
  discover(): MarketplaceCatalogEntry[] {
    const discovered: MarketplaceCatalogEntry[] = [];
    if (!existsSync(this.connectorsDir)) return discovered;

    for (const entry of readdirSync(this.connectorsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || RESERVED_DIRS.has(entry.name) || entry.name.startsWith('.')) {
        continue;
      }
      const dir = join(this.connectorsDir, entry.name);
      const manifestPath = join(dir, 'connector.manifest.json');
      if (!existsSync(manifestPath)) continue;

      const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const validated = validateConnectorManifest(raw);
      if (!validated.valid || !validated.manifest) {
        throw new Error(
          `Invalid connector manifest at ${manifestPath}: ${validated.errors.join('; ')}`
        );
      }

      const catalogEntry: MarketplaceCatalogEntry = {
        manifest: validated.manifest,
        source: 'filesystem',
        directory: dir,
        entrypointPath: resolve(dir, validated.manifest.entrypoint),
      };
      this.catalogMap.set(validated.manifest.id, catalogEntry);
      discovered.push(catalogEntry);
    }

    return discovered;
  }

  /**
   * Programmatically registers a connector module in the marketplace catalog
   * (useful for testing, bundled catalogs, or dynamic registries).
   */
  register(mod: ConnectorModule<any, any>): MarketplaceCatalogEntry {
    const validated = validateConnectorManifest(mod.manifest);
    if (!validated.valid || !validated.manifest) {
      throw new Error(`Invalid connector manifest for "${mod.manifest?.id}": ${validated.errors.join('; ')}`);
    }
    const entry: MarketplaceCatalogEntry = {
      manifest: validated.manifest,
      source: 'registered',
      module: mod,
    };
    this.catalogMap.set(validated.manifest.id, entry);
    return entry;
  }

  /** Returns all connectors available in the marketplace catalog. */
  catalog(): ConnectorManifest[] {
    return Array.from(this.catalogMap.values()).map((e) => e.manifest);
  }

  /** Searches the marketplace catalog by id, name, category, description, or tag. */
  search(query: string): ConnectorManifest[] {
    const q = query.trim().toLowerCase();
    if (!q) return this.catalog();
    return this.catalog().filter((m) => {
      return (
        m.id.toLowerCase().includes(q) ||
        m.name.toLowerCase().includes(q) ||
        m.category.toLowerCase().includes(q) ||
        m.description.toLowerCase().includes(q) ||
        m.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }

  // ==========================================================================
  // 2. Install / Uninstall (Add / Remove)
  // ==========================================================================

  /**
   * Installs a connector from the marketplace catalog so it is available to mount.
   * Optionally mounts it immediately if `autoMount` is true.
   */
  async install(
    connectorId: string,
    options: { config?: Record<string, unknown>; autoMount?: boolean } = {}
  ): Promise<InstalledConnectorRecord> {
    const entry = this.requireCatalogEntry(connectorId);
    const mod = await this.loadModule(entry);
    const config = options.config ?? {};

    if (mod.configSchema) {
      const parsed = mod.configSchema.safeParse(config);
      if (!parsed.success) {
        throw new Error(
          `Invalid configuration for connector "${connectorId}": ${parsed.error.issues
            .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
            .join('; ')}`
        );
      }
    }

    const record: InstalledConnectorRecord = {
      id: entry.manifest.id,
      version: entry.manifest.version,
      installedAt: new Date().toISOString(),
      enabled: true,
      config,
    };
    this.installedMap.set(connectorId, record);
    this.saveState();

    if (options.autoMount) {
      await this.mount(connectorId, config);
    }

    return record;
  }

  /**
   * Uninstalls a connector. If currently mounted, cleanly unmounts it first.
   */
  async uninstall(connectorId: string): Promise<boolean> {
    if (this.mountedMap.has(connectorId)) {
      await this.unmount(connectorId);
    }
    const existed = this.installedMap.delete(connectorId);
    if (existed) this.saveState();
    return existed;
  }

  listInstalled(): InstalledConnectorRecord[] {
    return Array.from(this.installedMap.values());
  }

  isInstalled(connectorId: string): boolean {
    return this.installedMap.has(connectorId);
  }

  // ==========================================================================
  // 3. Mount / Unmount (Runtime Lego Attachment)
  // ==========================================================================

  /**
   * Mounts an installed connector into the runtime.
   * Validates config, registers its tools, and returns the live instance.
   */
  async mount<TApi = unknown>(
    connectorId: string,
    overrideConfig?: Record<string, unknown>
  ): Promise<ConnectorInstance<TApi>> {
    if (this.mountedMap.has(connectorId)) {
      return this.mountedMap.get(connectorId)!.instance as ConnectorInstance<TApi>;
    }

    const installed = this.installedMap.get(connectorId);
    if (!installed) {
      throw new Error(`Connector "${connectorId}" is not installed. Call install("${connectorId}") first.`);
    }

    const entry = this.requireCatalogEntry(connectorId);
    const mod = await this.loadModule(entry);
    const rawConfig = overrideConfig ?? installed.config ?? {};

    let validatedConfig: unknown = rawConfig;
    if (mod.configSchema) {
      const parsed = mod.configSchema.safeParse(rawConfig);
      if (!parsed.success) {
        throw new Error(
          `Invalid mount config for connector "${connectorId}": ${parsed.error.issues
            .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
            .join('; ')}`
        );
      }
      validatedConfig = parsed.data;
    }

    const controller = new AbortController();
    const toolNames = new Set<string>();

    const ctx: ConnectorHostContext<any> = {
      connectorId,
      config: validatedConfig,
      signal: controller.signal,
      fetch: this.fetchImpl,
      registerTool: (tool: ConnectorToolDescriptor) => {
        const key = `${connectorId}:${tool.name}`;
        const dispose = this.onRegisterTool?.(connectorId, tool) ?? undefined;
        this.toolRegistry.set(key, { connectorId, tool, dispose });
        toolNames.add(tool.name);
        return () => {
          const existing = this.toolRegistry.get(key);
          if (existing) {
            existing.dispose?.();
            this.toolRegistry.delete(key);
            toolNames.delete(tool.name);
            this.onUnregisterTool?.(connectorId, tool.name);
          }
        };
      },
      emit: (topic: string, payload: unknown) => {
        this.onEmit?.(connectorId, topic, payload);
      },
      log: (level, message, meta) => {
        this.onLog?.(connectorId, level, message, meta);
      },
    };

    try {
      const instance = await mod.mount(ctx);
      this.mountedMap.set(connectorId, {
        manifest: entry.manifest,
        instance,
        controller,
        mountedAt: new Date().toISOString(),
        toolNames,
      });
      return instance as ConnectorInstance<TApi>;
    } catch (err) {
      controller.abort();
      this.cleanupToolsFor(connectorId, toolNames);
      throw err;
    }
  }

  /**
   * Unmounts a mounted connector, aborting its signal, calling `instance.unmount()`,
   * and removing all tools it registered.
   */
  async unmount(connectorId: string): Promise<boolean> {
    const mounted = this.mountedMap.get(connectorId);
    if (!mounted) return false;

    mounted.controller.abort();
    try {
      await mounted.instance.unmount();
    } finally {
      this.cleanupToolsFor(connectorId, mounted.toolNames);
      this.mountedMap.delete(connectorId);
    }
    return true;
  }

  /** Unmounts all currently mounted connectors. */
  async unmountAll(): Promise<void> {
    const ids = Array.from(this.mountedMap.keys());
    for (const id of ids) {
      await this.unmount(id);
    }
  }

  isMounted(connectorId: string): boolean {
    return this.mountedMap.has(connectorId);
  }

  listMounted(): Array<{ id: string; version: string; mountedAt: string; toolCount: number }> {
    return Array.from(this.mountedMap.values()).map((m) => ({
      id: m.manifest.id,
      version: m.manifest.version,
      mountedAt: m.mountedAt,
      toolCount: m.toolNames.size,
    }));
  }

  getMounted<TApi = unknown>(connectorId: string): ConnectorInstance<TApi> | undefined {
    return this.mountedMap.get(connectorId)?.instance as ConnectorInstance<TApi> | undefined;
  }

  /** Returns all tools currently registered across all mounted connectors. */
  listActiveTools(): Array<{ connectorId: string; tool: ConnectorToolDescriptor }> {
    return Array.from(this.toolRegistry.values()).map(({ connectorId, tool }) => ({
      connectorId,
      tool,
    }));
  }

  /** Filters catalog connectors by trust/maturity tier (e.g. 'governed' vs 'experimental'). */
  filterByTrustTier(trustTier: ConnectorTrustTier): ConnectorManifest[] {
    return this.catalog().filter((m) => m.trustTier === trustTier);
  }

  /**
   * Pre-flight gate for capability-tier dispatch:
   * - Enforces dual-identity split when `actorIdentity` is supplied (Observer: tier-0/1 only)
   * - Enforces manifest `capabilities.supportedTiers` declaration when present
   * - Refuses Tier 2/3 mutation dispatch if the connector is unmounted or unhealthy
   */
  async checkTierGate(
    connectorId: string,
    tier: CapabilityTier,
    options?: { actorIdentity?: ActorIdentity }
  ): Promise<{ allowed: boolean; reason?: string; health: ConnectorHealth }> {
    if (options?.actorIdentity && !isTierAllowedForIdentity(tier, options.actorIdentity)) {
      return {
        allowed: false,
        reason: `Fail-closed Tier gate: identity "${options.actorIdentity}" cannot invoke "${tier}" on connector "${connectorId}" (Observer is restricted to tier-0/tier-1).`,
        health: { status: 'error', detail: 'Blocked by dual-identity split before health check' },
      };
    }

    const supportedTiers =
      this.mountedMap.get(connectorId)?.manifest.capabilities.supportedTiers ??
      this.catalogMap.get(connectorId)?.manifest.capabilities.supportedTiers;
    if (supportedTiers && supportedTiers.length > 0 && !supportedTiers.includes(tier)) {
      return {
        allowed: false,
        reason: `Fail-closed Tier gate: tier "${tier}" is not declared in connector "${connectorId}" manifest supportedTiers (${supportedTiers.join(', ')}).`,
        health: { status: 'error', detail: 'Undeclared capability tier' },
      };
    }

    const report = await this.health(connectorId);
    const health = report[connectorId] ?? { status: 'error', detail: 'Connector health unavailable' };
    if (tier === 'tier-0' || tier === 'tier-1') {
      return { allowed: this.isMounted(connectorId), reason: this.isMounted(connectorId) ? undefined : 'Connector is not mounted', health };
    }
    if (!this.isMounted(connectorId)) {
      return { allowed: false, reason: `Connector "${connectorId}" is not mounted`, health };
    }
    if (health.status !== 'ok') {
      return {
        allowed: false,
        reason: `Fail-closed Tier gate: connector "${connectorId}" health is "${health.status}" (${health.detail ?? 'no detail'})`,
        health,
      };
    }
    return { allowed: true, health };
  }

  /** Checks health of a specific mounted connector or all mounted connectors. */
  async health(connectorId?: string): Promise<Record<string, ConnectorHealth>> {
    if (connectorId) {
      const mounted = this.mountedMap.get(connectorId);
      if (!mounted) {
        return { [connectorId]: { status: 'error', detail: 'Connector is not mounted' } };
      }
      return { [connectorId]: await mounted.instance.health() };
    }

    const report: Record<string, ConnectorHealth> = {};
    for (const [id, mounted] of this.mountedMap.entries()) {
      try {
        report[id] = await mounted.instance.health();
      } catch (err) {
        report[id] = {
          status: 'error',
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }
    return report;
  }

  // ==========================================================================
  // Internal Helpers
  // ==========================================================================

  private requireCatalogEntry(connectorId: string): MarketplaceCatalogEntry {
    const entry = this.catalogMap.get(connectorId);
    if (!entry) {
      throw new Error(`Connector "${connectorId}" not found in marketplace catalog.`);
    }
    return entry;
  }

  private async loadModule(entry: MarketplaceCatalogEntry): Promise<ConnectorModule<any, any>> {
    if (entry.module) return entry.module;
    if (!entry.entrypointPath) {
      throw new Error(`Connector "${entry.manifest.id}" has no entrypoint path.`);
    }
    const imported = await import(pathToFileURL(entry.entrypointPath).href);
    const mod: ConnectorModule<any, any> | undefined =
      imported.default ?? imported.connector ?? Object.values(imported).find(isConnectorModule);

    if (!mod || !isConnectorModule(mod)) {
      throw new Error(
        `Connector entrypoint "${entry.entrypointPath}" does not export a valid ConnectorModule.`
      );
    }
    entry.module = mod;
    return mod;
  }

  private cleanupToolsFor(connectorId: string, toolNames: Set<string>): void {
    for (const name of Array.from(toolNames)) {
      const key = `${connectorId}:${name}`;
      const reg = this.toolRegistry.get(key);
      if (reg) {
        reg.dispose?.();
        this.toolRegistry.delete(key);
        this.onUnregisterTool?.(connectorId, name);
      }
    }
    toolNames.clear();
  }

  private loadState(): void {
    if (!this.statePath || !existsSync(this.statePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as MarketplaceStateFile;
      if (parsed && parsed.version === 1 && parsed.installed) {
        for (const [id, rec] of Object.entries(parsed.installed)) {
          this.installedMap.set(id, rec);
        }
      }
    } catch {
      // Ignore corrupt/empty state file on boot; fail safe with empty installed map
    }
  }

  /** Atomic write (temp file + rename) to prevent partial/corrupt JSON on crash. */
  private saveState(): void {
    if (!this.statePath) return;
    const data: MarketplaceStateFile = {
      version: 1,
      installed: Object.fromEntries(this.installedMap.entries()),
    };
    writeJsonAtomic(this.statePath, data);
  }
}

function isConnectorModule(candidate: unknown): candidate is ConnectorModule<any, any> {
  if (!candidate || typeof candidate !== 'object') return false;
  const c = candidate as Record<string, unknown>;
  return typeof c.mount === 'function' && Boolean(c.manifest && typeof c.manifest === 'object');
}
