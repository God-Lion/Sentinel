/**
 * Event Sourcing Spine & Fail-Closed Pre-Bus Filter (`src/core/events/`).
 *
 * Provides:
 *   - Append-only hash-chained SQLite `EventStore` with transactional `event_outbox`
 *   - Fail-closed `PreBusFilter` with CWE-532 scrubbing and deferred backlog
 *   - Write-first / publish-after `EventBusBridge` with ordered drain & backoff retries
 *   - Deterministic `ProjectionEngine` with periodic snapshots & tail replay
 *   - `verifyIntegrity`, `verifyProjectionParity`, and shadow dual-write reconcilers
 */
export * from './types.js';
export * from './pre_bus_filter.js';
export * from './system1_adapters.js';
export type { LayaSemanticFilterDecision, LayaSemanticFilterDetail } from './system1_adapters.js';
export * from './event_store.js';
export * from './event_bus_bridge.js';
export * from './projection_engine.js';
export * from './reconciler.js';
