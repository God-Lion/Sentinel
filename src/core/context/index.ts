/**
 * Conversation Context & History Manager (`src/core/context/`).
 *
 * Provides:
 *   - `ThreadTracker` — SQLite-backed thread continuity & rolling compaction
 *   - `StatusNarrator` — natural-language translation of runtime/Autopilot/HITL states
 *   - `DedupGuard` — `(seq, fingerprint)` anti-repetition & stale-event suppression
 */
export * from './types.js';
export * from './status_narrator.js';
export * from './dedup_guard.js';
export * from './thread_tracker.js';
