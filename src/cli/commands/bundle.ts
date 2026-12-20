/**
 * WAL-safe session bundle export & integrity verification commands:
 *   agentp bundle export [--out <dir>] [--label <name>] [--drive <dir>] [--json]
 *   agentp bundle verify <archive.tar.gz> [--json]
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { exportSessionBundle, verifySessionBundle } from '../../core/utils/session_export.js';
import { CliError, EXIT_CODE, type CommandHandler } from '../contracts.js';

function readFlagValue(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) return args[i + 1];
    if (args[i]?.startsWith(`${name}=`)) return args[i]!.slice(name.length + 1);
  }
  return undefined;
}

export const cmdBundleExport: CommandHandler = async (ctx) => {
  const out = readFlagValue(ctx.args, '--out');
  const label = readFlagValue(ctx.args, '--label');
  const drive = readFlagValue(ctx.args, '--drive');

  const result = await exportSessionBundle({
    outputDir: out,
    label,
  });

  let copiedTo: string | undefined;
  if (drive) {
    mkdirSync(drive, { recursive: true });
    copiedTo = join(drive, result.fileName);
    copyFileSync(result.filePath, copiedTo);
  }

  const kb = (result.bytes / 1024).toFixed(1);
  const human = [
    `✔ Exported session bundle: ${result.filePath} (${kb} KB)`,
    `  Bundle ID : ${result.bundleId}`,
    `  SHA-256   : ${result.sha256}`,
    `  Databases : ${result.manifest.databases.map((d) => d.name).join(', ') || 'none'}`,
    ...(copiedTo ? [`  Drive Copy: ${copiedTo}`] : []),
  ].join('\n');

  return {
    data: { ...result, ...(copiedTo ? { copiedTo } : {}) },
    mode: 'local',
    human,
  };
};

export const cmdBundleVerify: CommandHandler = async (ctx) => {
  const archive = ctx.args.find((a) => !a.startsWith('-'));
  if (!archive) {
    throw new CliError(EXIT_CODE.USAGE_ERROR, 'MISSING_ARCHIVE', 'Usage: agentp bundle verify <archive.tar.gz>');
  }
  if (!existsSync(archive)) {
    throw new CliError(EXIT_CODE.USAGE_ERROR, 'ARCHIVE_NOT_FOUND', `Bundle archive not found: ${archive}`);
  }

  const report = verifySessionBundle(archive);
  const lines = [
    report.ok
      ? `✔ Bundle verified: ${report.filePath}`
      : `✖ Bundle verification FAILED: ${report.filePath}`,
    `  Bundle ID : ${report.bundleId ?? 'unknown'}`,
    `  SHA-256   : ${report.archiveSha256}`,
    `  Checked   : ${report.checkedDatabases} DB(s), ${report.checkedLogs} log(s)`,
  ];
  for (const issue of report.issues) {
    lines.push(`  ✖ [${issue.code}] ${issue.target}: ${issue.detail}`);
  }

  return {
    data: report,
    mode: 'local',
    exitCode: report.ok ? EXIT_CODE.OK : EXIT_CODE.GATE_OR_ROLLBACK,
    human: lines.join('\n'),
  };
};
