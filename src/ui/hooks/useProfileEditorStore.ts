import { create } from 'zustand';
import type { ProfileManifestView, ProfileMeta, ProfileValidation } from '../../core/server/app_directory.js';
import type { ProfileFileEntry, ProfileFileKind } from '../../core/app/profile_editor.js';
import { formatAgentDefinition } from '../../profiles/shared/agent_format.js';

/** A file as last loaded from, or saved to, the backend. */
export interface LoadedFile {
  content: string;
  /** The profile whose copy this is. */
  source: string;
  /** True when it is in the open profile's own folder. */
  own: boolean;
}

export type EditorStatus = 'idle' | 'loading' | 'saving' | 'checking';

interface ProfileEditorStore {
  /** What an agent form offers: tools and personas. Loaded once. */
  meta: ProfileMeta | null;
  /** The profile being edited, or null. */
  profileId: string | null;
  /** Built-in profiles are shown but not changed. */
  builtin: boolean;
  manifest: ProfileManifestView | null;
  files: ProfileFileEntry[];
  openPath: string | null;
  loaded: Record<string, LoadedFile>;
  /** Edits that are not saved, by file path. A path that is in no loaded file is a new file. */
  drafts: Record<string, string>;
  /** What the last check of the profile (with the drafts) found. Cleared by any edit. */
  validation: ProfileValidation | null;
  status: EditorStatus;
  error: string | null;
  notice: string | null;
  patch: (update: Partial<Omit<ProfileEditorStore, 'patch' | 'reset'>>) => void;
  reset: () => void;
}

const EMPTY = {
  profileId: null,
  builtin: false,
  manifest: null,
  files: [] as ProfileFileEntry[],
  openPath: null,
  loaded: {} as Record<string, LoadedFile>,
  drafts: {} as Record<string, string>,
  validation: null,
  status: 'idle' as EditorStatus,
  error: null,
  notice: null,
};

export const useProfileEditorStore = create<ProfileEditorStore>()((set) => ({
  meta: null,
  ...EMPTY,
  patch: (update) => set(update),
  reset: () => set({ ...EMPTY }),
}));

type EditorData = Pick<ProfileEditorStore, 'files' | 'loaded' | 'drafts'>;

/** The text the editor shows for a file: the unsaved edit if there is one, else what was loaded. */
export const contentOf = (state: EditorData, path: string): string => state.drafts[path] ?? state.loaded[path]?.content ?? '';

/** Files the profile does not have yet: drafted in the editor, never saved. */
export const isNewFile = (state: EditorData, path: string): boolean => !state.files.some((f) => f.path === path);

/** Paths with unsaved edits, in path order. */
export const dirtyPaths = (state: Pick<EditorData, 'drafts'>): string[] => Object.keys(state.drafts).sort();

/** Every file to show in the lists: the profile's files plus the new ones only drafted so far. */
export function visibleFiles(state: EditorData): ProfileFileEntry[] {
  const drafted = Object.keys(state.drafts)
    .filter((path) => isNewFile(state, path))
    .map((path): ProfileFileEntry => ({ path, kind: kindOfPath(path), size: state.drafts[path].length, source: '', own: true }));
  return [...state.files, ...drafted].sort((a, b) => a.path.localeCompare(b.path));
}

/** The kind of definition a path is (mirrors `classifyProfileFile` on the server, which the browser bundle cannot import). */
export function kindOfPath(path: string): ProfileFileKind {
  if (path.startsWith('agents/')) return 'agent';
  if (path.startsWith('personas/')) return 'persona';
  if (path.startsWith('nodes/')) return 'nodes';
  if (path === 'presets.json') return 'presets';
  return path.endsWith('/pipeline.yaml') ? 'workflow' : 'prompt';
}

/** Same rule as the server's `PROFILE_ID_PATTERN` (a test keeps the two equal). */
export const PROFILE_ID_RULE = /^[a-z][a-z0-9-]{1,39}$/;
/** Agent names and workflow prompt names, as the server accepts them in a file path. */
export const AGENT_NAME_RULE = /^_?[a-z][a-z0-9-]{0,39}$/;
export const PROMPT_NAME_RULE = /^_?[a-z][a-z0-9_-]{0,59}$/;

export const agentPath = (name: string) => `agents/${name}.md`;
export const promptPath = (workflow: string, name: string) => `workflows/${workflow}/prompts/${name}.md`;
export const workflowIdOf = (path: string): string | null => /^workflows\/([^/]+)\//.exec(path)?.[1] ?? null;

/** Same rule as the server's `PERSONA_ID_PATTERN`. */
export const PERSONA_ID_RULE = /^[A-Z][A-Z0-9_]{1,39}$/;
/** `CISO` is `personas/ciso.yaml`, `PARTNER_CTO` is `personas/partner-cto.yaml`: the server wants the file named after the id. */
export const personaPath = (id: string) => `personas/${id.toLowerCase().replace(/_/g, '-')}.yaml`;

/** The starting text of a new persona: valid as it stands, so it can be saved at once and then edited. */
export function newPersonaTemplate(id: string): string {
  const name = id
    .split('_')
    .map((word) => word.charAt(0) + word.slice(1).toLowerCase())
    .join(' ');
  return `id: ${id}
name: ${name}
title: Describe the role in one line
category: OPERATIONS_IT
roleSummary: What this role is responsible for.
dailyGoals:
  - One thing this role wants to achieve every day.
painPoints:
  - One thing that gets in this role's way.
coreCapabilities:
  - One thing this role is good at.
primarySystems:
  - One system this role works in.
slaTargets:
  - metricKey: example_metric
    metricName: Example Metric
    targetValue: 1
    operator: ">="
    unit: count
    enforcementLevel: WARNING
    remedialAction: What to do when the target is missed.
`;
}

/** The starting text of a new agent: valid as it stands, so it can be saved at once and then edited. */
export function newAgentTemplate(name: string): string {
  return formatAgentDefinition({
    name,
    description: 'Describe what this agent is for and when to use it.',
    tools: ['read_file', 'list_workspace_directory'],
    model: 'inherit',
    instruction: `You are the ${name} agent.\n\n## Focus areas\n\n1. Say what this agent does first.\n2. Say what it must never do.`,
  });
}
