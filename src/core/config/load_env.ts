/**
 * Early `.env` loader (Node-only, browser-safe).
 *
 * `process.loadEnvFile` only populates keys that are currently `undefined` in `process.env`, so explicit caller
 * overrides (and `test/support/env_isolation.ts`) always take precedence.
 */
try {
  const p: any = typeof process !== 'undefined' ? process : undefined;
  if (p?.versions?.node && typeof p.loadEnvFile === 'function') p.loadEnvFile('.env');
} catch {
  // no .env file: rely on the real environment
}
