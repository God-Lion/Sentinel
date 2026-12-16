import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { calculateBlastRadius } from '../tools/graphify/synapses.js';
import { evaluateBlastRadius, type BlastRadiusVerdict } from '../runtime/change_policy.js';
import type { RunReport } from './types.js';

const execFileAsync = promisify(execFile);

export async function classifyStagedChange(runRoot: string, graphRoot: string, report: RunReport): Promise<BlastRadiusVerdict> {
  try {
    const git = async (...args: string[]) => (await execFileAsync('git', args, { cwd: runRoot, maxBuffer: 16 * 1024 * 1024 })).stdout;
    const names = (out: string) => out.split('\0').filter(Boolean);
    const files = names(await git('diff', '--cached', '--name-only', '-z'));
    let changedLines = 0;
    for (const row of (await git('diff', '--cached', '--numstat')).split('\n')) {
      const [added, removed] = row.split('\t');
      changedLines += (Number(added) || 0) + (Number(removed) || 0);
    }
    const destructiveFiles = names(await git('diff', '--cached', '--name-only', '-z', '-i', '-G', 'DROP[[:space:]]+(TABLE|COLUMN|DATABASE|SCHEMA)'));

    const gate = (report as RunReport & { qualityGateResult?: { passed?: boolean; verificationSkipped?: boolean } }).qualityGateResult;
    let astRiskTier: 'low' | 'medium' | 'high' | 'critical' | undefined;
    try {
      astRiskTier = (await calculateBlastRadius(files, { root: graphRoot })).riskTier;
    } catch {
      // No graph for this checkout
    }
    return evaluateBlastRadius({
      files,
      changedLines,
      testsPassed: gate ? gate.passed !== false : report.status === 'completed',
      verificationRan: gate ? gate.verificationSkipped === false : false,
      destructiveFiles,
      astRiskTier,
    });
  } catch (e: any) {
    return { tier: 'review', reasons: [`the change could not be measured: ${e?.message ?? e}`] };
  }
}
