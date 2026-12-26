/**
 * Serafort Connector Interface (`ISerafortConnector`) & Fail-Closed Client Implementation.
 *
 * Enforces:
 * - Dual-Identity Split: Observer (`sft_agt_ro_*`) for Tier 0/1 only; Gated (`sft_agt_gated_*`) for Tier 2/3.
 * - `serafort-mcp-sig-v1` request signing on every call.
 * - Blast-Radius Binding (`422` fail-closed) before `policy.apply_prod`.
 * - Durable `202 Accepted` approval staging + terminal tombstones (`DENIED | EXPIRED | CONTAINED | CONSUMED`)
 *   + exact-fingerprint verification on `_approvalId` replay (survives crashes/restarts).
 * - Persistent Containment Lock (`AGENT_TOKEN_CONTAINED`) bound to `sha256(gated.token)` so restarts
 *   and scheduled ticks cannot keep hammering `401`/`403` until token rotation or explicit unlock.
 * - Deduplicated Drift-to-Triage translation by `(tenantId, checkKey, severity)` with resolution events.
 */
import type {
  CapabilityTier,
  ConnectorActionResult,
  ConnectorHealth,
  ConnectorTriageItem,
} from '../sdk/index.js';
import {
  ApprovalAccepted202Schema,
  ApprovalDecisionEventSchema,
  BlastRadiusRefSchema,
  ChangesetEnvelopeSchema,
  PolicyApplyProdInputSchema,
  SERAFORT_CONTAINMENT_MAX_DENIALS,
  SERAFORT_CONTAINMENT_MAX_RATE_LIMITS,
  SERAFORT_CONTAINMENT_WINDOW_MS,
  SerafortConnectorConfigSchema,
  SerafortDetailedHealthSchema,
  type ApprovalDecisionEvent,
  type BlastRadiusRef,
  type ChangesetEnvelope,
  type ContainmentEvent,
  type PolicyApplyProdInput,
  type SerafortConnectorConfig,
  type SerafortDetailedHealth,
} from './schemas.js';
import {
  buildSignedHeaders,
  computeCallFingerprint,
  computeProposalDigest,
  sha256Hex,
} from './signing.js';
import {
  InMemorySerafortStateStore,
  JsonSerafortStateStore,
  type ApprovalTombstone,
  type ApprovalTombstoneStatus,
  type PersistedApprovalRecord,
  type SerafortDurableState,
  type SerafortStateStore,
} from './state_store.js';

export interface ISerafortConnector {
  /** Tier 0/1: Fetches detailed health and translates RLS/Redis drift into deduplicated triage items. */
  probeHealthAndDrift(): Promise<{
    health: ConnectorHealth;
    raw?: SerafortDetailedHealth;
    triageItems: ConnectorTriageItem[];
    emittedTriageItems: ConnectorTriageItem[];
    resolvedDedupeKeys: string[];
  }>;

  /** Tier 0/1: Invokes a read-only / simulation tool using the Observer credential. */
  invokeObserverTool<T = unknown>(
    toolName: string,
    args?: Record<string, unknown>
  ): Promise<ConnectorActionResult<T>>;

  /** Tier 1: Runs blast-radius simulation and validates the resulting `BlastRadiusRef`. */
  simulateBlastRadius(proposal: Record<string, unknown>, windowDays?: number): Promise<ConnectorActionResult<BlastRadiusRef>>;

  /** Tier 2: Opens a deterministic RLS-backed changeset before any mutation. */
  createChangeset(params: {
    sentinelRunId: string;
    sentinelTaskId: string;
    delegatorSub: string;
    tier: 'tier-2' | 'tier-3';
    parentChangesetId?: string | null;
    blastRadiusRef?: BlastRadiusRef;
  }): Promise<ConnectorActionResult<ChangesetEnvelope>>;

  /** Tier 2: Replays pre-mutation JSONB snapshots in LIFO order. */
  rollbackChangeset(changesetId: string): Promise<ConnectorActionResult<{ rolledBack: boolean; changesetId: string }>>;

  /** Tier 2/3: Invokes a gated mutation tool using the Gated Operator credential (never auto-retried). */
  invokeGatedTool<T = unknown>(
    toolName: string,
    args: Record<string, unknown>,
    options: { tier: 'tier-2' | 'tier-3'; reversible: boolean; blastRadiusRef?: BlastRadiusRef }
  ): Promise<ConnectorActionResult<T>>;

  /** Tier 3: Applies a production policy change, enforcing fresh `blastRadiusRef` digest binding (`422` otherwise). */
  applyProductionPolicy(input: PolicyApplyProdInput): Promise<ConnectorActionResult<unknown>>;

  /** Polls an in-flight `202` approval record and tombstones terminal states (`DENIED | EXPIRED | CONTAINED`). */
  pollApproval(approvalId: string): Promise<ApprovalDecisionEvent>;

  /** Replays an identical Tier 3 call after human approval, rejecting tombstones or mutated arguments. */
  replayApprovedCall<T = unknown>(
    approvalId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<ConnectorActionResult<T>>;

  /** Returns the terminal tombstone for an approval ID, if any. */
  getApprovalTombstone(approvalId: string): ApprovalTombstone | undefined;

  /** Whether this connector's gated token is currently poisoned/contained. */
  isContained(): boolean;

  /** Operator-only explicit unlock after rotating or clearing a contained token. */
  clearContainment(): void;
}

export interface SerafortConnectorClientOptions {
  config: SerafortConnectorConfig;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  onEmit?: (topic: string, payload: unknown) => void;
  stateStore?: SerafortStateStore;
}

export class SerafortConnectorClient implements ISerafortConnector {
  private readonly config: SerafortConnectorConfig;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly onEmit?: (topic: string, payload: unknown) => void;
  private readonly stateStore: SerafortStateStore;

  private readonly pendingApprovals = new Map<string, PersistedApprovalRecord>();
  private readonly tombstones = new Map<string, ApprovalTombstone>();
  private readonly activeTriageKeys = new Set<string>();
  private readonly denialTimestamps: number[] = [];
  private readonly rateLimitTimestamps: number[] = [];
  private contained = false;
  private containmentReason: ContainmentEvent['reason'] | 'REMOTE_CONTAINMENT' | undefined;
  private containedAt: string | undefined;

  constructor(options: SerafortConnectorClientOptions) {
    this.config = SerafortConnectorConfigSchema.parse(options.config);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    this.onEmit = options.onEmit;
    this.stateStore =
      options.stateStore ??
      (this.config.statePath
        ? new JsonSerafortStateStore(this.config.statePath)
        : new InMemorySerafortStateStore());

    this.rehydrateState();
  }

  isContained(): boolean {
    return this.contained;
  }

  clearContainment(): void {
    this.contained = false;
    this.containmentReason = undefined;
    this.containedAt = undefined;
    this.denialTimestamps.length = 0;
    this.rateLimitTimestamps.length = 0;
    this.persistState();
  }

  getApprovalTombstone(approvalId: string): ApprovalTombstone | undefined {
    this.sweepExpiredApprovals();
    return this.tombstones.get(approvalId);
  }

  async probeHealthAndDrift(): Promise<{
    health: ConnectorHealth;
    raw?: SerafortDetailedHealth;
    triageItems: ConnectorTriageItem[];
    emittedTriageItems: ConnectorTriageItem[];
    resolvedDedupeKeys: string[];
  }> {
    const res = await this.signedFetch('observer', 'GET', '/api/health/detailed');
    if (!res.ok) {
      return {
        health: {
          status: 'error',
          detail: `Serafort health endpoint returned HTTP ${res.status}`,
          checkedAt: new Date(this.now()).toISOString(),
        },
        triageItems: [],
        emittedTriageItems: [],
        resolvedDedupeKeys: [],
      };
    }

    const parsed = SerafortDetailedHealthSchema.safeParse(await res.json());
    if (!parsed.success) {
      return {
        health: {
          status: 'degraded',
          detail: 'Health payload did not match SerafortDetailedHealthSchema',
          checkedAt: new Date(this.now()).toISOString(),
        },
        triageItems: [],
        emittedTriageItems: [],
        resolvedDedupeKeys: [],
      };
    }

    const raw = parsed.data;
    const triageItems: ConnectorTriageItem[] = [];

    if (raw.security?.rlsRoles && !raw.security.rlsRoles.ok) {
      const severity = 'critical' as const;
      triageItems.push({
        sourceConnectorId: 'serafort',
        dedupeKey: `serafort:${this.config.tenantId}:security.rlsRoles:${severity}`,
        severity,
        title: 'Database RLS role drift detected',
        summary:
          raw.security.rlsRoles.driftDetail ??
          `Runtime role "${raw.security.rlsRoles.runtimeRole ?? 'unknown'}" violated non-superuser / non-BYPASSRLS policy.`,
        envelope: {
          tier: 'tier-0',
          reversible: true,
          approvalState: 'not_required',
        },
        metadata: {
          tenantId: this.config.tenantId,
          checkKey: 'security.rlsRoles',
          rlsRoles: raw.security.rlsRoles,
        },
      });
    }

    if (raw.security?.redisEviction && raw.security.redisEviction !== 'noeviction') {
      const severity = 'critical' as const;
      triageItems.push({
        sourceConnectorId: 'serafort',
        dedupeKey: `serafort:${this.config.tenantId}:security.redisEviction:${severity}`,
        severity,
        title: 'Redis eviction policy drift detected',
        summary: `Redis maxmemory-policy is "${raw.security.redisEviction}" (expected "noeviction" to protect nonce replay cache).`,
        envelope: {
          tier: 'tier-0',
          reversible: true,
          approvalState: 'not_required',
        },
        metadata: {
          tenantId: this.config.tenantId,
          checkKey: 'security.redisEviction',
          redisEviction: raw.security.redisEviction,
        },
      });
    }

    // Deduplicate active triage signals by (tenantId, checkKey, severity)
    const currentKeys = new Set<string>();
    const emittedTriageItems: ConnectorTriageItem[] = [];
    for (const item of triageItems) {
      const key = item.dedupeKey ?? `serafort:${this.config.tenantId}:${item.title}:${item.severity}`;
      currentKeys.add(key);
      if (!this.activeTriageKeys.has(key)) {
        this.activeTriageKeys.add(key);
        emittedTriageItems.push(item);
        this.onEmit?.('connector.triage', item);
      }
    }

    const resolvedDedupeKeys: string[] = [];
    for (const prevKey of Array.from(this.activeTriageKeys)) {
      if (!currentKeys.has(prevKey)) {
        this.activeTriageKeys.delete(prevKey);
        resolvedDedupeKeys.push(prevKey);
        this.onEmit?.('connector.triage_resolved', {
          sourceConnectorId: 'serafort',
          tenantId: this.config.tenantId,
          dedupeKey: prevKey,
          resolvedAt: new Date(this.now()).toISOString(),
        });
      }
    }

    const overallStatus =
      triageItems.some((t) => t.severity === 'critical')
        ? 'degraded'
        : raw.status;

    return {
      health: {
        status: overallStatus,
        detail: triageItems.length > 0 ? `${triageItems.length} security drift signal(s) detected` : 'Healthy',
        checkedAt: new Date(this.now()).toISOString(),
      },
      raw,
      triageItems,
      emittedTriageItems,
      resolvedDedupeKeys,
    };
  }

  async invokeObserverTool<T = unknown>(
    toolName: string,
    args: Record<string, unknown> = {}
  ): Promise<ConnectorActionResult<T>> {
    const body = JSON.stringify({ tool: toolName, intent: toolName, params: args });
    const res = await this.signedFetch('observer', 'POST', '/api/v1/mcp/execute', body);
    const tier: CapabilityTier = toolName.includes('simulate') ? 'tier-1' : 'tier-0';

    if (!res.ok) {
      return {
        status: 'error',
        httpStatus: res.status,
        error: await safeReadText(res),
        envelope: { tier, reversible: true, approvalState: 'not_required' },
      };
    }

    const data = (await res.json()) as T;
    return {
      status: 'ok',
      httpStatus: res.status,
      data,
      envelope: { tier, reversible: true, approvalState: 'not_required' },
    };
  }

  async simulateBlastRadius(
    proposal: Record<string, unknown>,
    windowDays = 14
  ): Promise<ConnectorActionResult<BlastRadiusRef>> {
    const proposalDigest = computeProposalDigest(proposal);
    const result = await this.invokeObserverTool<unknown>('policy.simulate_blast_radius', {
      proposal,
      proposalDigest,
      windowDays,
    });
    if (result.status !== 'ok') {
      return result as ConnectorActionResult<BlastRadiusRef>;
    }
    const parsed = BlastRadiusRefSchema.safeParse(result.data);
    if (!parsed.success) {
      return {
        status: 'error',
        httpStatus: 502,
        error: `Invalid BlastRadiusRef response: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        envelope: { tier: 'tier-1', reversible: true, approvalState: 'not_required' },
      };
    }
    return {
      status: 'ok',
      httpStatus: result.httpStatus,
      data: parsed.data,
      envelope: {
        tier: 'tier-1',
        reversible: true,
        blastRadiusRef: parsed.data,
        approvalState: 'not_required',
      },
    };
  }

  async createChangeset(params: {
    sentinelRunId: string;
    sentinelTaskId: string;
    delegatorSub: string;
    tier: 'tier-2' | 'tier-3';
    parentChangesetId?: string | null;
    blastRadiusRef?: BlastRadiusRef;
  }): Promise<ConnectorActionResult<ChangesetEnvelope>> {
    const res = await this.invokeGatedTool<unknown>(
      'changeset.create',
      {
        tenantId: this.config.tenantId,
        sentinelRunId: params.sentinelRunId,
        sentinelTaskId: params.sentinelTaskId,
        parentChangesetId: params.parentChangesetId ?? null,
        delegatorSub: params.delegatorSub,
        tier: params.tier,
        blastRadiusRef: params.blastRadiusRef,
      },
      { tier: 'tier-2', reversible: true, blastRadiusRef: params.blastRadiusRef }
    );
    if (res.status !== 'ok') return res as ConnectorActionResult<ChangesetEnvelope>;

    const parsed = ChangesetEnvelopeSchema.safeParse(res.data);
    if (!parsed.success) {
      return {
        status: 'error',
        httpStatus: 502,
        error: `Invalid ChangesetEnvelope response: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        envelope: { tier: 'tier-2', reversible: true, approvalState: 'not_required' },
      };
    }
    return { ...res, data: parsed.data };
  }

  async rollbackChangeset(
    changesetId: string
  ): Promise<ConnectorActionResult<{ rolledBack: boolean; changesetId: string }>> {
    return this.invokeGatedTool('changeset.rollback', { changesetId }, {
      tier: 'tier-2',
      reversible: true,
    });
  }

  async invokeGatedTool<T = unknown>(
    toolName: string,
    args: Record<string, unknown>,
    options: { tier: 'tier-2' | 'tier-3'; reversible: boolean; blastRadiusRef?: BlastRadiusRef }
  ): Promise<ConnectorActionResult<T>> {
    if (this.contained) {
      return {
        status: 'error',
        httpStatus: 403,
        error: 'AGENT_TOKEN_CONTAINED: Gated operator token is poisoned/contained; rotate token or clear containment.',
        envelope: {
          tier: options.tier,
          reversible: options.reversible,
          blastRadiusRef: options.blastRadiusRef,
          approvalState: 'contained',
        },
      };
    }

    if (!this.config.gated) {
      return {
        status: 'error',
        httpStatus: 403,
        error: 'Fail-closed: Observer-only connector cannot invoke Tier 2/3 gated tools without a gated credential.',
        envelope: {
          tier: options.tier,
          reversible: options.reversible,
          blastRadiusRef: options.blastRadiusRef,
          approvalState: 'denied',
        },
      };
    }

    const { _approvalId, _reason, ...restParams } = args;
    const payload: Record<string, unknown> = {
      tool: toolName,
      intent: toolName,
      params: restParams,
      ...(typeof _approvalId === 'string' && _approvalId ? { approvalId: _approvalId } : {}),
      ...(typeof _reason === 'string' && _reason ? { reason: _reason } : {}),
    };
    const body = JSON.stringify(payload);
    const res = await this.signedFetch('gated', 'POST', '/api/v1/mcp/execute', body);

    if (res.status === 429) {
      this.recordRateLimit();
      return {
        status: 'error',
        httpStatus: 429,
        error: await safeReadText(res),
        envelope: {
          tier: options.tier,
          reversible: options.reversible,
          blastRadiusRef: options.blastRadiusRef,
          approvalState: this.contained ? 'contained' : 'denied',
        },
      };
    }

    if (res.status === 401 || res.status === 403) {
      const errorText = await safeReadText(res);
      if (errorText.includes('AGENT_TOKEN_CONTAINED')) {
        this.triggerContainment('REMOTE_CONTAINMENT');
      } else {
        this.recordDenial();
      }
      return {
        status: 'error',
        httpStatus: res.status,
        error: errorText,
        envelope: {
          tier: options.tier,
          reversible: options.reversible,
          blastRadiusRef: options.blastRadiusRef,
          approvalState: this.contained ? 'contained' : 'denied',
        },
      };
    }

    if (res.status === 202) {
      const raw202 = await res.json();
      const parsed202 = ApprovalAccepted202Schema.parse(raw202);
      const localFingerprint = computeCallFingerprint(toolName, args);
      const record: PersistedApprovalRecord = {
        approval: {
          ...parsed202,
          callFingerprint: parsed202.callFingerprint || localFingerprint,
        },
        toolName,
        args: structuredClone(args),
        tier: options.tier,
        reversible: options.reversible,
        blastRadiusRef: options.blastRadiusRef,
      };
      this.pendingApprovals.set(parsed202.approvalId, record);
      this.persistState();
      this.onEmit?.('connector.approval_pending', record.approval);

      return {
        status: 'suspended',
        httpStatus: 202,
        envelope: {
          tier: options.tier,
          reversible: options.reversible,
          blastRadiusRef: options.blastRadiusRef,
          approvalState: 'pending',
        },
        suspension: {
          approvalId: parsed202.approvalId,
          changesetId: parsed202.changesetId,
          callFingerprint: parsed202.callFingerprint,
          expiresAt: parsed202.expiresAt,
          streamUrl: parsed202.streamUrl,
          pollUrl: `/api/v1/mcp/approvals/${parsed202.approvalId}`,
        },
      };
    }

    if (!res.ok) {
      return {
        status: 'error',
        httpStatus: res.status,
        error: await safeReadText(res),
        envelope: {
          tier: options.tier,
          reversible: options.reversible,
          blastRadiusRef: options.blastRadiusRef,
          approvalState: 'not_required',
        },
      };
    }

    const data = (await res.json()) as T;
    return {
      status: 'ok',
      httpStatus: res.status,
      data,
      envelope: {
        tier: options.tier,
        reversible: options.reversible,
        blastRadiusRef: options.blastRadiusRef,
        approvalState: args._approvalId ? 'approved' : 'not_required',
      },
    };
  }

  async applyProductionPolicy(input: PolicyApplyProdInput): Promise<ConnectorActionResult<unknown>> {
    const parsed = PolicyApplyProdInputSchema.safeParse(input);
    if (!parsed.success) {
      return {
        status: 'error',
        httpStatus: 422,
        error: `422 Blast-radius gate rejected policy.apply_prod: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
        envelope: { tier: 'tier-3', reversible: true, approvalState: 'denied' },
      };
    }

    const { blastRadiusRef, proposal } = parsed.data;
    const expectedDigest = computeProposalDigest(proposal);
    if (blastRadiusRef.proposalDigest !== expectedDigest) {
      return {
        status: 'error',
        httpStatus: 422,
        error: `422 Blast-radius digest mismatch (expected ${expectedDigest}, got ${blastRadiusRef.proposalDigest})`,
        envelope: { tier: 'tier-3', reversible: true, blastRadiusRef, approvalState: 'denied' },
      };
    }

    if (Date.parse(blastRadiusRef.expiresAt) <= this.now()) {
      return {
        status: 'error',
        httpStatus: 422,
        error: `422 Blast-radius simulation "${blastRadiusRef.simulationId}" has expired (${blastRadiusRef.expiresAt})`,
        envelope: { tier: 'tier-3', reversible: true, blastRadiusRef, approvalState: 'denied' },
      };
    }

    return this.invokeGatedTool('policy.apply_prod', parsed.data as unknown as Record<string, unknown>, {
      tier: 'tier-3',
      reversible: true,
      blastRadiusRef,
    });
  }

  async pollApproval(approvalId: string): Promise<ApprovalDecisionEvent> {
    const res = await this.signedFetch('gated', 'GET', `/api/v1/mcp/approvals/${encodeURIComponent(approvalId)}`);
    if (!res.ok) {
      throw new Error(`Failed to poll approval "${approvalId}": HTTP ${res.status}`);
    }
    const event = ApprovalDecisionEventSchema.parse(await res.json());
    if (event.status === 'DENIED' || event.status === 'EXPIRED' || event.status === 'CONTAINED') {
      const staged = this.pendingApprovals.get(approvalId);
      this.tombstoneApproval(
        approvalId,
        event.status,
        staged?.approval.callFingerprint ?? '0'.repeat(64),
        event.reason
      );
      if (event.status === 'DENIED') this.recordDenial();
      if (event.status === 'CONTAINED') this.triggerContainment('REMOTE_CONTAINMENT');
    }
    return event;
  }

  async replayApprovedCall<T = unknown>(
    approvalId: string,
    toolName: string,
    args: Record<string, unknown>
  ): Promise<ConnectorActionResult<T>> {
    this.sweepExpiredApprovals();

    // Terminal tombstone check: never allow re-submission or mutation after DENIED/EXPIRED/CONTAINED/CONSUMED
    const tombstone = this.tombstones.get(approvalId);
    if (tombstone) {
      const approvalState =
        tombstone.status === 'CONTAINED'
          ? 'contained'
          : tombstone.status === 'EXPIRED'
          ? 'expired'
          : 'denied';
      return {
        status: 'error',
        httpStatus: 409,
        error: `Approval "${approvalId}" is tombstoned with terminal state ${tombstone.status}; replay refused.`,
        envelope: { tier: 'tier-3', reversible: true, approvalState },
      };
    }

    const staged = this.pendingApprovals.get(approvalId);
    if (!staged) {
      return {
        status: 'error',
        httpStatus: 409,
        error: `Approval "${approvalId}" is not staged.`,
        envelope: { tier: 'tier-3', reversible: true, approvalState: 'denied' },
      };
    }

    const replayFingerprint = computeCallFingerprint(toolName, args);
    const stagedFingerprint = computeCallFingerprint(staged.toolName, staged.args);
    if (toolName !== staged.toolName || replayFingerprint !== stagedFingerprint) {
      this.recordDenial();
      return {
        status: 'error',
        httpStatus: 422,
        error: `Approval replay rejected: tool or arguments mutated after 202 staging (expected ${stagedFingerprint}, got ${replayFingerprint}).`,
        envelope: {
          tier: staged.tier,
          reversible: staged.reversible,
          blastRadiusRef: staged.blastRadiusRef,
          approvalState: 'denied',
        },
      };
    }

    const result = await this.invokeGatedTool<T>(
      toolName,
      { ...args, _approvalId: approvalId },
      {
        tier: staged.tier,
        reversible: staged.reversible,
        blastRadiusRef: staged.blastRadiusRef,
      }
    );

    if (result.status === 'ok') {
      this.tombstoneApproval(approvalId, 'CONSUMED', stagedFingerprint, 'Executed once via approved replay');
    }
    return result;
  }

  // ==========================================================================
  // Internal Signing, State Durability & Containment Cascade
  // ==========================================================================

  private rehydrateState(): void {
    const state = this.stateStore.load();
    for (const [id, rec] of Object.entries(state.pendingApprovals)) {
      this.pendingApprovals.set(id, rec);
    }
    for (const [id, tomb] of Object.entries(state.tombstones)) {
      this.tombstones.set(id, tomb);
    }

    // Rehydrate containment only if bound to the SAME gated token (rotating token unlocks cleanly)
    if (state.containment?.contained && this.config.gated) {
      const currentFp = sha256Hex(this.config.gated.token);
      if (state.containment.tokenFingerprint === currentFp) {
        this.contained = true;
        this.containmentReason = state.containment.reason;
        this.containedAt = state.containment.containedAt;
      }
    }

    this.sweepExpiredApprovals();
  }

  private sweepExpiredApprovals(): void {
    let changed = false;
    const nowMs = this.now();
    for (const [id, rec] of Array.from(this.pendingApprovals.entries())) {
      if (Date.parse(rec.approval.expiresAt) <= nowMs) {
        this.pendingApprovals.delete(id);
        this.tombstones.set(id, {
          approvalId: id,
          status: 'EXPIRED',
          callFingerprint: rec.approval.callFingerprint,
          recordedAt: new Date(nowMs).toISOString(),
          reason: `Approval expired at ${rec.approval.expiresAt}`,
        });
        changed = true;
      }
    }
    if (changed) this.persistState();
  }

  private tombstoneApproval(
    approvalId: string,
    status: ApprovalTombstoneStatus,
    callFingerprint: string,
    reason?: string
  ): void {
    this.pendingApprovals.delete(approvalId);
    this.tombstones.set(approvalId, {
      approvalId,
      status,
      callFingerprint,
      recordedAt: new Date(this.now()).toISOString(),
      reason,
    });
    this.persistState();
  }

  private persistState(): void {
    const state: SerafortDurableState = {
      version: 1,
      pendingApprovals: Object.fromEntries(this.pendingApprovals.entries()),
      tombstones: Object.fromEntries(this.tombstones.entries()),
      containment:
        this.contained && this.config.gated
          ? {
              contained: true,
              tokenFingerprint: sha256Hex(this.config.gated.token),
              reason: this.containmentReason ?? 'MANUAL_CONTAINMENT',
              containedAt: this.containedAt ?? new Date(this.now()).toISOString(),
            }
          : null,
    };
    this.stateStore.save(state);
  }

  private async signedFetch(
    identity: 'observer' | 'gated',
    method: string,
    pathAndQuery: string,
    body?: string
  ): Promise<Response> {
    const cred = identity === 'gated' ? this.config.gated : this.config.observer;
    if (!cred) {
      throw new Error(`Serafort "${identity}" credential is not configured.`);
    }

    const base = this.config.baseUrl.replace(/\/+$/, '');
    const normalizedPath = pathAndQuery.startsWith('/') ? pathAndQuery : `/${pathAndQuery}`;
    const parsedBody = body !== undefined ? JSON.parse(body) : {};
    const headers = buildSignedHeaders({
      token: cred.token,
      agentDid: cred.agentDid,
      privateJwk: cred.privateJwk,
      tenantId: this.config.tenantId,
      method,
      pathAndQuery: normalizedPath,
      body: parsedBody,
      timestampMs: this.now(),
      pipelineClientTag: this.config.pipelineClientTag,
    });

    const reqHeaders: Record<string, string> = {
      ...headers,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    };

    return this.fetchImpl(`${base}${normalizedPath}`, {
      method,
      headers: reqHeaders,
      body,
    });
  }

  private recordDenial(): void {
    const now = this.now();
    this.denialTimestamps.push(now);
    this.pruneWindow(this.denialTimestamps, now);
    if (this.denialTimestamps.length >= SERAFORT_CONTAINMENT_MAX_DENIALS) {
      this.triggerContainment('DENIAL_THRESHOLD_EXCEEDED');
    }
  }

  private recordRateLimit(): void {
    const now = this.now();
    this.rateLimitTimestamps.push(now);
    this.pruneWindow(this.rateLimitTimestamps, now);
    if (this.rateLimitTimestamps.length >= SERAFORT_CONTAINMENT_MAX_RATE_LIMITS) {
      this.triggerContainment('RATE_LIMIT_THRESHOLD_EXCEEDED');
    }
  }

  private pruneWindow(timestamps: number[], now: number): void {
    const cutoff = now - SERAFORT_CONTAINMENT_WINDOW_MS;
    while (timestamps.length > 0 && timestamps[0] < cutoff) {
      timestamps.shift();
    }
  }

  private triggerContainment(reason: ContainmentEvent['reason'] | 'REMOTE_CONTAINMENT'): void {
    if (this.contained) return;
    this.contained = true;
    this.containmentReason = reason;
    this.containedAt = new Date(this.now()).toISOString();

    const cancelledApprovalIds = Array.from(this.pendingApprovals.keys());
    for (const [id, rec] of Array.from(this.pendingApprovals.entries())) {
      this.pendingApprovals.delete(id);
      this.tombstones.set(id, {
        approvalId: id,
        status: 'CONTAINED',
        callFingerprint: rec.approval.callFingerprint,
        recordedAt: this.containedAt,
        reason: `Cancelled by containment (${reason})`,
      });
    }
    this.persistState();

    const event: ContainmentEvent = {
      event: 'AGENT_TOKEN_CONTAINED',
      tenantId: this.config.tenantId,
      agentDid: (this.config.gated ?? this.config.observer).agentDid,
      reason: reason === 'REMOTE_CONTAINMENT' ? 'MANUAL_CONTAINMENT' : reason,
      denialsInWindow: this.denialTimestamps.length,
      rateLimitsInWindow: this.rateLimitTimestamps.length,
      cancelledApprovalIds,
      occurredAt: this.containedAt,
    };
    this.onEmit?.('connector.containment', event);
  }
}

async function safeReadText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return `HTTP ${res.status}`;
  }
}
