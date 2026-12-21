import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import type { AppDirectory } from './app_directory.js';
import type { DailyLogWriter } from './log_writer.js';
import { triggerAutoHealAfterCrash } from '../improvement/auto_heal.js';

/**
 * Checks `db/last_crash.json` after startup and triggers autonomous crash healing only for real crashes
 * (skipping deliberate SIGTERM/SIGINT restarts and legacy signal-null entries). Halts Autopilot after
 * repeated crashes (`crashCount >= 2`) so a crashing task cannot immediately re-trigger a crash loop.
 */
export function handlePriorCrashRecovery(
  crashFile: string,
  directory: AppDirectory,
  logWriter?: DailyLogWriter,
  autopilot?: { halt?: (reason: string) => void }
): void {
  try {
    if (!existsSync(crashFile)) return;
    const crashData = JSON.parse(readFileSync(crashFile, 'utf8')) as {
      exitCode?: number | null;
      signal?: string | null;
      crashCount?: number;
    };
    unlinkSync(crashFile);
    if (
      crashData.exitCode == null &&
      (!crashData.signal || crashData.signal === 'SIGTERM' || crashData.signal === 'SIGINT')
    ) {
      logWriter?.write({
        level: 'info',
        component: 'CrashRecovery',
        message: `Prior process stopped by signal (${crashData.signal ?? 'unspecified'}); skipping crash auto-heal.`,
      });
      return;
    }
    if ((crashData.crashCount ?? 1) >= 2 && typeof autopilot?.halt === 'function') {
      const reason = `Paused Autopilot after ${crashData.crashCount} rapid server crashes (exit code ${crashData.exitCode ?? 'unknown'}); inspect logs and resume manually.`;
      autopilot.halt(reason);
      logWriter?.write({ level: 'warn', component: 'CrashRecovery', message: reason });
    }
    logWriter?.write({
      level: 'warn',
      component: 'CrashRecovery',
      message: `Recovered from prior process crash (exit code ${crashData.exitCode}). Telemetry ready for improver diagnosis.`,
    });
    console.log(`\n[CrashRecovery] Recovered from prior process crash (exit code ${crashData.exitCode}).`);
    void triggerAutoHealAfterCrash(
      directory,
      { source: 'server_crash', exitCode: crashData.exitCode ?? undefined },
      logWriter
    ).catch(() => {});
  } catch {}
}
