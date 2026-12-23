import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  CONNECTOR_ABI_VERSION,
  InMemoryConnectorStateStore,
  JsonConnectorStateStore,
  createContainmentState,
  createDurableStateValidator,
  createEmptyDurableState,
  isTierAllowedForIdentity,
  isTokenContained,
  readJsonSafe,
  sha256Hex,
  sweepExpiredApprovals,
  writeJsonAtomic,
  type ApprovalTombstone,
  type ConnectorDurableState,
} from '../connectors/sdk/index.js';
import { ConnectorMarketplace } from '../connectors/marketplace/index.js';

interface TestPending {
  expiresAt: string;
  callFingerprint: string;
  note: string;
}

describe('Connector SDK Durability Primitives', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sentinel-sdk-durability-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('writes JSON atomically across rapid consecutive writes and falls back cleanly on corruption', () => {
    const target = join(tempDir, 'nested', 'state.json');
    for (let i = 0; i < 10; i++) {
      writeJsonAtomic(target, { seq: i });
    }
    expect(existsSync(target)).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ seq: 9 });

    // Corrupt JSON returns fallback
    writeFileSync(target, '{broken json', 'utf8');
    const safe = readJsonSafe(
      target,
      (raw) => (raw && typeof raw === 'object' ? (raw as { seq: number }) : null),
      () => ({ seq: -1 })
    );
    expect(safe).toEqual({ seq: -1 });
  });

  it('supports InMemoryConnectorStateStore with deep isolation via structuredClone', () => {
    const store = new InMemoryConnectorStateStore(() =>
      createEmptyDurableState<TestPending, 'MANUAL'>()
    );
    const s1 = store.load();
    s1.pendingApprovals['apr_1'] = {
      expiresAt: '2026-12-25T00:00:00.000Z',
      callFingerprint: 'a'.repeat(64),
      note: 'first',
    };
    store.save(s1);

    s1.pendingApprovals['apr_1'].note = 'mutated';
    expect(store.load().pendingApprovals['apr_1'].note).toBe('first');
  });

  it('supports JsonConnectorStateStore persistence and version validation', () => {
    const file = join(tempDir, 'durable.json');
    const validate = createDurableStateValidator<TestPending, 'DENIAL_LIMIT'>();
    const store = new JsonConnectorStateStore<ConnectorDurableState<TestPending, 'DENIAL_LIMIT'>>(
      file,
      validate,
      () => createEmptyDurableState()
    );

    const state = store.load();
    state.tombstones['apr_old'] = {
      approvalId: 'apr_old',
      status: 'CONSUMED',
      callFingerprint: 'b'.repeat(64),
      recordedAt: '2026-12-23T00:00:00.000Z',
    };
    state.containment = createContainmentState(
      'tok_poisoned',
      'DENIAL_LIMIT',
      '2026-12-23T00:00:00.000Z'
    );
    store.save(state);

    const reloaded = store.load();
    expect(reloaded.tombstones['apr_old'].status).toBe('CONSUMED');
    expect(reloaded.containment?.tokenFingerprint).toBe(sha256Hex('tok_poisoned'));
    expect(reloaded.containment?.tokenFingerprint).not.toContain('tok_poisoned');

    // Wrong version falls back to empty state
    writeJsonAtomic(file, { version: 99, pendingApprovals: {} });
    expect(store.load()).toEqual(createEmptyDurableState());
  });

  it('binds containment checks to token fingerprint and unlocks on token rotation', () => {
    const containment = createContainmentState('tok_a', 'LIMIT', '2026-12-23T00:00:00.000Z');
    expect(isTokenContained(containment, 'tok_a')).toBe(true);
    expect(isTokenContained(containment, 'tok_b')).toBe(false);
    expect(isTokenContained(containment, undefined)).toBe(false);
    expect(isTokenContained(null, 'tok_a')).toBe(false);
  });

  it('sweeps expired pending approvals into EXPIRED tombstones', () => {
    const now = Date.parse('2026-12-23T12:00:00.000Z');
    const pending = new Map<string, TestPending>([
      ['expired_1', { expiresAt: '2026-12-23T11:59:59.000Z', callFingerprint: 'c'.repeat(64), note: 'old' }],
      ['boundary_1', { expiresAt: '2026-12-23T12:00:00.000Z', callFingerprint: 'd'.repeat(64), note: 'exact' }],
      ['active_1', { expiresAt: '2026-12-23T12:05:00.000Z', callFingerprint: 'e'.repeat(64), note: 'live' }],
    ]);
    const tombstones = new Map<string, ApprovalTombstone>();

    const changed = sweepExpiredApprovals(pending, tombstones, now, (rec) => rec);
    expect(changed).toBe(true);
    expect([...pending.keys()]).toEqual(['active_1']);
    expect(tombstones.get('expired_1')?.status).toBe('EXPIRED');
    expect(tombstones.get('boundary_1')?.status).toBe('EXPIRED');
    expect(sweepExpiredApprovals(pending, tombstones, now, (rec) => rec)).toBe(false);
  });

  it('enforces dual-identity split via isTierAllowedForIdentity', () => {
    expect(isTierAllowedForIdentity('tier-0', 'observer')).toBe(true);
    expect(isTierAllowedForIdentity('tier-1', 'observer')).toBe(true);
    expect(isTierAllowedForIdentity('tier-2', 'observer')).toBe(false);
    expect(isTierAllowedForIdentity('tier-3', 'observer')).toBe(false);

    expect(isTierAllowedForIdentity('tier-0', 'operator')).toBe(true);
    expect(isTierAllowedForIdentity('tier-1', 'operator')).toBe(true);
    expect(isTierAllowedForIdentity('tier-2', 'operator')).toBe(true);
    expect(isTierAllowedForIdentity('tier-3', 'operator')).toBe(true);
  });
});

describe('ConnectorMarketplace Tier & Identity Gate', () => {
  it('blocks Observer on tier-2/3 and blocks undeclared tiers in supportedTiers', async () => {
    const mp = new ConnectorMarketplace({ connectorsDir: resolve(process.cwd(), 'connectors') });
    mp.register({
      manifest: {
        id: 'sample-ro-rw',
        name: 'Sample Connector',
        version: '1.0.0',
        abiVersion: CONNECTOR_ABI_VERSION,
        category: 'test',
        trustTier: 'verified',
        description: 'Sample connector supporting tier-0 through tier-2',
        tags: [],
        entrypoint: './index.ts',
        capabilities: {
          supportedTiers: ['tier-0', 'tier-1', 'tier-2'],
        },
      },
      mount: () => ({
        id: 'sample-ro-rw',
        listTools: () => [],
        health: () => ({ status: 'ok' }),
        unmount: () => {},
      }),
    });
    await mp.install('sample-ro-rw', { autoMount: true });

    // Observer allowed on tier-0/1, blocked on tier-2/3
    expect((await mp.checkTierGate('sample-ro-rw', 'tier-0', { actorIdentity: 'observer' })).allowed).toBe(true);
    expect((await mp.checkTierGate('sample-ro-rw', 'tier-1', { actorIdentity: 'observer' })).allowed).toBe(true);
    const obsT2 = await mp.checkTierGate('sample-ro-rw', 'tier-2', { actorIdentity: 'observer' });
    expect(obsT2.allowed).toBe(false);
    expect(obsT2.reason).toMatch(/Observer is restricted/i);

    // Operator allowed on declared tier-2, blocked on undeclared tier-3
    expect((await mp.checkTierGate('sample-ro-rw', 'tier-2', { actorIdentity: 'operator' })).allowed).toBe(true);
    const undeclared = await mp.checkTierGate('sample-ro-rw', 'tier-3', { actorIdentity: 'operator' });
    expect(undeclared.allowed).toBe(false);
    expect(undeclared.reason).toMatch(/not declared.*supportedTiers/i);
  });
});
