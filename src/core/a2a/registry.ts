/**
 * The capabilities registry: what each profile can be asked to do, kept in one file (`profiles/registry.yaml`) so the
 * assistant never hardcodes a list of profiles. Adding a profile (a legal one, say) means adding an entry here; no code changes.
 *
 * The registry file is read-only data. `loadRegistry` also checks it against the profiles on disk, because the file and the
 * folders drift: an entry for a profile that is gone, an agent that no longer exists, or a profile nobody registered. Those are
 * reported as `problems`; the entries that are fine stay usable, so one stale line cannot take routing down.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { defaultProfileRoots, discoverProfiles, profileChain, userProfilesDir, type ProfileSource } from '../app/profile.js';
import { A2ACapabilityTierSchema, DataClassificationSchema } from './types.js';

export const REGISTRY_FILE_NAME = 'registry.yaml';
const MAX_REGISTRY_BYTES = 256 * 1024;

/** Capability tags are lowercase words joined by dashes (`invoicing`, `tax-analysis`), so they compare reliably. */
const CapabilityTag = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'a capability is lowercase words joined by "-" (for example "tax-analysis")');

const SlaSchema = z.object({
  /** Observed run times beyond this many times `typical_seconds` mark the profile as degraded. Default 3. */
  degrade_factor: z.number().positive().default(3),
  /** Typical time to a result, seconds. The assistant uses it to decide whether to answer now or run in the background. */
  typical_seconds: z.number().positive(),
  /** Past this, the task is moved to the background and the owner is told it is taking a while. */
  max_seconds: z.number().positive(),
});

const AgentEntrySchema = z.object({
  name: z.string().min(1),
  capabilities: z.array(CapabilityTag).min(1),
});

const AttributeValue = z.union([z.string(), z.number(), z.boolean()]);

const AccessSchema = z.object({
  /** Roles of the requesting principal, any one of which is enough. Empty: any principal may ask. */
  required_roles: z.array(z.string().min(1)).default([]),
  /** Attributes the principal must have (ABAC): each key must be present with that value, or with any one of the values listed. */
  required_attributes: z.record(z.string(), z.union([AttributeValue, z.array(AttributeValue).min(1)])).default({}),
  /**
   * Roles whose holders may reach this profile when it is `sensitive` and has no human checkpoint of its own. Empty: nobody may, because
   * then nothing between the request and the change would be a person. Listing a role is the operator's decision to trust whoever holds it.
   */
  allow_ungated_roles: z.array(z.string().min(1)).default([]),
  /** Where the profile's data sits: the Context's classification may not be lower than this when it is raised from the task. */
  classification: DataClassificationSchema.default('internal'),
  /** Asking for this changes money, access or records: the check is stricter and the owner is told. */
  sensitive: z.boolean().default(false),
  /** Optional ceiling on the capability tier this profile may execute. */
  max_tier: A2ACapabilityTierSchema.optional(),
  /** Optional default capability tier required when a caller does not specify `requested_tier`. */
  required_tier: A2ACapabilityTierSchema.optional(),
});

export const RegistryEntrySchema = z.object({
  /** The profile id (the folder name). */
  id: z.string().min(1),
  /** Organizational department owning this profile for strict intra-department A2A routing. */
  department: CapabilityTag.optional(),
  summary: z.string().min(1),
  capabilities: z.array(CapabilityTag).min(1),
  /** Example requests, in the owner's words. They anchor the semantic router and its cache. */
  examples: z.array(z.string().min(1)).default([]),
  /** Agents that may also be called directly, bypassing the workflow, and what each is good at. */
  agents: z.array(AgentEntrySchema).default([]),
  /** The workflow a task runs through; defaults to the profile's own. */
  workflow: z.string().min(1).optional(),
  sla: SlaSchema.default(() => SlaSchema.parse({ typical_seconds: 120, max_seconds: 900 })),
  /** When present, a validated result of this profile may be reused for a very similar request (`cache.ts`). Absent: never cached. */
  cache: z.object({ ttl_seconds: z.number().positive() }).optional(),
  /** This profile may be asked to settle a disagreement between two others (`arbitration.ts`). */
  can_arbitrate: z.boolean().default(false),
  /** Where a task goes when this profile is unavailable (circuit open, or still failing after retries). It gets the same access checks. */
  fallback_to: z.string().min(1).optional(),
  access: AccessSchema.default(() => AccessSchema.parse({})),
});
export type RegistryEntry = z.infer<typeof RegistryEntrySchema>;

export interface RegistryProblem {
  /** The profile id the problem is about, or `(file)`. */
  id: string;
  error: string;
}

export class CapabilityRegistry {
  private readonly byId = new Map<string, RegistryEntry>();

  constructor(entries: readonly RegistryEntry[] = []) {
    for (const entry of entries) this.byId.set(entry.id, entry);
  }

  list(): RegistryEntry[] {
    return [...this.byId.values()];
  }

  get(id: string): RegistryEntry | undefined {
    return this.byId.get(id);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  /** The profiles that offer a capability, and the agents (profile + agent) that do. */
  findByCapability(capability: string): { profiles: RegistryEntry[]; agents: Array<{ profile: string; agent: string }> } {
    const tag = capability.trim().toLowerCase();
    const profiles = this.list().filter((e) => e.capabilities.includes(tag));
    const agents = this.list().flatMap((e) => e.agents.filter((a) => a.capabilities.includes(tag)).map((a) => ({ profile: e.id, agent: a.name })));
    return { profiles, agents };
  }

  /** Every capability tag on offer, sorted, for the router's prompt and for clarification questions. */
  capabilities(): string[] {
    return [...new Set(this.list().flatMap((e) => [...e.capabilities, ...e.agents.flatMap((a) => a.capabilities)]))].sort();
  }

  /** The registry as the router's model sees it: one block per profile, short enough to sit in a prompt. */
  describe(): string {
    return this.list()
      .map((e) => {
        const lines = [`- ${e.id}: ${e.summary}`, `  capabilities: ${e.capabilities.join(', ')}`];
        if (e.agents.length) lines.push(`  agents: ${e.agents.map((a) => `${a.name} (${a.capabilities.join(', ')})`).join('; ')}`);
        if (e.examples.length) lines.push(`  e.g.: ${e.examples.map((x) => `"${x}"`).join(' | ')}`);
        return lines.join('\n');
      })
      .join('\n');
  }
}

export interface LoadRegistryOptions {
  /** The registry file. Defaults to `PIPELINE_REGISTRY_FILE`, then `registry.yaml` next to the user's profiles. */
  file?: string;
  roots?: ReadonlyArray<{ dir: string; builtin: boolean }>;
  env?: NodeJS.ProcessEnv;
}

export interface LoadedRegistry {
  registry: CapabilityRegistry;
  problems: RegistryProblem[];
  file: string;
}

export function registryFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.PIPELINE_REGISTRY_FILE?.trim() || join(userProfilesDir(), REGISTRY_FILE_NAME);
}

/** Does the profile (or a profile it extends) have an agent file with this name? */
function hasAgent(source: ProfileSource, profiles: ReadonlyMap<string, ProfileSource>, agent: string): boolean {
  try {
    return profileChain(source.id, profiles).some((s) => existsSync(join(s.dir, 'agents', `${agent}.md`)));
  } catch {
    return false;
  }
}

/**
 * Reads the registry file and checks it against the profiles on disk. Never throws: a missing or unreadable file gives an empty
 * registry and a problem, a bad entry is dropped with a problem, and entries that name a missing agent keep working without it.
 */
export function loadRegistry(options: LoadRegistryOptions = {}): LoadedRegistry {
  const env = options.env ?? process.env;
  const file = options.file ?? registryFile(env);
  const problems: RegistryProblem[] = [];
  const fail = (error: string): LoadedRegistry => ({ registry: new CapabilityRegistry(), problems: [{ id: '(file)', error }, ...problems], file });

  if (!existsSync(file)) return fail(`${file} does not exist`);
  const size = statSync(file).size;
  if (size > MAX_REGISTRY_BYTES) return fail(`${file} is ${size} bytes; the limit is ${MAX_REGISTRY_BYTES}`);

  let doc: unknown;
  try {
    doc = parse(readFileSync(file, 'utf8'), { maxAliasCount: 20 });
  } catch (err) {
    return fail(`${file} is not valid YAML: ${(err as Error).message}`);
  }

  // The envelope is checked first, so one bad entry does not discard the others
  const envelope = z.object({ version: z.literal(1), ignore: z.array(z.string()).default([]), entries: z.array(z.unknown()) }).safeParse(doc);
  if (!envelope.success) return fail(`${file}: ${envelope.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`);

  const { profiles, problems: profileProblems } = discoverProfiles(options.roots ?? defaultProfileRoots(env));
  for (const problem of profileProblems) {
    const match = problem.error.match(/profile id "([^"]+)" is already taken/);
    if (match) {
      problems.push({ id: match[1], error: `profile-id collision in ${problem.dir}: ${problem.error}` });
    }
  }
  const entries: RegistryEntry[] = [];
  const seen = new Set<string>();

  envelope.data.entries.forEach((raw, index) => {
    const parsed = RegistryEntrySchema.safeParse(raw);
    const label = (raw as { id?: unknown } | null)?.id;
    const id = typeof label === 'string' ? label : `entries[${index}]`;
    if (!parsed.success) {
      problems.push({ id, error: parsed.error.issues.map((i) => `${i.path.join('.') || '(entry)'}: ${i.message}`).join('; ') });
      return;
    }
    const entry = parsed.data;
    if (seen.has(entry.id)) {
      problems.push({ id: entry.id, error: 'listed more than once; the first entry is used' });
      return;
    }
    seen.add(entry.id);
    const source = profiles.get(entry.id);
    if (!source) {
      problems.push({ id: entry.id, error: `no profile "${entry.id}" on disk; it cannot be routed to` });
      return;
    }
    const missing = entry.agents.filter((a) => !hasAgent(source, profiles, a.name)).map((a) => a.name);
    if (missing.length) {
      problems.push({ id: entry.id, error: `agents not found in the profile: ${missing.join(', ')}; they cannot be called directly` });
    }
    entries.push({ ...entry, agents: entry.agents.filter((a) => !missing.includes(a.name)) });
  });

  // A fallback must be another registered profile; otherwise it is dropped, and the entry simply has none
  const registered = new Set(entries.map((e) => e.id));
  for (const entry of entries) {
    if (entry.fallback_to && (entry.fallback_to === entry.id || !registered.has(entry.fallback_to))) {
      problems.push({ id: entry.id, error: `fallback_to "${entry.fallback_to}" is ${entry.fallback_to === entry.id ? 'the profile itself' : 'not a registered profile'}; ignored` });
      delete entry.fallback_to;
    }
  }

  // `ignore` lists profiles that are deliberately not routing targets (the assistant itself)
  const ignored = new Set(envelope.data.ignore);
  for (const id of profiles.keys()) {
    if (!seen.has(id) && !ignored.has(id)) problems.push({ id, error: 'has no registry entry; the assistant will not route to it' });
  }

  return { registry: new CapabilityRegistry(entries), problems, file };
}
