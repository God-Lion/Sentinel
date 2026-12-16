/**
 * Profiles: an application as a folder of data, with no TypeScript. A profile holds `profile.yaml` (the manifest: who it
 * is, which workflow runs an initiative, how its audit record and design defaults are tuned, its presets) beside the
 * definitions the engine loads: `agents/*.md`, `workflows/<id>/pipeline.yaml` and `nodes/<pack>.yaml`.
 *
 *   built-in profiles   `src/<name>/profile.yaml` (`dist/<name>` after the build), shipped with the code
 *   user profiles       `<PIPELINE_PROFILES_DIR>/<name>/profile.yaml`, created and edited at runtime (default `profiles/`)
 *
 * A manifest may `extends` another profile: it inherits that profile's manifest fields and definition files, and each
 * file it has itself (same path) replaces the inherited one. A copy made in the UI is therefore only its overrides.
 *
 * Loading never throws for one broken profile: `discoverProfiles` reports it in `problems` and serves the rest.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';
import type { InitiativeLike, RunPlanSummary, RunReport } from '../server/app.js';
import type { CatalogPreset } from '../server/catalog.js';
import { InitiativeSchema } from './schemas.js';
import { envInt } from '../config/env.js';
import type { AppAssets } from './assets.js';
import { createApplication, type Application } from './application.js';
import { collectSteps } from '../pipelines/engine.js';

export const PROFILE_FILE_NAME = 'profile.yaml';
/** Kebab-case, like agent and workflow names: a profile id is a folder name, a URL part and a header value. */
/** The longest profile id: kebab-case, starting with a letter, 2 to this many characters. */
export const PROFILE_ID_MAX_LENGTH = 40;
export const PROFILE_ID_PATTERN = new RegExp(`^[a-z][a-z0-9-]{1,${PROFILE_ID_MAX_LENGTH - 1}}$`);
/** The largest `profile.yaml` read (`PIPELINE_MAX_MANIFEST_BYTES`). */
const MAX_MANIFEST_BYTES = envInt('PIPELINE_MAX_MANIFEST_BYTES', 64 * 1024);
/** How many profiles may extend one another in a chain (`PIPELINE_MAX_EXTENDS_DEPTH`). */
const MAX_EXTENDS_DEPTH = envInt('PIPELINE_MAX_EXTENDS_DEPTH', 5);

export const PresetSchema = z.strictObject({
  title: z.string().trim().min(1),
  description: z.string(),
  requestedBy: z.string().optional(),
  targetDirectory: z.string().optional(),
  isHighImpact: z.boolean(),
  allocatedBudgetUsd: z.number().optional(),
});

const Identifier = z.string().regex(/^[A-Za-z][A-Za-z0-9]*$/, 'must be a camelCase identifier');

export const ProfileGovernanceSchema = z.strictObject({
  mode: z.enum(['dual', 'autonomous']).default('dual'),
  approverRole: z.string().default('reviewer'),
  approvalLabel: z.string().default('Human Reviewer'),
});

export type ProfileGovernance = z.infer<typeof ProfileGovernanceSchema>;

/** What a `profile.yaml` may contain. Everything but the id is optional here: a child inherits what it leaves out. */
export const RawManifestSchema = z.strictObject({
  version: z.literal(1).optional(),
  id: z.string().regex(PROFILE_ID_PATTERN, 'must be kebab-case (2-40 chars, starting with a letter)'),
  name: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  extends: z.string().regex(PROFILE_ID_PATTERN).optional(),
  /** Alias, in the node pack's `workflows:`, of the workflow that runs an initiative end to end. */
  workflow: z.string().min(1).optional(),
  /** The node pack (`nodes/<pack>.yaml`) and the host it names. */
  pack: z.string().min(1).optional(),
  /** Governance preferences: mode (dual vs autonomous), approver role, and UI label. */
  governance: ProfileGovernanceSchema.optional(),
  /**
   * Whether the team needs a human to sign off before it changes files. `required` (the default) makes the workflow keep a
   * human approval step; `none` declares a team that works without one, which is a choice the profile states openly. Inherited.
   */
  humanApproval: z.enum(['required', 'none']).optional(),
  /** Configurable reviewer identity/role: 'admin' | 'reviewer' | 'owner' or custom string. */
  approverRole: z.enum(['admin', 'reviewer', 'owner']).or(z.string()).optional(),
  /** Configurable approval label for the UI/notifications. */
  approvalLabel: z.string().optional(),
  /** Prefix of the settings `<envPrefix>_ALLOWED_ROOTS` and `<envPrefix>_SERVER_PORT`. Defaults to the id, upper-cased; never inherited. */
  envPrefix: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/).optional(),
  schema: z
    .strictObject({
      /** Design system a UX/UI deliverable names when the designer does not pick one. */
      designSystemPreset: z.string().min(1).optional(),
      /** Fields of a run's audit record besides `executedAt` (for example the executives who signed off). */
      auditFields: z.array(Identifier).optional(),
    })
    .optional(),
  /** A JSON file in the profile folder, or the presets themselves. */
  presets: z.union([z.string().min(1), z.array(PresetSchema)]).optional(),
  ui: z.strictObject({ icon: z.string().optional(), color: z.string().optional() }).optional(),
});
export type RawProfileManifest = z.infer<typeof RawManifestSchema>;

/** A manifest after `extends` was applied: every field the application needs is present. */
export interface ProfileManifest {
  id: string;
  name: string;
  description?: string;
  extends?: string;
  workflow: string;
  pack: string;
  /** See `RawManifestSchema.humanApproval`. */
  humanApproval: 'required' | 'none';
  /** Role of the required human reviewer (e.g. 'admin' | 'reviewer' | 'owner'). */
  approverRole?: 'admin' | 'reviewer' | 'owner' | string;
  /** Label of the required human reviewer/approval. */
  approvalLabel?: string;
  /** Dynamic governance configuration */
  governance: {
    mode: 'dual' | 'autonomous';
    approverRole: string;
    approvalLabel: string;
  };
  envPrefix: string;
  schema: { designSystemPreset: string; auditFields: string[] };
  /** The one-click tasks the catalog offers, read from the manifest or the JSON file it names. */
  presets: CatalogPreset[];
  ui?: { icon?: string; color?: string };
}

export interface ProfileSource {
  id: string;
  dir: string;
  /** Built-in profiles ship with the code and are never edited in place. */
  builtin: boolean;
}

export interface ProfileProblem {
  dir: string;
  error: string;
}

export interface ProfileCatalog {
  profiles: Map<string, ProfileSource>;
  problems: ProfileProblem[];
}

/** Where the built-in profiles live: `profiles/` beside `core/` (`src/profiles` in dev, `dist/profiles` after the build). */
export const BUILTIN_PROFILES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'profiles');

/** The repository root: two folders above the built-in profiles (`src/profiles` and `dist/profiles` both sit one level below `src`/`dist`). */
export const REPO_ROOT = resolve(BUILTIN_PROFILES_DIR, '..', '..');

/**
 * The built-in profile that proposes improvements to other profiles' agents (`src/core/improvement`). It sits apart from the
 * other built-in ones because it is off unless asked for: `PIPELINE_SELF_IMPROVEMENT=1` adds it to what is discovered and
 * turns on the proposal API.
 */
export const SELF_IMPROVEMENT_PROFILES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'improvement', 'profiles');

export function selfImprovementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(env.PIPELINE_SELF_IMPROVEMENT?.trim() ?? '');
}

/** Where profiles created at runtime live. `PIPELINE_PROFILES_DIR` overrides the default, `profiles/` at the repository root. */
export function userProfilesDir(): string {
  return resolve(process.env.PIPELINE_PROFILES_DIR || join(REPO_ROOT, 'profiles'));
}

const isDirectory = (path: string): boolean => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The built-in profiles in the order they are listed. The first is the default the server answers with, so the engineering team
 * stays first now that the assistant is built in too and would sort ahead of it; any other built-in follows alphabetically.
 */
const BUILTIN_ORDER = ['godlion', 'serafort', 'assistant'];

const childFolders = (dir: string, preferred: readonly string[] = []): string[] => {
  if (!isDirectory(dir)) return [];
  const rank = (name: string) => (preferred.includes(name) ? preferred.indexOf(name) : preferred.length);
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !entry.name.startsWith('_'))
    .map((entry) => entry.name)
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
};

/** Reads and validates one `profile.yaml` (size-bounded; a YAML alias bomb is refused by the parser's alias limit). */
export function readRawManifest(dir: string): RawProfileManifest {
  const file = join(dir, PROFILE_FILE_NAME);
  if (!existsSync(file)) throw new Error(`${dir} has no ${PROFILE_FILE_NAME}`);
  const size = statSync(file).size;
  if (size > MAX_MANIFEST_BYTES) throw new Error(`${file} is ${size} bytes; the limit is ${MAX_MANIFEST_BYTES}`);
  let doc: unknown;
  try {
    doc = parse(readFileSync(file, 'utf8'), { maxAliasCount: 20 });
  } catch (err) {
    throw new Error(`${file} is not valid YAML: ${(err as Error).message}`);
  }
  const parsed = RawManifestSchema.safeParse(doc ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new Error(`${file}: ${issues}`);
  }
  if (basename(dir) !== parsed.data.id) {
    throw new Error(`${file}: id "${parsed.data.id}" must match the folder name "${basename(dir)}"`);
  }
  return parsed.data;
}

/** Where profiles are looked for when nothing says otherwise: the built-in ones, the improver when switched on, then the user's. */
export function defaultProfileRoots(env: NodeJS.ProcessEnv = process.env): Array<{ dir: string; builtin: boolean }> {
  return [
    { dir: BUILTIN_PROFILES_DIR, builtin: true },
    ...(selfImprovementEnabled(env) ? [{ dir: SELF_IMPROVEMENT_PROFILES_DIR, builtin: true }] : []),
    { dir: userProfilesDir(), builtin: false },
  ];
}

/**
 * Finds every profile: the built-in ones first, then the user's. A user profile cannot reuse a built-in id, and a
 * folder whose manifest is broken is listed in `problems` instead of stopping the others.
 */
export function discoverProfiles(
  roots: ReadonlyArray<{ dir: string; builtin: boolean }> = defaultProfileRoots()
): ProfileCatalog {
  const profiles = new Map<string, ProfileSource>();
  const problems: ProfileProblem[] = [];
  for (const root of roots) {
    for (const name of childFolders(root.dir, root.builtin ? BUILTIN_ORDER : [])) {
      const dir = join(root.dir, name);
      if (!existsSync(join(dir, PROFILE_FILE_NAME))) continue;
      try {
        const manifest = readRawManifest(dir);
        if (profiles.has(manifest.id)) throw new Error(`profile id "${manifest.id}" is already taken by ${profiles.get(manifest.id)!.dir}`);
        profiles.set(manifest.id, { id: manifest.id, dir, builtin: root.builtin });
      } catch (err) {
        problems.push({ dir, error: (err as Error).message });
      }
    }
  }
  return { profiles, problems };
}

/** The profile and the profiles it extends, parent first. Throws on an unknown parent, a cycle or a chain too deep. */
export function profileChain(id: string, profiles: ReadonlyMap<string, ProfileSource>): ProfileSource[] {
  const chain: ProfileSource[] = [];
  const seen = new Set<string>();
  let current: string | undefined = id;
  while (current) {
    if (seen.has(current)) throw new Error(`Profile "${id}": extends forms a cycle (${[...seen, current].join(' -> ')})`);
    if (seen.size >= MAX_EXTENDS_DEPTH) throw new Error(`Profile "${id}": extends chain is deeper than ${MAX_EXTENDS_DEPTH}`);
    const source = profiles.get(current);
    if (!source) {
      throw new Error(
        current === id
          ? `Unknown profile "${id}". Available: ${[...profiles.keys()].join(', ')}`
          : `Profile "${id}" extends "${current}", which does not exist. Available: ${[...profiles.keys()].join(', ')}`
      );
    }
    seen.add(current);
    chain.unshift(source);
    current = readRawManifest(source.dir).extends;
  }
  return chain;
}

/** Applies `extends`: fields the child sets win, `schema` is merged field by field. Throws when something required is missing. */
export function resolveManifest(chain: readonly ProfileSource[]): ProfileManifest {
  const merged: RawProfileManifest = { id: chain[chain.length - 1].id };
  let presetsDir = chain[chain.length - 1].dir;
  for (const source of chain) {
    const raw = readRawManifest(source.dir);
    // `envPrefix` names the settings that say which folders a run may touch, so it is never inherited: a profile that
    // extends another must not silently share that one's allowed roots or port.
    const { schema, presets, envPrefix, ...rest } = raw;
    if (source === chain[chain.length - 1]) merged.envPrefix = envPrefix;
    Object.assign(merged, Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== undefined)));
    merged.schema = { ...merged.schema, ...schema };
    if (presets !== undefined) {
      merged.presets = presets;
      presetsDir = source.dir;
    }
  }
  const id = merged.id;
  if (!merged.workflow) throw new Error(`Profile "${id}" names no "workflow" (and nothing it extends does)`);
  if (!merged.schema?.designSystemPreset) throw new Error(`Profile "${id}" names no "schema.designSystemPreset" (and nothing it extends does)`);
  const presets = typeof merged.presets === 'string' ? readPresetsFile(join(presetsDir, merged.presets)) : (merged.presets ?? []);

  const govMode = merged.governance?.mode ?? (merged.humanApproval === 'none' ? 'autonomous' : 'dual');
  const govRole =
    merged.governance?.approverRole ??
    merged.approverRole ??
    'reviewer';
  const govLabel =
    merged.governance?.approvalLabel ??
    merged.approvalLabel ??
    (govRole ? `${govRole.charAt(0).toUpperCase() + govRole.slice(1)} Approval` : 'Human Approval');

  const governance: ProfileGovernance = {
    mode: govMode,
    approverRole: govRole,
    approvalLabel: govLabel,
  };
  const humanApproval: 'required' | 'none' = govMode === 'autonomous' ? 'none' : 'required';
  const approverRole = govRole;

  return {
    id,
    name: merged.name ?? id,
    description: merged.description,
    extends: chain.length > 1 ? chain[chain.length - 2].id : undefined,
    workflow: merged.workflow,
    pack: merged.pack ?? 'app',
    humanApproval,
    approverRole,
    approvalLabel: govLabel,
    governance,
    envPrefix: merged.envPrefix ?? id.toUpperCase().replace(/-/g, '_'),
    schema: { designSystemPreset: merged.schema.designSystemPreset, auditFields: merged.schema.auditFields ?? [] },
    presets,
    ui: merged.ui,
  };
}

/** A broken or missing file offers no presets rather than breaking the whole catalog. */
export function readPresetsFile(file: string): CatalogPreset[] {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((entry) => {
      const parsed = PresetSchema.safeParse(entry);
      return parsed.success ? [parsed.data] : [];
    });
  } catch {
    return [];
  }
}

const tempTrees = new Set<string>();
let cleanupRegistered = false;

const removeTree = (dir: string) => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort: the OS clears the temp folder eventually
  }
};

const TEMP_TREE_PREFIX = 'pipeline-profile-';
/** How old an abandoned merged copy of a profile must be before it is removed (`PIPELINE_STALE_TREE_TTL_MS`). */
const STALE_TREE_MS = envInt('PIPELINE_STALE_TREE_TTL_MS', 24 * 60 * 60 * 1000);
let swept = false;

/** Where merged copies go: `PIPELINE_TMP_DIR` when set (tests), else the OS temp folder. */
const tempRoot = (): string => process.env.PIPELINE_TMP_DIR || tmpdir();

/**
 * Removes merged copies a process left behind (the exit hook does not run when a process is killed, which is how a dev
 * server restarts). Only copies untouched for a day go, so a server that is running now keeps its own.
 */
function sweepStaleTrees(root: string): void {
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(TEMP_TREE_PREFIX)) continue;
      const full = join(root, entry.name);
      if (Date.now() - statSync(full).mtimeMs > STALE_TREE_MS) removeTree(full);
    }
  } catch {
    // Best effort
  }
}

/** A folder removed when the process exits (or earlier, by `dispose`), for the merged view of a profile that extends another. */
function makeTempTree(id: string): string {
  const root = tempRoot();
  mkdirSync(root, { recursive: true });
  if (!swept) {
    swept = true;
    sweepStaleTrees(root);
  }
  const dir = mkdtempSync(join(root, `${TEMP_TREE_PREFIX}${id}-`));
  tempTrees.add(dir);
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    process.on('exit', () => tempTrees.forEach(removeTree));
  }
  return dir;
}

const ASSET_FOLDERS = ['agents', 'workflows', 'nodes'] as const;
/** Folders a profile may leave out. A merged copy always has them, empty when no profile of the chain holds one. */
const OPTIONAL_FOLDERS = ['personas'] as const;

/**
 * The definition folders for a profile chain. A profile that extends nothing uses its own folders in place; one that
 * does gets a merged copy (parents first, so the child's files replace inherited ones).
 */
export function assetsFor(
  chain: readonly ProfileSource[],
  overrides?: Readonly<Record<string, string>>
): { assets: AppAssets; dispose: () => void } {
  const own = chain[chain.length - 1];
  if (chain.length === 1 && !overrides) {
    for (const folder of ASSET_FOLDERS) {
      if (!isDirectory(join(own.dir, folder))) throw new Error(`Profile "${own.id}" has no "${folder}" folder in ${own.dir}`);
    }
    return {
      assets: {
        AGENTS_DIR: join(own.dir, 'agents'),
        WORKFLOWS_DIR: join(own.dir, 'workflows'),
        NODE_PACKS_DIR: join(own.dir, 'nodes'),
        ...(isDirectory(join(own.dir, 'personas')) && { PERSONAS_DIR: join(own.dir, 'personas') }),
      },
      dispose: () => {},
    };
  }
  const merged = makeTempTree(own.id);
  try {
    for (const folder of [...ASSET_FOLDERS, ...OPTIONAL_FOLDERS]) {
      mkdirSync(join(merged, folder), { recursive: true });
      for (const source of chain) {
        const from = join(source.dir, folder);
        if (isDirectory(from)) cpSync(from, join(merged, folder), { recursive: true, force: true });
      }
    }
    // Content that is not saved (yet) goes over the copy, so a trial build sees it and the profile on disk does not
    for (const [file, content] of Object.entries(overrides ?? {})) {
      const target = join(merged, ...file.split('/'));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content, 'utf8');
    }
  } catch (err) {
    tempTrees.delete(merged);
    removeTree(merged);
    throw err;
  }
  return {
    assets: { AGENTS_DIR: join(merged, 'agents'), WORKFLOWS_DIR: join(merged, 'workflows'), NODE_PACKS_DIR: join(merged, 'nodes'), PERSONAS_DIR: join(merged, 'personas') },
    dispose: () => {
      tempTrees.delete(merged);
      removeTree(merged);
    },
  };
}

/** How many files of a profile are looked at to tell whether it changed (`PIPELINE_MAX_FINGERPRINT_FILES`). */
const MAX_FINGERPRINT_FILES = envInt('PIPELINE_MAX_FINGERPRINT_FILES', 5000);

/**
 * A short hash of every file a profile chain is made of (path, size, modification time). It changes when a definition is
 * edited, added or removed, so a server can tell that the profile it loaded is out of date without watching the disk.
 */
export function profileFingerprint(chain: readonly ProfileSource[]): string {
  const hash = createHash('sha1');
  let files = 0;
  const walk = (root: string, dir: string, depth: number) => {
    if (depth > 6) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(root, full, depth + 1);
      } else if (entry.isFile()) {
        if (++files > MAX_FINGERPRINT_FILES) throw new Error(`Profile has more than ${MAX_FINGERPRINT_FILES} files`);
        const stat = statSync(full);
        hash.update(`${full.slice(root.length)}:${stat.size}:${stat.mtimeMs};`);
      }
    }
  };
  for (const source of chain) {
    hash.update(`${source.id}|`);
    try {
      walk(source.dir, source.dir, 0);
    } catch {
      hash.update('unreadable|');
    }
  }
  return hash.digest('hex').slice(0, 16);
}

export interface LoadedProfile {
  manifest: ProfileManifest;
  source: ProfileSource;
  /** Every profile of the `extends` chain, parent first, this one last. */
  chain: ProfileSource[];
  assets: AppAssets;
  /** Removes the merged copy made for a profile that extends another. Call it when the application built from this is dropped. */
  dispose: () => void;
}

/** Resolves a profile to its manifest and definition folders, without building anything. */
export function loadProfile(
  id: string,
  profiles: ReadonlyMap<string, ProfileSource> = discoverProfiles().profiles,
  /** Proposed content of files of the profile (`agents/x.md`, `workflows/y/pipeline.yaml`, ...), used in place of what is on disk. Nothing is saved. */
  overrides?: Readonly<Record<string, string>>
): LoadedProfile {
  const chain = profileChain(id, profiles);
  const manifest = resolveManifest(chain);
  const { assets, dispose } = assetsFor(chain, overrides);
  return { manifest, source: chain[chain.length - 1], chain, assets, dispose };
}

/**
 * Builds the running application for a profile. Every name the definitions use is checked here (agents, tools,
 * workflow stages, routing, node pack), so a profile with a typo fails on load, not on its first run.
 */
export function createProfileApplication<I extends InitiativeLike = any, R extends RunReport = any, P extends RunPlanSummary = any>(
  profile: LoadedProfile
): Application<I, R, P> {
  const { manifest, source, assets } = profile;
  return createApplication<I, R, P>({
    id: manifest.id,
    name: manifest.name,
    envPrefix: manifest.envPrefix,
    assets,
    initiativeSchema: InitiativeSchema as unknown as z.ZodType<I>,
    workflow: manifest.workflow,
    pack: manifest.pack,
    presets: () => manifest.presets,
    domain: { designSystemPreset: manifest.schema.designSystemPreset, auditFields: auditShape(manifest.schema.auditFields) },
    profile: {
      description: manifest.description,
      extends: manifest.extends,
      builtin: source.builtin,
      ui: manifest.ui,
      humanApproval: manifest.humanApproval,
      approverRole: manifest.approverRole,
      governance: manifest.governance,
    },
  });
}

/**
 * Tools that change files, run code that can, or change things in outside services (`mcp_act`: drafts, invitations, sends).
 * An agent holding one can alter the workspace it is pointed at, or the owner's accounts.
 */
export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(['write_workspace_file', 'write_file', 'run_claude_code', 'run_claude_code_engineer', 'mcp_act', 'home_act']);

/**
 * Rules a profile made by a user must keep, checked when it loads: a workflow whose stages can change files (the
 * `implement` action, or an agent holding a write tool) must contain a human approval step. Without the rule a workflow
 * edited in the UI could let an agent write to a codebase with nobody's sign-off. A profile may instead declare
 * `humanApproval: none` (or `governance: { mode: autonomous }`), saying openly that its team works without a checkpoint;
 * that setting is inherited, so a profile based on such a team is not asked for a gate, while one based
 * on a team that has a gate cannot lose it by editing the workflow. Built-in profiles are reviewed code, so they are not checked.
 * Returns what is wrong, empty when the profile complies.
 */
export function checkProfilePolicy(app: Application<any, any, any>): string[] {
  const problems: string[] = [];
  if (app.profile.humanApproval === 'none' || app.profile.governance?.mode === 'autonomous') return problems;
  for (const workflow of app.listWorkflows()) {
    const writers: string[] = [];
    for (const stage of workflow.stages.values()) {
      const tools = stage.agent ? ((app.agents.get(stage.agent)?.tools ?? []) as Array<{ name?: string }>).map((t) => t.name ?? '') : [];
      if (stage.action === 'implement' || tools.some((t) => WRITE_TOOL_NAMES.has(t))) writers.push(stage.id);
    }
    const hasApproval = collectSteps(workflow.spec.flow ?? []).some((step) => step.kind === 'approval');
    if (writers.length > 0 && !hasApproval) {
      problems.push(
        `Workflow "${workflow.id}" can change files (stage${writers.length > 1 ? 's' : ''} ${writers.join(', ')}) but has no human approval step. Add an "approval" step before those stages, or set \`humanApproval: none\` in the profile if this team is meant to work without one.`
      );
    }
  }
  return problems;
}

function auditShape(fields: readonly string[]): z.ZodRawShape {
  return Object.fromEntries(fields.map((field) => [field, z.string()]));
}
