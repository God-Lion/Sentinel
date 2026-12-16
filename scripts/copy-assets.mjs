// Runs after `tsc` (see "build" in package.json). tsc emits JavaScript only, but the built-in profiles are data: a
// profile is every folder under src/profiles/ that holds a profile.yaml, and the engine reads its agents, workflows, node pack
// and presets from disk at startup (src/core/app/profile.ts finds them in `profiles/` beside `core/`, so `dist/profiles/<profile>` after
// the build). Copies those folders into dist/ unchanged; a profile's .ts files, if it had any, are not copied.
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src');
const profilesSrc = join(src, 'profiles');
// An output folder may be passed (`node scripts/copy-assets.mjs <dir>`); the default is the tsc outDir
const dist = resolve(process.argv[2] ?? join(root, 'dist'));

mkdirSync(dist, { recursive: true });

const copied = [];
for (const entry of readdirSync(profilesSrc)) {
  const from = join(profilesSrc, entry);
  if (!statSync(from).isDirectory() || !existsSync(join(from, 'profile.yaml'))) continue;
  cpSync(from, join(dist, 'profiles', entry), { recursive: true, filter: (file) => !file.endsWith('.ts') });
  copied.push(entry);
}
console.log(`copy-assets: ${copied.length} profile(s) -> dist/profiles/ (${copied.join(', ') || 'none found'})`);

// The improver profile is off unless PIPELINE_SELF_IMPROVEMENT=1, so it lives beside the code that uses it
// (src/core/improvement/profiles, see SELF_IMPROVEMENT_PROFILES_DIR in src/core/app/profile.ts) and goes to the same place in dist/
const improvement = join('core', 'improvement', 'profiles');
if (existsSync(join(src, improvement))) {
  cpSync(join(src, improvement), join(dist, improvement), { recursive: true, filter: (file) => !file.endsWith('.ts') });
  console.log('copy-assets: self-improvement profiles -> dist/core/improvement/profiles');
}
