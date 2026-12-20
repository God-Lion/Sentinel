#!/usr/bin/env node
/**
 * Executable shim for the unified `agentp` CLI.
 * Uses compiled `dist/cli/index.js` when built, otherwise delegates to `tsx src/cli/index.ts`.
 */
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distEntry = resolve(root, 'dist', 'cli', 'index.js');
const srcEntry = resolve(root, 'src', 'cli', 'index.ts');

if (existsSync(distEntry)) {
  const mod = await import(pathToFileURL(distEntry).href);
  await mod.main(process.argv.slice(2));
} else {
  const tsxBin = resolve(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const cmd = existsSync(tsxBin) ? tsxBin : 'tsx';
  const r = spawnSync(cmd, [srcEntry, ...process.argv.slice(2)], {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  process.exit(r.status ?? 1);
}
