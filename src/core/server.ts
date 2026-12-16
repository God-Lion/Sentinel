/**
 * Backward compatibility re-export for the server entry point.
 * Canonical location: src/server/index.ts
 */
import { runAsEntry } from './app/server.js';
import { main } from '../server/index.js';

export * from '../server/index.js';

runAsEntry(import.meta.url, main);
