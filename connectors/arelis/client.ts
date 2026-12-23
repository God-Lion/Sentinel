import { createHash, randomUUID } from 'node:crypto';
import type {
  CapabilityTier,
  ConnectorActionResult,
  ConnectorHealth,
  ConnectorTriageItem,
} from '../sdk/index.js';
import {
  ArelisApprovalAccepted202Schema,
  ArelisApprovalDecisionSchema,
  ArelisConnectorConfigSchema,
  ArelisHealthSchema,
  ArelisSubmitLiveInputSchema,
  type ArelisApprovalDecision,
  type ArelisConnectorConfig,
  type ArelisHealth,
  type ArelisSubmitLiveInput,
} from './schemas.js';
import {
  InMemoryArelisStateStore,
  JsonArelisStateStore,
  sha256Hex,
  type ArelisStateStore,
  type ApprovalTombstone,
  type PersistedApprovalRecord,
} from './state_store.js';

export interface IArelisConnector {
  probeHealthAndDrift(): Promise<{
    health: ConnectorHealth;
    raw?: ArelisHealth;
    triageItems: ConnectorTriageItem[];
    emittedTriageItems: ConnectorTriageItem[];
    resolvedDedupeKeys: string[];
  }>;
  invokeObserverRead<T = unknown>(path: string): Promise<ConnectorActionResult<T>>;
  submitLiveApplication(input: ArelisSubmitLiveInput): Promise<ConnectorActionResult<unknown>>;
  pollApproval(approvalId: string): Promise<ArelisApprovalDecision>;
  replayApprovedCall<T = unknown>(approvalId: string): Promise<ConnectorActionResult<T>>;
  getApprovalTombstone(approvalId: string): ApprovalTombstone | undefined;
  isContained(): boolean;
  clearContainment(): void;
}

export interface ArelisConnectorClientOptions {
  config: ArelisConnectorConfig;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  onEmit?: (topic: string, payload: unknown) => void;
  stateStore?: ArelisStateStore;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) out[k] = canonicalize((value as Record<string, unknown>)[k]);
    return out;
  }
  return value;
}

// Arelis-submission-scoped fingerprint (not serafort-mcp-sig-v1 request signature).
export function computeArelisCallFingerprint(toolName: string, args: Record<string, unknown>): string {
  const normalized = JSON.stringify(canonicalize(args));
  return createHash('sha256').update(`${toolName}\n${normalized}`).digest('hex');
}

export class ArelisConnectorClient implements IArelisConnector {
  private readonly config: ArelisConnectorConfig;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly now: () => number;
  private readonly onEmit?: (topic: string, payload: unknown) => void;
  private readonly stateStore: ArelisStateStore;
  private readonly pending = new Map<string, PersistedApprovalRecord>();
  private readonly tombstones = new Map<string, ApprovalTombstone>();
  private readonly activeTriageKeys = new Set<string>();
  private contained = false;

  constructor(options: ArelisConnectorClientOptions) {
    this.config = ArelisConnectorConfigSchema.parse(options.config);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? (() => Date.now());
    this.onEmit = options.onEmit;
    this.stateStore = options.stateStore ?? (this.config.statePath ? new JsonArelisStateStore(this.config.statePath) : new InMemoryArelisStateStore());
    this.rehydrate();
  }

  isContained(): boolean { return this.contained; }
  clearContainment(): void { this.contained = false; this.persist(); }
  getApprovalTombstone(approvalId: string): ApprovalTombstone | undefined { this.sweepExpired(); return this.tombstones.get(approvalId); }

  async probeHealthAndDrift() {
    const res = await this.signedFetch('observer', 'GET', '/api/health/detailed');
    if (!res.ok) {
      return { health: { status: 'error' as const, detail: `Arelis health HTTP ${res.status}`, checkedAt: new Date(this.now()).toISOString() }, triageItems: [], emittedTriageItems: [], resolvedDedupeKeys: [] };
    }
    const parsed = ArelisHealthSchema.safeParse(await res.json().catch(() => ({})));
    const raw = parsed.success ? parsed.data : undefined;
    const triageItems: ConnectorTriageItem[] = [];
    const dbStatus = (raw as any)?.database?.status;
    if (dbStatus && !['healthy', 'ok'].includes(String(dbStatus).toLowerCase())) {
      triageItems.push(this.triage('critical', 'arelis.database', 'Arelis database unhealthy', `Database status is "${dbStatus}"`, { dbStatus }));
    }
    if (raw?.status && ['degraded', 'unhealthy', 'error'].includes(String(raw.status).toLowerCase())) {
      triageItems.push(this.triage('warning', 'arelis.health', 'Arelis service degraded', `Health status is "${raw.status}"`, { status: raw.status }));
    }
    const deduped = this.dedupe(triageItems);
    const health: ConnectorHealth = {
      status: triageItems.some((t) => t.severity === 'critical') ? 'error' : triageItems.length ? 'degraded' : 'ok',
      detail: triageItems.length ? triageItems.map((t) => t.title).join('; ') : 'Arelis healthy',
      checkedAt: new Date(this.now()).toISOString(),
      metadata: raw ? { environment: raw.service?.environment, version: raw.service?.version } : undefined,
    };
    return { health, raw, triageItems, ...deduped };
  }

  async invokeObserverRead<T = unknown>(path: string): Promise<ConnectorActionResult<T>> {
    const res = await this.signedFetch('observer', 'GET', path);
    return this.wrapResult<T>('tier-0', true, res);
  }

  async submitLiveApplication(input: ArelisSubmitLiveInput): Promise<ConnectorActionResult<unknown>> {
    const parsed = ArelisSubmitLiveInputSchema.parse(input);
    if (!this.config.gated) return this.errorResult('tier-3', false, 'Arelis gated credential is not configured (Tier 2/3 disabled).');
    if (this.contained) return this.errorResult('tier-3', false, `Arelis gated token is contained (tokenFingerprint=${this.gatedFingerprint()}). Rotate token or clear containment.`);

    const attestations = parsed.attestations ?? this.config.stagingAttestations;
    if (!attestations?.c1 || !attestations?.c2) {
      return this.errorResult('tier-3', false, 'Staging attestations C1 and C2 are required for application.submit_live (fail-closed).', 422);
    }

    const args = { jobId: parsed.jobId, profileId: parsed.profileId, coverLetter: parsed.coverLetter ?? null, attestations: { c1: attestations.c1, c2: attestations.c2 } };
    const callFingerprint = computeArelisCallFingerprint('application.submit_live', args);

    // Replay path: approval already granted
    if (parsed._approvalId) {
      const rec = this.pending.get(parsed._approvalId);
      const tomb = this.tombstones.get(parsed._approvalId);
      if (tomb) return this.errorResult('tier-3', false, `Approval ${parsed._approvalId} is terminal (${tomb.status}).`, 409);
      if (!rec) return this.errorResult('tier-3', false, `Approval ${parsed._approvalId} not found.`, 404);
      if (rec.approval.callFingerprint !== callFingerprint || parsed.callFingerprint !== callFingerprint) {
        return this.errorResult('tier-3', false, 'callFingerprint mismatch on approval replay (fail-closed).', 409);
      }
      // Approved -> execute live submit via worker-facing route (separate from interactive apply route)
      const res = await this.signedFetch('gated', 'POST', `/api/worker/applications/submit`, {
        job_id: parsed.jobId,
        profile_id: parsed.profileId,
        cover_letter: parsed.coverLetter,
        _approvalId: parsed._approvalId,
        callFingerprint,
        attestations,
      });
      if (res.ok) {
        this.tombstones.set(parsed._approvalId, { approvalId: parsed._approvalId, status: 'CONSUMED', callFingerprint, recordedAt: new Date(this.now()).toISOString() });
        this.pending.delete(parsed._approvalId);
        this.persist();
      }
      return this.wrapResult('tier-3', false, res, { callFingerprint, approvalId: parsed._approvalId });
    }

    // First call: stage approval (202) via worker-facing route; server also records pending state.
    const approvalId = `apr_${randomUUID()}`;
    const stageRes = await this.signedFetch('gated', 'POST', `/api/worker/applications/submit`, {
      job_id: parsed.jobId,
      profile_id: parsed.profileId,
      cover_letter: parsed.coverLetter,
      attestations,
      // keep local id/fingerprint authoritative for Sentinel replay gate
      _approvalId: approvalId,
      callFingerprint,
    });
    if (!stageRes.ok) {
      return this.wrapResult('tier-3', false, stageRes, { callFingerprint, approvalId });
    }
    const approval = ArelisApprovalAccepted202Schema.parse({
      approvalId,
      callFingerprint,
      expiresAt: new Date(this.now() + 15 * 60 * 1000).toISOString(),
      status: 'PENDING',
      pollUrl: `/api/worker/applications/${approvalId}`,
    });
    this.pending.set(approvalId, { approval, toolName: 'application.submit_live', args, tier: 'tier-3', reversible: false, attestations });
    this.persist();
    return {
      status: 'suspended',
      httpStatus: 202,
      data: { approvalId, callFingerprint, expiresAt: approval.expiresAt, message: 'application.submit_live staged for HITL approval (C1/C2 attestations recorded).' },
      envelope: { tier: 'tier-3', reversible: false, blastRadiusRef: { c1: attestations.c1, c2: attestations.c2 }, approvalState: 'pending' },
      suspension: { approvalId, callFingerprint, expiresAt: approval.expiresAt, pollUrl: approval.pollUrl },
    };
  }

  async pollApproval(approvalId: string): Promise<ArelisApprovalDecision> {
    this.sweepExpired();
    const tomb = this.tombstones.get(approvalId);
    if (tomb) return { approvalId, status: tomb.status, decidedAt: tomb.recordedAt, reason: tomb.reason };
    const rec = this.pending.get(approvalId);
    if (!rec) return { approvalId, status: 'EXPIRED', reason: 'Unknown approvalId' };
    // Try remote status if Arelis exposes it; fail safe to pending.
    try {
      const res = await this.signedFetch('observer', 'GET', `/api/worker/applications/${encodeURIComponent(approvalId)}`);
      if (res.ok) {
        const parsed = ArelisApprovalDecisionSchema.safeParse(await res.json());
        if (parsed.success) {
          if (parsed.data.status !== 'PENDING') {
            this.tombstones.set(approvalId, { approvalId, status: parsed.data.status as any, callFingerprint: rec.approval.callFingerprint, recordedAt: parsed.data.decidedAt ?? new Date(this.now()).toISOString(), reason: parsed.data.reason });
            this.pending.delete(approvalId);
            this.persist();
          }
          return parsed.data;
        }
      }
    } catch { /* pending */ }
    return { approvalId, status: 'PENDING' };
  }

  async replayApprovedCall<T = unknown>(approvalId: string): Promise<ConnectorActionResult<T>> {
    const rec = this.pending.get(approvalId);
    if (!rec) return this.errorResult('tier-3', false, `Approval ${approvalId} not found for replay.`, 404);
    return this.submitLiveApplication({
      jobId: rec.args.jobId as any,
      profileId: rec.args.profileId as any,
      coverLetter: (rec.args.coverLetter as string | undefined) ?? undefined,
      attestations: rec.attestations,
      _approvalId: approvalId,
      callFingerprint: rec.approval.callFingerprint,
    }) as Promise<ConnectorActionResult<T>>;
  }

  // ---- helpers ----
  private triage(severity: 'info' | 'warning' | 'critical', checkKey: string, title: string, summary: string, metadata?: Record<string, unknown>): ConnectorTriageItem {
    return {
      sourceConnectorId: 'arelis',
      dedupeKey: `arelis:${this.config.tenantId}:${checkKey}:${severity}`,
      severity,
      title,
      summary,
      envelope: { tier: 'tier-0', reversible: true, approvalState: 'not_required' },
      metadata: { tenantId: this.config.tenantId, checkKey, ...metadata },
    };
  }

  private dedupe(items: ConnectorTriageItem[]) {
    const current = new Set<string>();
    const emittedTriageItems: ConnectorTriageItem[] = [];
    for (const item of items) {
      const key = item.dedupeKey!;
      current.add(key);
      if (!this.activeTriageKeys.has(key)) { emittedTriageItems.push(item); this.onEmit?.('connector.triage', item); }
    }
    const resolvedDedupeKeys: string[] = [];
    for (const key of this.activeTriageKeys) {
      if (!current.has(key)) {
        resolvedDedupeKeys.push(key);
        this.onEmit?.('connector.triage_resolved', { sourceConnectorId: 'arelis', dedupeKey: key, resolvedAt: new Date(this.now()).toISOString() });
      }
    }
    this.activeTriageKeys.clear();
    for (const k of current) this.activeTriageKeys.add(k);
    return { emittedTriageItems, resolvedDedupeKeys };
  }

  private async signedFetch(profile: 'observer' | 'gated', method: string, path: string, body?: unknown): Promise<Response> {
    const cred = profile === 'observer' ? this.config.observer : this.config.gated;
    if (!cred) throw new Error(`Arelis ${profile} credential not configured`);
    const url = new URL(path, this.config.baseUrl);
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${cred.token}`,
      'X-Tenant-Id': this.config.tenantId,
      'X-Arelis-Actor': cred.subject,
      'X-Arelis-Connector': 'sentinel-arelis/1.0.0',
    };
    let payload: string | undefined;
    if (body !== undefined) { payload = JSON.stringify(body); headers['Content-Type'] = 'application/json'; }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.config.requestTimeoutMs);
    try {
      return await this.fetchImpl(url, { method, headers, body: payload, signal: ctrl.signal });
    } finally { clearTimeout(t); }
  }

  private async wrapResult<T>(tier: CapabilityTier, reversible: boolean, res: Response, extra?: Record<string, unknown>): Promise<ConnectorActionResult<T>> {
    const text = await res.text();
    let data: any = undefined;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = text; }
    if (!res.ok) return { status: 'error', httpStatus: res.status, error: (data && (data.detail || data.error)) || `HTTP ${res.status}`, data, envelope: { tier, reversible, approvalState: 'not_required' } };
    return { status: 'ok', httpStatus: res.status, data: { ...(typeof data === 'object' && data ? data : { value: data }), ...extra }, envelope: { tier, reversible, approvalState: 'not_required' } };
  }

  private errorResult(tier: CapabilityTier, reversible: boolean, error: string, httpStatus?: number): ConnectorActionResult<never> {
    return { status: 'error', httpStatus, error, envelope: { tier, reversible, approvalState: 'not_required' } };
  }

  private gatedFingerprint(): string | null { return this.config.gated ? sha256Hex(this.config.gated.token) : null; }

  private sweepExpired(): void {
    const now = this.now();
    let changed = false;
    for (const [id, rec] of this.pending) {
      if (Date.parse(rec.approval.expiresAt) <= now) {
        this.tombstones.set(id, { approvalId: id, status: 'EXPIRED', callFingerprint: rec.approval.callFingerprint, recordedAt: new Date(now).toISOString(), reason: 'Approval expired' });
        this.pending.delete(id); changed = true;
      }
    }
    if (changed) this.persist();
  }

  private rehydrate(): void {
    const s = this.stateStore.load();
    for (const [k, v] of Object.entries(s.pendingApprovals ?? {})) this.pending.set(k, v);
    for (const [k, v] of Object.entries(s.tombstones ?? {})) this.tombstones.set(k, v);
    const fp = this.gatedFingerprint();
    this.contained = Boolean(s.containment?.contained && s.containment.tokenFingerprint && s.containment.tokenFingerprint === fp);
    this.sweepExpired();
  }

  private persist(): void {
    this.stateStore.save({
      version: 1,
      pendingApprovals: Object.fromEntries(this.pending),
      tombstones: Object.fromEntries(this.tombstones),
      containment: this.contained && this.gatedFingerprint() ? { contained: true, tokenFingerprint: this.gatedFingerprint()!, reason: 'MANUAL_CONTAINMENT', containedAt: new Date(this.now()).toISOString() } : null,
    });
  }
}