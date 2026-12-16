/**
 * Keeps the developer's `.env` out of the test run.
 *
 * `src/core/config/env.ts` loads `.env` when it is imported, and `loadEnvFile` leaves a variable alone when it is already set (even to
 * an empty string). So before any test module is imported, every variable `.env` names that the test configuration has not set itself
 * is set to the empty string, which the code reads as "unset". Without this the suites ran with the developer's real API keys, their
 * `PIPELINE_IDLE_WORK=1`, their allowed folders (a sibling project among them) and provider choices, and passed or failed with them.
 *
 * To test something that needs a value, set it in the test (or in `vitest.config.ts` `env`), as `PIPELINE_SELF_IMPROVEMENT` is.
 */
import { existsSync, readFileSync } from 'node:fs';

const file = '.env';
if (existsSync(file)) {
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = '';
  }
}
