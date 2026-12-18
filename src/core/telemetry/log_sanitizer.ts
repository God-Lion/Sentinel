/** Moved to src/profiles/shared so the UI can import it without reaching into src/core; this keeps the old path working for the backend. */
export * from '../../profiles/shared/log_sanitizer.js';
export { sanitizePayloadAsync, hashSha256Async, getWorkerOffloadStats, shutdownWorkerOffload } from '../utils/worker_offload.js';
