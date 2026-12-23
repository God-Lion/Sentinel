/**
 * CLI verifier for Phase 5 canary rollouts:
 *   tsx scripts/verify_canary_rollout.ts [--bundle <tarball> --sha256 <hex-or-file>] [--url <http://127.0.0.1:8787>] [--db-dir <dir>] [--skip-doctor] [--json]
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runCanaryVerification } from '../src/core/deploy/canary_verify.js';

const execFileAsync = promisify(execFile);

function argValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function runDoctorDeep(baseUrl?: string): Promise<{ ok: boolean; detail: string; meta?: Record<string, unknown> }> {
  const cliArgs = ['exec', 'tsx', 'src/cli/index.ts', 'doctor', '--deep', '--json'];
  if (baseUrl) cliArgs.push('--url', baseUrl);
  else cliArgs.push('--local');
  try {
    const { stdout } = await execFileAsync('pnpm', cliArgs, {
      cwd: process.cwd(),
      shell: process.platform === 'win32',
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = JSON.parse(stdout.trim()) as { healthy?: boolean; checks?: unknown[] };
    const healthy = Boolean(parsed.healthy);
    return {
      ok: healthy,
      detail: healthy ? 'agentp doctor --deep reported healthy' : 'agentp doctor --deep reported failures',
      meta: { checkCount: Array.isArray(parsed.checks) ? parsed.checks.length : 0 },
    };
  } catch (err) {
    return {
      ok: false,
      detail: `agentp doctor --deep failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const bundlePath = argValue(args, '--bundle');
  const sha256 = argValue(args, '--sha256');
  const healthUrl = argValue(args, '--url');
  const dbDir = argValue(args, '--db-dir');
  const skipDoctor = args.includes('--skip-doctor');
  const jsonOnly = args.includes('--json');

  const report = await runCanaryVerification({
    bundlePath,
    sha256,
    requireBundle: Boolean(bundlePath),
    healthUrl,
    dbDir,
    doctorRunner: skipDoctor ? undefined : () => runDoctorDeep(healthUrl),
  });

  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const check of report.checks) {
      console.log(`${check.ok ? 'PASS' : 'FAIL'} [${check.id}] ${check.detail}`);
    }
    console.log(JSON.stringify(report));
  }
  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(`[verify_canary_rollout] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
