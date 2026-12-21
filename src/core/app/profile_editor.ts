/**
 * Disk operations behind the Profile Studio: create (by extending or copying another profile), delete, save the manifest,
 * and list, read, save and delete the definition files of a profile. Everything here acts on a profile's own folder;
 * whether a profile may be edited at all (built-ins may not) is decided by the caller.
 *
 * What may be written is an allowlist of file shapes (`agents/<name>.md`, `personas/<name>.yaml`, `workflows/<id>/pipeline.yaml`, its prompts,
 * `nodes/<name>.yaml`, `presets.json`), not "anything under the folder". A path is matched against those shapes first and
 * then checked again by the workspace sandbox validator (traversal, symlinks, stream names), and files are bounded in
 * size and number, so a request cannot reach outside the profile or fill the disk.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, rmdirSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';
import { stringify } from 'yaml';
import { validateWorkspacePath } from '../tools/pathSecurity.js';
import {
  PROFILE_FILE_NAME,
  PROFILE_ID_PATTERN,
  RawManifestSchema,
  profileChain,
  readRawManifest,
  resolveManifest,
  type ProfileSource,
  type RawProfileManifest,
} from './profile.js';

/** An edit the request may not make, with the HTTP status the server answers it with. */
export class ProfileEditError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'ProfileEditError';
  }
}

export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_FILES_PER_PROFILE = 200;

export type ProfileFileKind = 'agent' | 'persona' | 'workflow' | 'prompt' | 'nodes' | 'presets';

const NAME = '_?[a-z][a-z0-9-]{0,39}';
const WORKFLOW_ID = '_?[a-z][a-z0-9_-]{0,39}';
const PROMPT_NAME = '_?[a-z][a-z0-9_-]{0,59}';
const SHAPES: Array<[ProfileFileKind, RegExp]> = [
  ['agent', new RegExp(`^agents/${NAME}\\.md$`)],
  ['persona', new RegExp(`^personas/${NAME}\\.yaml$`)],
  ['workflow', new RegExp(`^workflows/${WORKFLOW_ID}/pipeline\\.yaml$`)],
  ['prompt', new RegExp(`^workflows/${WORKFLOW_ID}/prompts/${PROMPT_NAME}\\.md$`)],
  ['nodes', new RegExp(`^nodes/${NAME}\\.yaml$`)],
  ['presets', /^presets\.json$/],
];

/** What kind of definition file a profile-relative path is, or null when it is not one a profile may hold. */
export function classifyProfileFile(path: string): ProfileFileKind | null {
  return SHAPES.find(([, shape]) => shape.test(path))?.[0] ?? null;
}

/** The path as a profile-relative posix path, or a `ProfileEditError` (400) saying why it is not acceptable. */
export function assertProfileFilePath(path: unknown): string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 200) throw new ProfileEditError(400, 'A file path is required');
  if (path.includes('\0') || path.includes('\\') || path.startsWith('/') || path.split('/').some((part) => part === '' || part === '.' || part === '..')) {
    throw new ProfileEditError(400, `"${path.slice(0, 80)}" is not a profile file path`);
  }
  if (!classifyProfileFile(path)) {
    throw new ProfileEditError(400, `"${path}" is not a file a profile may hold (agents/<name>.md, personas/<name>.yaml, workflows/<id>/pipeline.yaml, workflows/<id>/prompts/<name>.md, nodes/<name>.yaml, presets.json)`);
  }
  return path;
}

/** The file on disk for a checked path, through the sandbox validator (traversal, symlinks, stream names). */
function onDisk(source: ProfileSource, path: string): string {
  try {
    return validateWorkspacePath(source.dir, path, { checkAncestors: true });
  } catch (err) {
    throw new ProfileEditError(400, (err as Error).message);
  }
}

export function assertProfileFileContent(content: unknown): string {
  if (typeof content !== 'string') throw new ProfileEditError(400, 'File content must be text');
  if (content.includes('\0')) throw new ProfileEditError(400, 'File content must be text (it contains a null byte)');
  if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw new ProfileEditError(413, `A file may be at most ${MAX_FILE_BYTES / 1024} KB`);
  return content;
}

const isFile = (path: string): boolean => {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
};

/** Every file of the allowed shapes directly in one profile folder (symlinks and anything else are ignored), as posix paths. */
function ownFilesOf(dir: string): string[] {
  const found: string[] = [];
  const subfolders = (base: string): string[] =>
    existsSync(base) ? readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
  const files = (base: string): string[] =>
    existsSync(base) ? readdirSync(base, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name) : [];

  for (const name of files(join(dir, 'agents'))) found.push(`agents/${name}`);
  for (const name of files(join(dir, 'personas'))) found.push(`personas/${name}`);
  for (const id of subfolders(join(dir, 'workflows'))) {
    found.push(`workflows/${id}/pipeline.yaml`);
    for (const name of files(join(dir, 'workflows', id, 'prompts'))) found.push(`workflows/${id}/prompts/${name}`);
  }
  for (const name of files(join(dir, 'nodes'))) found.push(`nodes/${name}`);
  found.push('presets.json');
  return found.filter((path) => classifyProfileFile(path) && isFile(join(dir, ...path.split('/'))));
}

export interface ProfileFileEntry {
  path: string;
  kind: ProfileFileKind;
  size: number;
  /** The profile whose copy of the file the profile uses. */
  source: string;
  /** True when the file is in this profile's own folder (as opposed to inherited through `extends`). */
  own: boolean;
  /** For an own file that replaces an inherited one: the profile whose file it replaces. */
  overrides?: string;
}

/** Every definition file the profile uses, the profile's own copy winning over an inherited one. Sorted by path. */
export function listProfileFiles(chain: readonly ProfileSource[]): ProfileFileEntry[] {
  const ownId = chain[chain.length - 1].id;
  const entries = new Map<string, ProfileFileEntry>();
  for (const source of chain) {
    for (const path of ownFilesOf(source.dir)) {
      const previous = entries.get(path);
      entries.set(path, {
        path,
        kind: classifyProfileFile(path)!,
        size: statSync(join(source.dir, ...path.split('/'))).size,
        source: source.id,
        own: source.id === ownId,
        ...(previous && source.id === ownId && { overrides: previous.source }),
      });
    }
  }
  return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** The content the profile uses for a file, and whose it is. Throws 404 when the profile has no such file. */
export function readProfileFile(chain: readonly ProfileSource[], rawPath: unknown): { path: string; content: string; source: string; own: boolean } {
  const path = assertProfileFilePath(rawPath);
  const ownId = chain[chain.length - 1].id;
  for (let i = chain.length - 1; i >= 0; i--) {
    const full = join(chain[i].dir, ...path.split('/'));
    if (!isFile(full)) continue;
    const real = onDisk(chain[i], path);
    return { path, content: readFileSync(real, 'utf8'), source: chain[i].id, own: chain[i].id === ownId };
  }
  throw new ProfileEditError(404, `Profile "${ownId}" has no file ${path}`);
}

/** Atomic write: a reader (the file fingerprint, a reload) never sees half a file. */
function writeAtomic(target: string, content: string): void {
  mkdirSync(dirname(target), { recursive: true });
  const temp = join(dirname(target), `.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(temp, content, 'utf8');
    renameSync(temp, target);
  } catch (err) {
    rmSync(temp, { force: true });
    throw err;
  }
}

/** Saves a file in the profile's own folder (an inherited file is overridden, not changed). */
export function writeProfileFile(own: ProfileSource, rawPath: unknown, rawContent: unknown): { path: string; created: boolean } {
  const path = assertProfileFilePath(rawPath);
  const content = assertProfileFileContent(rawContent);
  const target = onDisk(own, path);
  const exists = isFile(target);
  if (!exists && ownFilesOf(own.dir).length >= MAX_FILES_PER_PROFILE) {
    throw new ProfileEditError(409, `A profile may hold at most ${MAX_FILES_PER_PROFILE} files`);
  }
  writeAtomic(target, content);
  return { path, created: !exists };
}

/**
 * Removes a file from the profile's own folder: a file the profile added is gone, an override reverts to the inherited
 * file. Removing a workflow's `pipeline.yaml` removes the whole own workflow folder (its prompts belong to it).
 */
export function deleteProfileFile(own: ProfileSource, rawPath: unknown): { path: string; removed: string[] } {
  const path = assertProfileFilePath(rawPath);
  const target = onDisk(own, path);
  if (!isFile(target)) throw new ProfileEditError(404, `Profile "${own.id}" has no file of its own at ${path} (inherited files are reverted by deleting the override, and cannot be removed)`);

  if (classifyProfileFile(path) === 'workflow') {
    const folder = dirname(target);
    const removed = ownFilesOf(own.dir).filter((p) => p.startsWith(`${dirname(path)}/`));
    rmSync(folder, { recursive: true, force: true });
    return { path, removed };
  }
  unlinkSync(target);
  // A prompts folder left empty goes with its last file
  const parent = dirname(target);
  if (classifyProfileFile(path) === 'prompt' && readdirSync(parent).length === 0) rmdirSync(parent);
  return { path, removed: [path] };
}

// ---- manifests ----

const MANIFEST_HEADER = '# Profile manifest (src/core/app/profile.ts). Saved by the Profile Studio; comments are not kept when it saves.\n';

/** A manifest as YAML, with `version` first and the fields a person reads first after it. */
export function formatManifest(manifest: RawProfileManifest): string {
  const { version, id, name, description, extends: parent, workflow, pack, governance, humanApproval, approverRole, approvalLabel, envPrefix, schema, presets, ui } = manifest;
  const ordered = Object.fromEntries(
    Object.entries({
      version: version ?? 1,
      id,
      name,
      description,
      extends: parent,
      workflow,
      governance,
      humanApproval,
      approverRole,
      pack,
      envPrefix,
      schema,
      presets,
      ui,
    }).filter(([, v]) => v !== undefined)
  );
  return MANIFEST_HEADER + stringify(ordered, { lineWidth: 0 });
}

/** Validates and saves a profile's manifest. The id cannot change; `extends` may, and is checked when the profile is validated. */
export function writeProfileManifest(own: ProfileSource, raw: unknown): RawProfileManifest {
  const parsed = RawManifestSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProfileEditError(400, `Invalid manifest: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);
  }
  const manifest = parsed.data;
  if (manifest.id !== own.id) throw new ProfileEditError(400, `A profile's id cannot be changed (it is "${own.id}")`);
  if (manifest.extends === own.id) throw new ProfileEditError(400, 'A profile cannot extend itself');
  const text = formatManifest(manifest);
  assertProfileFileContent(text);
  writeAtomic(join(own.dir, PROFILE_FILE_NAME), text);
  return manifest;
}

// ---- create and delete ----

export interface CreateProfileInput {
  id: unknown;
  name: unknown;
  description?: unknown;
  /** The profile to start from. */
  from: unknown;
  /**
   * `extend`: the new profile inherits from `from` and holds only what it changes. `copy`: it gets its own copy of
   * everything `from` resolves to and no longer follows it.
   */
  mode?: unknown;
}

/** Makes a new profile folder under `userRoot`. All of it appears at once (it is built aside and renamed into place). */
export function createProfile(userRoot: string, profiles: ReadonlyMap<string, ProfileSource>, input: CreateProfileInput): string {
  const id = input.id;
  if (typeof id !== 'string' || !PROFILE_ID_PATTERN.test(id)) {
    throw new ProfileEditError(400, 'A profile id is kebab-case: lowercase letters, digits and dashes, 2-40 characters, starting with a letter');
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80) throw new ProfileEditError(400, 'A profile needs a name of at most 80 characters');
  const description = typeof input.description === 'string' && input.description.trim() ? input.description.trim().slice(0, 500) : undefined;
  const mode = input.mode === undefined ? 'extend' : input.mode;
  if (mode !== 'extend' && mode !== 'copy') throw new ProfileEditError(400, 'mode is "extend" or "copy"');
  if (typeof input.from !== 'string' || !profiles.has(input.from)) {
    throw new ProfileEditError(404, `Unknown profile "${String(input.from)}" to start from. Available: ${[...profiles.keys()].join(', ')}`);
  }
  if (profiles.has(id)) throw new ProfileEditError(409, `A profile "${id}" already exists`);

  const finalDir = join(userRoot, id);
  if (existsSync(finalDir)) throw new ProfileEditError(409, `${finalDir} already exists`);
  mkdirSync(userRoot, { recursive: true });
  const staging = join(userRoot, `.creating-${id}-${randomBytes(4).toString('hex')}`);
  mkdirSync(staging);
  try {
    const chain = profileChain(input.from, profiles);
    let manifest: RawProfileManifest;
    if (mode === 'extend') {
      manifest = { version: 1, id, name, description, extends: input.from };
    } else {
      const resolved = resolveManifest(chain);
      manifest = {
        version: 1,
        id,
        name,
        description: description ?? resolved.description,
        workflow: resolved.workflow,
        // A copy no longer follows what it came from, so it states the setting itself (a team with no gate stays one with no gate)
        ...(resolved.governance && { governance: resolved.governance }),
        ...(resolved.humanApproval !== 'required' && { humanApproval: resolved.humanApproval }),
        ...(resolved.approverRole && { approverRole: resolved.approverRole }),
        ...(resolved.pack !== 'app' && { pack: resolved.pack }),
        schema: { designSystemPreset: resolved.schema.designSystemPreset, ...(resolved.schema.auditFields.length > 0 && { auditFields: resolved.schema.auditFields }) },
        ...(resolved.presets.length > 0 && { presets: resolved.presets }),
        ...(resolved.ui && { ui: resolved.ui }),
      };
      for (const folder of ['agents', 'workflows', 'nodes', 'personas']) mkdirSync(join(staging, folder), { recursive: true });
      const chainById = new Map(chain.map((s) => [s.id, s]));
      for (const entry of listProfileFiles(chain)) {
        if (entry.kind === 'presets') continue; // the presets are inline in the new manifest
        const from = chainById.get(entry.source)!;
        writeAtomic(join(staging, ...entry.path.split('/')), readFileSync(join(from.dir, ...entry.path.split('/')), 'utf8'));
      }
    }
    writeAtomic(join(staging, PROFILE_FILE_NAME), formatManifest(manifest));
    renameSync(staging, finalDir);
    return finalDir;
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

/** True when `child` is a folder directly inside `parent`, by real path (so a link cannot stand in for it). */
function isDirectChildOf(parent: string, child: string): boolean {
  try {
    if (lstatSync(child).isSymbolicLink()) return false;
    return dirname(realpathSync(child)) === realpathSync(parent);
  } catch {
    return false;
  }
}

/** Deletes a user profile's folder. The caller has checked that nothing extends it. */
export function deleteProfileFolder(userRoot: string, source: ProfileSource): void {
  if (source.builtin) throw new ProfileEditError(403, `"${source.id}" is a built-in profile and cannot be deleted`);
  if (!isDirectChildOf(userRoot, source.dir)) throw new ProfileEditError(403, `"${source.id}" is not in the folder of user profiles, so it is not deleted from here`);
  if (resolve(source.dir).split(sep).length <= resolve(userRoot).split(sep).length) throw new ProfileEditError(403, 'Refusing to delete a folder that is not inside the profiles folder');
  rmSync(source.dir, { recursive: true, force: true });
}

/** The profiles (by id) whose own manifest names `id` in `extends`. */
export function dependentsOf(id: string, profiles: ReadonlyMap<string, ProfileSource>): string[] {
  const found: string[] = [];
  for (const [other, source] of profiles) {
    try {
      if (other !== id && readRawManifest(source.dir).extends === id) found.push(other);
    } catch {
      // A profile whose manifest cannot be read extends nothing we can tell
    }
  }
  return found;
}
