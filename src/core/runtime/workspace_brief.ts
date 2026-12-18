/**
 * The briefing every agent turn starts with: where the connected workspace is, what is in it, and what the
 * file tools can see. Agents otherwise have to guess all of it from a bare "Target Directory: src", and a guess
 * about a folder that is not there (or a project that is not that kind of project) sends a whole run the wrong way.
 *
 * Built from the live folder on every turn, so a remediation pass sees what the earlier pass changed. It imports
 * nothing from tools.ts (the root is passed in), and it never throws: a briefing that cannot be built is a shorter one.
 */
import * as fs from 'fs/promises';
import * as path from 'path';

/** Never listed or searched: dependencies, VCS data and build output. */
const IGNORED = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', '.turbo', '.cache', '.venv', '__pycache__']);
/** Folders that conventionally hold sub-projects of a monorepo. */
const PROJECT_CONTAINERS = new Set(['packages', 'apps', 'services', 'libs', 'modules']);
const GUIDANCE_FILES = ['CLAUDE.md', 'AGENTS.md', 'README.md', 'CONTRIBUTING.md'];
const OTHER_MANIFESTS: Array<[string, string]> = [
  ['pyproject.toml', 'Python'],
  ['requirements.txt', 'Python'],
  ['go.mod', 'Go'],
  ['Cargo.toml', 'Rust'],
  ['pom.xml', 'Java (Maven)'],
  ['build.gradle', 'Java (Gradle)'],
  ['composer.json', 'PHP'],
  ['Gemfile', 'Ruby'],
];
const LOCKFILES: Array<[string, string]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['package-lock.json', 'npm'],
  ['bun.lockb', 'bun'],
];
const NOTABLE_SCRIPTS = ['dev', 'build', 'test', 'lint', 'typecheck'];

const MAX_ENTRIES = 40;
const MAX_PROJECTS = 12;
const MAX_CANDIDATES = 5;
const MAX_TARGET_ENTRIES = 15;
const SEARCH_DEPTH = 3;
const SEARCH_VISIT_LIMIT = 400;

async function stat(p: string) {
  try {
    return await fs.stat(p);
  } catch {
    return null;
  }
}

async function readEntries(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function readJson(p: string): Promise<Record<string, any> | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(p, 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const listOf = (names: string[], max: number) =>
  names.length > max ? `${names.slice(0, max).join(', ')}, ... (${names.length - max} more)` : names.join(', ');

/** What kind of project the root is, from the manifests it holds. */
async function describeProject(root: string, names: Set<string>): Promise<string[]> {
  const lines: string[] = [];
  const pkg = names.has('package.json') ? await readJson(path.join(root, 'package.json')) : null;
  if (pkg) {
    const manager = LOCKFILES.find(([file]) => names.has(file))?.[1] ?? (typeof pkg.packageManager === 'string' ? pkg.packageManager.split('@')[0] : undefined);
    const monorepo = names.has('pnpm-workspace.yaml') || !!pkg.workspaces;
    const scripts = NOTABLE_SCRIPTS.filter((name) => pkg.scripts && typeof pkg.scripts[name] === 'string');
    lines.push(
      `Project: Node.js${manager ? ` (${manager})` : ''}${pkg.name ? ` "${pkg.name}"` : ''}${monorepo ? ', a workspace of several packages' : ''}${
        names.has('tsconfig.json') ? ', TypeScript' : ''
      }${scripts.length ? `. Scripts: ${scripts.join(', ')}` : ''}`
    );
  }
  const others = [...new Set(OTHER_MANIFESTS.filter(([file]) => names.has(file)).map(([, label]) => label))];
  if (others.length) lines.push(`${pkg ? 'Also' : 'Project'}: ${others.join(', ')} manifest present`);
  return lines;
}

/** Sub-projects: top-level folders, and the folders inside the usual monorepo containers, that carry a manifest. */
async function findSubProjects(root: string, topDirs: string[]): Promise<string[]> {
  const found: string[] = [];
  const manifests = ['package.json', 'pyproject.toml', 'go.mod', 'Cargo.toml', 'pom.xml', 'composer.json'];
  const folders = [...topDirs];
  for (const dir of topDirs.filter((d) => PROJECT_CONTAINERS.has(d))) {
    for (const entry of await readEntries(path.join(root, dir))) {
      if (entry.isDirectory() && !IGNORED.has(entry.name)) folders.push(`${dir}/${entry.name}`);
    }
  }
  for (const folder of folders) {
    if (found.length >= MAX_PROJECTS) break;
    const files = new Set((await readEntries(path.join(root, folder))).map((e) => e.name));
    const manifest = manifests.find((m) => files.has(m));
    if (!manifest) continue;
    const name = manifest === 'package.json' ? (await readJson(path.join(root, folder, manifest)))?.name : undefined;
    found.push(name ? `${folder} ("${name}")` : folder);
  }
  return found;
}

/** Folders anywhere near the root with the target's name, for when the target is not at the root. */
async function findNamedDirs(root: string, name: string): Promise<string[]> {
  const wanted = name.toLowerCase();
  const found: string[] = [];
  let visited = 0;
  let level = [''];
  for (let depth = 0; depth < SEARCH_DEPTH && level.length && found.length < MAX_CANDIDATES; depth++) {
    const next: string[] = [];
    for (const rel of level) {
      for (const entry of await readEntries(path.join(root, rel))) {
        if (!entry.isDirectory() || IGNORED.has(entry.name) || entry.name.startsWith('.')) continue;
        if (++visited > SEARCH_VISIT_LIMIT) return found;
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.name.toLowerCase() === wanted) found.push(child);
        next.push(child);
      }
    }
    level = next;
  }
  return found.slice(0, MAX_CANDIDATES);
}

/**
 * "src" is the guess a task carries when nobody named a folder (chat, slash command, the board's default). In a project
 * that has no such folder (AdonisJS keeps app/, config/, start/), taking it literally sends the run looking for a
 * folder that is not there. Returns "." in that one case, the target unchanged otherwise: a folder somebody typed
 * is theirs to be wrong about, and the briefing says so.
 */
export async function resolveTargetDirectory(root: string, targetDirectory: string): Promise<string> {
  const raw = targetDirectory.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (raw.toLowerCase() !== 'src') return targetDirectory;
  const abs = path.resolve(root);
  if (!(await stat(abs))?.isDirectory()) return targetDirectory;
  if ((await stat(path.join(abs, raw)))?.isDirectory()) return targetDirectory;
  const entries = (await readEntries(abs)).filter((e) => !IGNORED.has(e.name) && !e.name.startsWith('.'));
  return entries.length > 0 ? '.' : targetDirectory;
}

/** What the run was told to work in, checked against what is actually on disk. */
async function describeTarget(root: string, targetDirectory: string | undefined, projectFolders: string[]): Promise<string | null> {
  const raw = (targetDirectory ?? '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  if (!raw || raw === '.' || /^the workspace root$/i.test(raw)) return null;

  const abs = path.resolve(root, raw);
  const relative = path.relative(root, abs);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return `Target directory "${raw}" is outside the workspace root, so you cannot use it. Work inside the root.`;
  }

  const info = await stat(abs);
  if (info?.isDirectory()) {
    const entries = (await readEntries(abs)).filter((e) => !IGNORED.has(e.name));
    const names = entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort();
    const rel = relative.split(path.sep).join('/');
    const described = `Target directory "${rel}" exists${names.length ? `. It contains: ${listOf(names, MAX_TARGET_ENTRIES)}` : ' and is empty'}.`;
    // In a multi-package workspace, a folder beside the packages is not part of any of them
    const inProject = projectFolders.some((p) => rel === p || rel.startsWith(`${p}/`) || p.startsWith(`${rel}/`));
    return projectFolders.length > 1 && !inProject
      ? `${described} Note: it sits outside every sub-project listed above, so it is not where this project's own code lives. Check the sub-projects before adding to it.`
      : described;
  }
  if (info) return `Target "${raw}" is a file, not a directory.`;

  const candidates = await findNamedDirs(root, path.basename(raw));
  return (
    `Target directory "${raw}" DOES NOT EXIST in this workspace. Do not assume it or its contents.` +
    (candidates.length
      ? ` Folders with that name elsewhere in the workspace: ${candidates.join(', ')}. Use one of them if it is what the task means.`
      : ' If the task needs it, you would be creating it; otherwise work from the paths listed above.')
  );
}

/** The briefing for a run bound to `root`, working in `targetDirectory`. Plain text, a few hundred tokens. */
export async function describeWorkspace(root: string, targetDirectory?: string): Promise<string> {
  const abs = path.resolve(root);
  const header = [
    '## Workspace briefing (read from the live folder just now; trust it over assumptions)',
    `Workspace root: ${abs}`,
    '- The file tools (read_workspace_file, list_workspace_directory, write_workspace_file) take paths RELATIVE to this root, with forward slashes. Absolute paths and ".." are rejected, and nothing outside the root exists for you.',
    '- list_workspace_directory with "." lists the root. A folder that does not exist is reported as NOT_FOUND, never as empty.',
    '- Protected read-only core files (do NOT edit or demand edits to these): src/core/models/types.ts, src/core/models/index.ts, src/core/config/env.ts, src/core/server/index.ts. Place new types/helpers in feature-scoped files instead.',
    '- Human-elevation config files (do NOT modify unless explicitly approved): tsconfig.json, actuation.yaml, .env*.',
  ];

  try {
    const info = await stat(abs);
    if (!info?.isDirectory()) {
      return [...header, 'The workspace root does not exist yet: the folder is created when the first file is written.'].join('\n');
    }

    const entries = (await readEntries(abs)).filter((e) => !IGNORED.has(e.name));
    const names = new Set(entries.map((e) => e.name));
    const topDirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name).sort();
    const listing = entries
      .map((e) => ({ name: e.name, dir: e.isDirectory() }))
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
      .map((e) => (e.dir ? `${e.name}/` : e.name));

    const lines = [...header];
    lines.push(
      listing.length
        ? `Top level (${listing.length} ${listing.length === 1 ? 'entry' : 'entries'}; folders end in "/"): ${listOf(listing, MAX_ENTRIES)}`
        : 'The workspace is empty: there is no existing code to follow, so anything you build starts from nothing.'
    );
    lines.push(...(await describeProject(abs, names)));

    const projects = await findSubProjects(abs, topDirs);
    const projectFolders = projects.map((p) => p.replace(/ \("[^"]*"\)$/, ''));
    if (projects.length) lines.push(`Sub-projects (folders with their own manifest): ${projects.join(', ')}`);

    const guidance = GUIDANCE_FILES.filter((file) => names.has(file));
    if (guidance.length) lines.push(`Project guidance to read before changing code: ${guidance.join(', ')}`);

    const graphPresent = (await stat(path.join(abs, 'graphify-out', 'graph.json'))) || (await stat(path.join(abs, 'src', 'graphify-out', 'graph.json')));
    lines.push(
      graphPresent
        ? 'Code graph: present, so the graphify_* tools describe THIS workspace.'
        : 'Code graph: none for this workspace, so the graphify_* tools will answer NO_GRAPH. Use the file tools instead.'
    );

    const target = await describeTarget(abs, targetDirectory, projectFolders);
    if (target) lines.push(target);
    return lines.join('\n');
  } catch {
    return header.join('\n');
  }
}
