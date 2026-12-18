#!/usr/bin/env tsx
/**
 * CLI wrapper for deterministic Colab / local session-state bundle exports.
 *
 * Usage:
 *   pnpm session:export
 *   pnpm session:export -- --label colab --out /content/drive/MyDrive/agent_pipline_sessions
 *   bash scripts/export_session_bundle.sh --label colab --json
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import * as path from 'node:path';
import { exportSessionBundle } from '../src/core/utils/session_export.js';

function parseArgs(argv: readonly string[]): {
  out?: string;
  label?: string;
  drive?: string;
  json: boolean;
  help: boolean;
} {
  const opts = { out: undefined as string | undefined, label: undefined as string | undefined, drive: undefined as string | undefined, json: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--label' && argv[i + 1]) opts.label = argv[++i];
    else if (arg === '--drive' && argv[i + 1]) opts.drive = argv[++i];
  }
  return opts;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log([
      'Usage: tsx scripts/export_session_bundle.ts [options]',
      '',
      'Options:',
      '  --out <dir>     Output directory for the .tar.gz bundle (default: db/exports)',
      '  --label <name>  Optional suffix label (e.g. colab, pre-reset)',
      '  --drive <dir>   Also copy the generated bundle to a Drive/sync directory',
      '  --json          Print machine-readable JSON output',
      '  -h, --help      Show this help message',
    ].join('\n'));
    return;
  }

  const result = await exportSessionBundle({
    outputDir: args.out,
    label: args.label,
  });

  let copiedTo: string | undefined;
  if (args.drive) {
    mkdirSync(args.drive, { recursive: true });
    copiedTo = path.join(args.drive, result.fileName);
    copyFileSync(result.filePath, copiedTo);
  }

  if (args.json) {
    console.log(JSON.stringify({ ...result, ...(copiedTo && { copiedTo }) }, null, 2));
    return;
  }

  const kb = (result.bytes / 1024).toFixed(1);
  console.log(`✔ Exported session bundle: ${result.filePath} (${kb} KB)`);
  console.log(`  Bundle ID : ${result.bundleId}`);
  console.log(`  SHA-256   : ${result.sha256}`);
  console.log(`  Databases : ${result.manifest.databases.map((d) => d.name).join(', ') || 'none'}`);
  console.log(`  Logs      : ${result.manifest.logs.map((l) => l.name).join(', ') || 'none'}`);
  if (result.manifest.git.available) {
    console.log(`  Git HEAD  : ${result.manifest.git.branch}@${result.manifest.git.shortHead} (${result.manifest.git.dirtyFilesCount} dirty)`);
  }
  if (copiedTo) {
    console.log(`  Drive Copy: ${copiedTo}`);
  }
}

main().catch((err) => {
  console.error(`✖ Session export failed: ${err?.message ?? err}`);
  process.exit(1);
});
