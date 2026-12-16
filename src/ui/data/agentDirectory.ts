import type { Catalog, CatalogAgent } from '../../core/server/catalog.js';
import { prettyId, prettyName } from './pipelineMap.js';

export type AgentChipColor = 'primary' | 'secondary' | 'info' | 'success' | 'warning' | 'error' | 'default';

export interface AgentDisplay {
  /** The id as stored on the artifact or memory. */
  id: string;
  label: string;
  color: AgentChipColor;
  /** Translucent chip background. */
  bg: string;
  /** Solid accent for borders and icons. */
  accent: string;
  /** The catalog has this agent; false for an id only the stored data mentions (a retired agent, a tool, the studio). */
  known: boolean;
}

/** Agents take these in catalog order, so neighbours in the list look different. */
const PALETTE: ReadonlyArray<Pick<AgentDisplay, 'color' | 'bg' | 'accent'>> = [
  { color: 'primary', bg: 'rgba(99, 102, 241, 0.2)', accent: '#6366F1' },
  { color: 'info', bg: 'rgba(14, 165, 233, 0.2)', accent: '#0EA5E9' },
  { color: 'success', bg: 'rgba(16, 185, 129, 0.2)', accent: '#10B981' },
  { color: 'warning', bg: 'rgba(245, 158, 11, 0.2)', accent: '#F59E0B' },
  { color: 'secondary', bg: 'rgba(244, 114, 182, 0.2)', accent: '#EC4899' },
  { color: 'error', bg: 'rgba(244, 63, 94, 0.2)', accent: '#F43F5E' },
];

const NEUTRAL = { color: 'default', bg: 'rgba(148, 163, 184, 0.2)', accent: '#94A3B8' } as const;

/** `dev-ops`, `DevOpsAgent` and `devops` all compare equal. */
const squash = (id: string) => id.toLowerCase().replace(/[^a-z0-9]/g, '');

/** The catalog agent an id refers to, whether it is a definition name (`dev-ops`) or a runtime name (`DevOpsAgent`). */
export function findCatalogAgent(catalog: Catalog | null, id: string | undefined): CatalogAgent | undefined {
  if (!catalog || !id) return undefined;
  const wanted = squash(id);
  return catalog.agents.find((a) => squash(a.definition) === wanted || squash(a.id) === wanted);
}

/** Label and colours for an agent id. Unknown ids still get a readable label, in a neutral colour. */
export function resolveAgent(catalog: Catalog | null, id: string | undefined): AgentDisplay {
  if (!id) return { id: '', label: 'Unknown Agent', known: false, ...NEUTRAL };
  const agent = findCatalogAgent(catalog, id);
  if (!agent) return { id, label: prettyId(id), known: false, ...NEUTRAL };
  const slot = PALETTE[catalog!.agents.indexOf(agent) % PALETTE.length];
  return { id, label: prettyName(agent.id), known: true, ...slot };
}

export interface AgentOption {
  id: string;
  label: string;
}

/**
 * Agents to offer in a picker: every agent in the catalog, plus any id the data already carries (so an artifact
 * written by a retired agent can still be filtered for). Ids that mean the same agent are listed once.
 */
export function agentOptions(catalog: Catalog | null, dataIds: Iterable<string | undefined> = []): AgentOption[] {
  const options = new Map<string, AgentOption>();
  const add = (id: string, label: string) => {
    const key = squash(id);
    if (!options.has(key)) options.set(key, { id, label });
  };
  for (const agent of catalog?.agents ?? []) add(agent.definition, prettyName(agent.id));
  for (const id of dataIds) {
    if (!id) continue;
    const agent = findCatalogAgent(catalog, id);
    add(agent ? agent.definition : id, agent ? prettyName(agent.id) : prettyId(id));
  }
  return [...options.values()].sort((a, b) => a.label.localeCompare(b.label));
}

/** True when a stored agent id refers to `wanted`, under any of that agent's names. */
export function sameAgent(catalog: Catalog | null, stored: string | undefined, wanted: string): boolean {
  if (!stored) return false;
  if (squash(stored) === squash(wanted)) return true;
  const agent = findCatalogAgent(catalog, wanted);
  return Boolean(agent && findCatalogAgent(catalog, stored) === agent);
}
