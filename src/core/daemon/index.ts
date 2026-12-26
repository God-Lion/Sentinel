/**
 * Persistent Background Daemon Subsystem.
 *
 * Supervisor for continuous execution, event polling (GitHub, Email, Webhooks),
 * process health monitoring, and self-healing watchdog.
 */

export * from './types.js';
export * from './event_poller.js';
export * from './github_listener.js';
export * from './email_poller.js';
export * from './health.js';
export * from './serafort_probe.js';
export * from './arelis_probe.js';
export * from './github_auth_guard.js';
export * from './watchdog.js';
export * from './daemon.js';
export { runDaemon } from './run.js';
