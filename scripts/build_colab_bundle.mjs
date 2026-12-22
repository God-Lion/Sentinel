#!/usr/bin/env node
/**
 * Build a production Colab release bundle tarball (`.tar.gz` + `.sha256`).
 *
 * Intentionally excludes `node_modules` so native bindings (`better-sqlite3`,
 * `sherpa-onnx-node`) are installed via `pnpm install --prod --frozen-lockfile`
 * on the target Linux/Colab VM for guaranteed glibc/Node ABI compatibility.
 *
 * Usage:
 *   node scripts/build_colab_bundle.mjs [--out release] [--version 1.0.0] [--skip-build]
 */
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const getArg = (flag, fallback) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
};
const skipBuild = args.includes('--skip-build');

const root = process.cwd();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const version = getArg('--version', pkg.version || '0.0.0');
const outDir = resolve(root, getArg('--out', 'release'));
const bundleName = `agent_pipline-colab-${version}`;
const archivePath = join(outDir, `${bundleName}.tar.gz`);
const shaPath = `${archivePath}.sha256`;

const run = (cmd) => {
  console.log(`▶ ${cmd}`);
  execSync(cmd, { cwd: root, stdio: 'inherit' });
};

if (!skipBuild) {
  run('pnpm typecheck');
  // Build UI first (vite empties outDir by default), then compile server JS + copy profile assets into dist/.
  run('pnpm exec vite build');
  run('pnpm build');
}

const requiredPaths = [
  'dist/server/index.js',
  'dist/index.html',
  'dist/assets',
  'dist/profiles',
  'package.json',
  'pnpm-lock.yaml',
];
for (const rel of requiredPaths) {
  if (!existsSync(join(root, rel))) {
    console.error(`✖ Required bundle path missing: ${rel}`);
    process.exit(1);
  }
}

const includeCandidates = [
  'dist',
  'profiles',
  'package.json',
  'pnpm-lock.yaml',
  'bin/agentp.mjs',
  'actuation.yaml',
  'agentp.profile.json',
  'deploy/colab',
];
const includePaths = includeCandidates.filter((rel) => existsSync(join(root, rel)));

mkdirSync(outDir, { recursive: true });
rmSync(archivePath, { force: true });
rmSync(shaPath, { force: true });

const tarArgs = [
  'tar',
  '-czf',
  archivePath,
  '--exclude=deploy/colab/__pycache__',
  '--exclude=*.pyc',
  ...includePaths,
];
console.log(`▶ Packing ${includePaths.join(', ')} -> ${archivePath}`);
run(tarArgs.map((a) => (a.includes(' ') ? `"${a}"` : a)).join(' '));

const hash = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
writeFileSync(shaPath, `${hash}  ${bundleName}.tar.gz\n`, 'utf8');

console.log(`✔ Bundle ready: ${archivePath}`);
console.log(`✔ SHA-256:      ${shaPath} (${hash})`);
