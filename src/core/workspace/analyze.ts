/**
 * What a workspace folder looks like, read cheaply and read-only: its top level, its `package.json` (or the marker file of
 * another language), and whether the usual things (tests, CI, a Dockerfile, a README) are there. This is what suggestions
 * are made from, so a folder with no tests is offered tests and one with a UI framework is offered an accessibility pass.
 *
 * It reads one directory listing, one `.github` listing and at most one manifest file, whatever the size of the repository.
 */
import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';

export type Language = 'typescript' | 'javascript' | 'python' | 'go' | 'rust' | 'java' | 'dotnet' | 'ruby' | 'php' | 'unknown';

export interface WorkspaceProfile {
  root: string;
  name: string;
  /** Top-level folders worth naming as a target (no dot folders, no dependencies or build output). */
  dirs: string[];
  /** Everything at the top level, folders included, as listed (capped). */
  entries: string[];
  /** The folders one level inside the source folders (`src/ui`, `packages/api`), so a task that names one can be told to fit or not. */
  nested: string[];
  language: Language;
  packageManager: 'pnpm' | 'yarn' | 'npm' | null;
  scripts: string[];
  frameworks: string[];
  /** The folder the code lives in, and the folder its tests live in, when there are such. */
  sourceDir: string | null;
  testDir: string | null;
  has: {
    git: boolean;
    tests: boolean;
    ci: boolean;
    docker: boolean;
    readme: boolean;
    lint: boolean;
    typecheck: boolean;
    env: boolean;
    envExample: boolean;
    docs: boolean;
  };
  /** Nothing to speak of is in the folder. */
  empty: boolean;
}

const MAX_ENTRIES = 400;
const MAX_NESTED = 80;
const MAX_MANIFEST_BYTES = 512 * 1024;
const NOISE = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', 'target', 'vendor', '__pycache__', 'venv', '.venv']);
const SOURCE_DIRS = ['src', 'app', 'lib', 'source', 'packages', 'server', 'client', 'cmd', 'internal'];
const TEST_DIRS = ['test', 'tests', '__tests__', 'spec', 'specs', 'e2e'];

/** Dependency name (or a prefix of it) to what it says about the project. */
const FRAMEWORKS: Array<[RegExp, string]> = [
  [/^react(-dom)?$/, 'react'],
  [/^vue$/, 'vue'],
  [/^@angular\/core$/, 'angular'],
  [/^svelte$/, 'svelte'],
  [/^next$/, 'next'],
  [/^express$/, 'express'],
  [/^fastify$/, 'fastify'],
  [/^koa$/, 'koa'],
  [/^@nestjs\/core$/, 'nest'],
  [/^@adonisjs\/core$/, 'adonis'],
  [/^hono$/, 'hono'],
  [/^vitest$/, 'vitest'],
  [/^jest$/, 'jest'],
  [/^prisma$|^@prisma\/client$|^drizzle-orm$|^typeorm$|^sequelize$|^mongoose$/, 'database'],
  [/^bullmq$/, 'queue'],
];

const exists = (path: string): Promise<boolean> =>
  fs.stat(path).then(
    () => true,
    () => false
  );

async function readManifest(root: string): Promise<Record<string, any> | undefined> {
  const file = join(root, 'package.json');
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) return undefined;
    const parsed = JSON.parse(await fs.readFile(file, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function languageOf(names: Set<string>, manifest: Record<string, any> | undefined, deps: string[]): Language {
  if (manifest) return names.has('tsconfig.json') || deps.includes('typescript') ? 'typescript' : 'javascript';
  if (names.has('pyproject.toml') || names.has('requirements.txt') || names.has('setup.py')) return 'python';
  if (names.has('go.mod')) return 'go';
  if (names.has('Cargo.toml')) return 'rust';
  if (names.has('pom.xml') || names.has('build.gradle') || names.has('build.gradle.kts')) return 'java';
  if ([...names].some((n) => /\.(csproj|sln)$/.test(n))) return 'dotnet';
  if (names.has('Gemfile')) return 'ruby';
  if (names.has('composer.json')) return 'php';
  return 'unknown';
}

export async function analyzeWorkspace(root: string): Promise<WorkspaceProfile> {
  let listing: Array<{ name: string; dir: boolean }> = [];
  try {
    listing = (await fs.readdir(root, { withFileTypes: true })).slice(0, MAX_ENTRIES).map((e) => ({ name: e.name, dir: e.isDirectory() }));
  } catch {
    // A folder that cannot be read is treated as empty: suggestions then start from scratch
  }
  const names = new Set(listing.map((e) => e.name));
  const dirs = listing.filter((e) => e.dir && !e.name.startsWith('.') && !NOISE.has(e.name)).map((e) => e.name).sort();

  const manifest = await readManifest(root);
  const scripts = Object.keys(manifest?.scripts ?? {});
  const deps = [...new Set([...Object.keys(manifest?.dependencies ?? {}), ...Object.keys(manifest?.devDependencies ?? {})])].slice(0, 300);
  const frameworks = [...new Set(deps.flatMap((dep) => FRAMEWORKS.filter(([pattern]) => pattern.test(dep)).map(([, label]) => label)))];
  const language = languageOf(names, manifest, deps);

  const testDir = TEST_DIRS.find((d) => dirs.includes(d)) ?? null;
  const testScript = typeof manifest?.scripts?.test === 'string' && !/no test specified/i.test(manifest.scripts.test);
  const sourceDir = SOURCE_DIRS.find((d) => dirs.includes(d)) ?? null;
  const manager: WorkspaceProfile['packageManager'] = !manifest ? null : names.has('pnpm-lock.yaml') ? 'pnpm' : names.has('yarn.lock') ? 'yarn' : 'npm';

  const nested: string[] = [];
  for (const parent of SOURCE_DIRS.filter((d) => dirs.includes(d))) {
    try {
      const inside = await fs.readdir(join(root, parent), { withFileTypes: true });
      nested.push(...inside.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !NOISE.has(e.name)).map((e) => `${parent}/${e.name}`));
    } catch {
      // A source folder that cannot be listed just has nothing nested
    }
  }

  const meaningful = listing.filter((e) => !e.name.startsWith('.') && !NOISE.has(e.name));
  return {
    root,
    name: basename(root) || 'workspace',
    dirs,
    entries: listing.map((e) => e.name),
    nested: nested.slice(0, MAX_NESTED),
    language,
    packageManager: manager,
    scripts,
    frameworks,
    sourceDir,
    testDir,
    has: {
      git: names.has('.git'),
      tests: testDir !== null || testScript,
      ci: await exists(join(root, '.github', 'workflows')),
      docker: names.has('Dockerfile') || names.has('docker-compose.yml') || names.has('compose.yaml') || names.has('docker-compose.yaml'),
      readme: [...names].some((n) => /^readme(\.|$)/i.test(n)),
      lint: scripts.includes('lint') || [...names].some((n) => /^(\.eslintrc|eslint\.config|\.prettierrc|biome\.json|ruff\.toml|\.flake8)/.test(n)),
      typecheck: scripts.some((s) => /typecheck|tsc|type-check/.test(s)) || (language !== 'typescript' && language !== 'javascript'),
      env: names.has('.env'),
      envExample: names.has('.env.example') || names.has('.env.sample'),
      docs: dirs.includes('docs') || names.has('ARCHITECTURE.md'),
    },
    empty: meaningful.length === 0,
  };
}

/** The test command a person would type in this workspace, when it is one the Studio would run. */
export function testCommandOf(profile: WorkspaceProfile): string | null {
  return profile.packageManager && profile.scripts.includes('test') ? `${profile.packageManager} test` : null;
}
