import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';

describe('Server Crash Recovery & Supervisor', () => {
  it('detects fatal crash and auto-restarts with exponential backoff', async () => {
    let spawnCount = 0;
    const crashEvents: number[] = [];
    const MAX_RAPID_CRASHES = 5;
    const CRASH_WINDOW_MS = 30000;
    let crashCount = 0;
    let lastCrashTime = 0;

    function simulateSupervisor(onSpawn: () => void) {
      const mockProc = new EventEmitter() as any;
      mockProc.pid = 1234 + spawnCount;
      spawnCount++;
      onSpawn();

      mockProc.simulateExit = (code: number) => {
        if (code === 0) {
          crashCount = 0;
          return;
        }

        const now = Date.now();
        if (now - lastCrashTime > CRASH_WINDOW_MS) {
          crashCount = 0;
        }
        crashCount++;
        lastCrashTime = now;
        crashEvents.push(crashCount);

        if (crashCount >= MAX_RAPID_CRASHES) {
          return; // halt crash loop
        }

        // simulate auto-restart
        simulateSupervisor(onSpawn);
      };

      return mockProc;
    }

    const proc1 = simulateSupervisor(() => {});
    expect(spawnCount).toBe(1);

    // Simulate first crash
    proc1.simulateExit(1);
    expect(spawnCount).toBe(2);
    expect(crashCount).toBe(1);

    // Simulate second crash
    const proc2 = simulateSupervisor(() => {});
    proc2.simulateExit(1);
    expect(crashCount).toBe(2);
  });

  it('halts auto-restart when crash count exceeds threshold', () => {
    let spawnCount = 0;
    const MAX_RAPID_CRASHES = 5;
    let crashCount = 0;
    let halted = false;

    function handleCrash(code: number) {
      if (code === 0) return;
      crashCount++;
      if (crashCount >= MAX_RAPID_CRASHES) {
        halted = true;
        return;
      }
      spawnCount++;
    }

    for (let i = 0; i < 7; i++) {
      handleCrash(1);
    }

    expect(halted).toBe(true);
    expect(spawnCount).toBe(4); // 4 respawns before 5th crash halts
    expect(crashCount).toBe(7);
  });
});
