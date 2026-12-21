import type { MnemoryArtifact, StoreArtifactInput } from './types.js';

export interface NormalizedArtifactInput {
  artifactId: string;
  title: string;
  content: string;
  tags: string[];
  agentId: string;
  changeSummary?: string;
  taskId?: string;
  hasExplicitId: boolean;
}

export function normalizeStoreArtifactInput(
  artifactOrId: string | StoreArtifactInput,
  defaultAgentId: string,
  title?: string,
  content?: string,
  tags?: string[],
  agentId?: string,
  changeSummary?: string
): NormalizedArtifactInput {
  if (typeof artifactOrId === 'string') {
    return {
      artifactId: artifactOrId,
      title: title || artifactOrId,
      content: content || '',
      tags: tags || [],
      agentId: agentId || defaultAgentId,
      changeSummary,
      hasExplicitId: true,
    };
  }
  return {
    artifactId: artifactOrId.artifactId || `art-${Math.random().toString(36).substring(2, 9)}`,
    title: artifactOrId.title,
    content: artifactOrId.content,
    tags: artifactOrId.tags || [],
    agentId: artifactOrId.agentId || artifactOrId.lastEditedBy || defaultAgentId,
    changeSummary: changeSummary || artifactOrId.changeSummary,
    taskId: artifactOrId.taskId,
    hasExplicitId: Boolean(artifactOrId.artifactId?.trim()),
  };
}

export function findDedupeArtifact(
  store: Iterable<MnemoryArtifact>,
  input: NormalizedArtifactInput
): { exactMatch?: MnemoryArtifact; reviseId?: string } {
  if (input.hasExplicitId || !input.taskId) return {};
  const normContent = input.content.trim();
  const normTitle = input.title.trim().toLowerCase();
  for (const candidate of store) {
    if (candidate.taskId !== input.taskId) continue;
    const candidateAgent = candidate.createdBy || candidate.agentId;
    if (candidateAgent !== input.agentId) continue;
    if (candidate.content.trim() === normContent) return { exactMatch: candidate };
    if (candidate.title.trim().toLowerCase() === normTitle) return { reviseId: candidate.artifactId };
  }
  return {};
}

export function buildArtifactRecord(
  input: NormalizedArtifactInput,
  existing: MnemoryArtifact | undefined,
  now: string
): MnemoryArtifact {
  if (existing) {
    const newVersion = (existing.version || 1) + 1;
    const history = existing.editHistory
      ? [...existing.editHistory]
      : [{ agentId: existing.createdBy || existing.agentId, editedAt: existing.createdAt, changeSummary: 'Initial creation' }];
    history.push({
      agentId: input.agentId,
      editedAt: now,
      changeSummary: input.changeSummary || `Revision ${newVersion} updated by ${input.agentId}`,
    });
    const taskId = existing.taskId ?? input.taskId;
    return {
      artifactId: input.artifactId,
      title: input.title,
      content: input.content,
      tags: Array.from(new Set([...(existing.tags || []), ...input.tags])),
      agentId: existing.agentId || existing.createdBy || input.agentId,
      createdBy: existing.createdBy || existing.agentId || input.agentId,
      createdAt: existing.createdAt || now,
      lastEditedBy: input.agentId,
      updatedAt: now,
      version: newVersion,
      editHistory: history,
      ...(taskId && { taskId }),
    };
  }
  return {
    artifactId: input.artifactId,
    title: input.title,
    content: input.content,
    tags: input.tags,
    agentId: input.agentId,
    createdBy: input.agentId,
    createdAt: now,
    lastEditedBy: input.agentId,
    updatedAt: now,
    version: 1,
    editHistory: [
      {
        agentId: input.agentId,
        editedAt: now,
        changeSummary: input.changeSummary || 'Initial creation',
      },
    ],
    ...(input.taskId && { taskId: input.taskId }),
  };
}
