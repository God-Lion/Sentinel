import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Vitest terminates its workers without running their exit hooks, so the merged profile copies they make are removed here.
const dir = join(tmpdir(), 'agent-pipline-test-tmp');

export default function setup() {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on setup if locked
  }
  mkdirSync(dir, { recursive: true });
  return () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best effort on Windows
    }
  };
}
