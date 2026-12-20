/**
 * Feature Subsystems Catalog for src/core.
 *
 * Groups the 14 domain feature modules as namespaced re-exports so that
 * importing code can navigate by domain (e.g. `Board.BoardStore`) and AI
 * tooling can locate all feature code through a single entry point.
 *
 * This barrel does NOT replace direct imports from each module — those
 * continue to work unchanged. It is an additional, organized aggregation.
 *
 * Subsystem layout (maps to src/core/<name>/ folders):
 *
 *   Platform Subsystems
 *   ├── A2A        — SERAPH assistant-to-agent routing & audit
 *   ├── Board      — Task board, Autopilot & alert management
 *   ├── Chat       — Multi-conversation SQLite store & channel log
 *   ├── Channels   — Slack, Telegram & WebSocket gateway
 *   ├── Daemon     — Background process supervisor
 *   ├── Delegation — Peer delegation routines & threaded agents
 *   ├── Home       — Home Assistant actuator & policy
 *   ├── Improvement— Self-improving prompt proposals & auto-heal
 *   ├── Presence   — Live presence bus & notification spine
 *   ├── Preferences— Server-side UI preferences store
 *   ├── Scheduler  — Cron & interval timetable
 *   ├── Teaching   — Visual macro compiler
 *   ├── Voice      — Speech STT/TTS & audio pipeline
 *   └── Workspace  — Cryptographic workspace ledger & suggestions
 */

export * as A2A from '../a2a/index.js';
export * as Board from '../board/index.js';
export * as Chat from '../chat/index.js';
export * as Channels from '../channels/index.js';
export * as Daemon from '../daemon/index.js';
export * as Delegation from '../delegation/index.js';
export * as Home from '../home/index.js';
export * as Improvement from '../improvement/index.js';
export * as Presence from '../presence/index.js';
export * as Preferences from '../preferences/index.js';
export * as Scheduler from '../scheduler/index.js';
export * as Teaching from '../teaching/index.js';
export * as Voice from '../voice/index.js';
export * as Workspace from '../workspace/index.js';

// Unified Supporting Subsystems control plane & sandbox guards
export * from './registry.js';
export * from './supporting.js';
export * from './artifacts/widget_guard.js';
