import { FunctionTool } from '@google/adk';
import { z } from 'zod';
import { mnemoryClient } from './client.js';
import { getRunScope } from '../../runtime/run_scope.js';
import { MemoryCategory, StoreArtifactInput } from './types.js';

export const mnemoryRememberTool = new FunctionTool({
  name: 'mnemory_remember',
  description: 'Stores a persistent memory, fact, preference, or architectural decision into Mnemory with automated fact extraction and contradiction resolution.',
  parameters: z.object({
    content: z.string().describe('Fact, architectural decision, policy, or preference to remember'),
    category: z
      .enum([
        'architectural_decision',
        'security_policy',
        'user_preference',
        'system_fact',
        'codebase_convention',
        'milestone',
        'general',
      ])
      .default('general')
      .describe('Categorization of memory entry'),
    agentId: z.string().optional().describe('Agent ID attributing this memory (e.g. "architect", "engineer")'),
  }),
  execute: async ({ content, category, agentId }: { content: string; category?: string; agentId?: string }) => {
    try {
      // A memory written mid-run is about that run's workspace and task: the workspace's ledger and suggestions find it by these
      const scope = getRunScope();
      const entry = await mnemoryClient.remember({
        content,
        category: (category as MemoryCategory) || 'general',
        agentId,
        ...((scope?.workspaceRoot || scope?.initiativeId) && {
          metadata: { ...(scope.workspaceRoot && { workspaceRoot: scope.workspaceRoot }), ...(scope.initiativeId && { taskId: scope.initiativeId }) },
        }),
      });
      return { status: 'SUCCESS', memory: entry };
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const mnemoryRecallTool = new FunctionTool({
  name: 'mnemory_recall',
  description: 'Semantically searches and recalls memories, decisions, and context across conversations and sessions.',
  parameters: z.object({
    query: z.string().describe('Semantic search query or question (e.g. "What did we decide about the audit queue?")'),
    agentId: z.string().optional().describe('Filter memories attributed to a specific agent'),
    limit: z.number().default(5).describe('Maximum number of memories to recall'),
  }),
  execute: async ({ query, agentId, limit }: { query: string; agentId?: string; limit?: number }) => {
    try {
      const res = await mnemoryClient.recall({
        query,
        agentId,
        limit,
      });
      return {
        status: 'SUCCESS',
        query: res.query,
        totalFound: res.totalFound,
        memories: res.memories,
        latencyMs: res.latencyMs,
      };
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const mnemoryInitializeTool = new FunctionTool({
  name: 'mnemory_initialize',
  description: 'Initializes agent memory context at session start, returning core memories, directives, and instructions.',
  parameters: z.object({
    agentId: z.string().describe('Agent identifier'),
    contextHint: z.string().optional().describe('Optional domain hint or active initiative title'),
  }),
  execute: async ({ agentId, contextHint }: { agentId: string; contextHint?: string }) => {
    try {
      const init = await mnemoryClient.initializeAgent(agentId, contextHint);
      return { status: 'SUCCESS', ...init };
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const mnemoryListMemoriesTool = new FunctionTool({
  name: 'mnemory_list_memories',
  description: 'Lists stored memories filtered by agent or layer.',
  parameters: z.object({
    agentId: z.string().optional().describe('Filter by agent'),
    layer: z.enum(['raw', 'consolidated']).optional().describe('Filter by memory layer'),
  }),
  execute: async ({ agentId, layer }: { agentId?: string; layer?: 'raw' | 'consolidated' }) => {
    try {
      const memories = await mnemoryClient.listMemories({ agentId, layer });
      return { status: 'SUCCESS', count: memories.length, memories };
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export function deriveArtifactTitle(title: string | undefined, content: string): string {
  if (title?.trim()) return title.trim();
  const heading = /^\s*#+\s+(.+?)\s*$/m.exec(content);
  if (heading?.[1]?.trim()) return heading[1].trim().slice(0, 120);
  const firstLine = content
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[#>*\-`]+\s*/, '').trim())
    .find(Boolean);
  if (firstLine) return firstLine.slice(0, 80);
  return 'Untitled Artifact';
}

export const mnemoryStoreArtifactTool = new FunctionTool({
  name: 'mnemory_store_artifact',
  description: 'Stores or updates large deliverables (PRD, architecture specs, code diffs, UI tokens) in Mnemory tier-2 storage with agent creation and edit attribution.',
  parameters: z.object({
    artifactId: z.preprocess((v) => (v == null || v === '' ? undefined : String(v)), z.string().optional()).describe('Artifact ID if updating/editing an existing artifact (omit to generate a new artifact)'),
    title: z.preprocess((v) => (v == null || String(v).trim() === '' ? undefined : String(v)), z.string().optional()).describe('Title of the artifact (derived from the first heading or line of content if omitted)'),
    content: z.preprocess((v) => (v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 2)), z.string()).describe('Detailed content, specification, PRD, architecture, or code diff'),
    tags: z.preprocess((v) => (v == null ? [] : Array.isArray(v) ? v.map(String) : [String(v)]), z.array(z.string()).default([])).describe('Search tags'),
    agentId: z.preprocess((v) => (v == null || String(v).trim() === '' ? 'corporate-matrix-studio' : String(v)), z.string().default('corporate-matrix-studio')).describe('Agent ID creating or modifying this artifact (e.g. "product-manager", "system-architect", "software-engineer", "ciso")'),
    changeSummary: z.preprocess((v) => (v == null || v === '' ? undefined : String(v)), z.string().optional()).describe('Summary of modifications if editing an existing artifact'),
  }),
  execute: async ({
    artifactId,
    title,
    content,
    tags,
    agentId,
    changeSummary,
  }: {
    artifactId?: string;
    title?: string;
    content: string;
    tags?: string[];
    agentId?: string;
    changeSummary?: string;
  }) => {
    try {
      const input: StoreArtifactInput = {
        title: deriveArtifactTitle(title, content),
        content,
        tags: tags || [],
        agentId: agentId || 'corporate-matrix-studio',
        // An agent saving a deliverable mid-run: it belongs to the task that run is for
        taskId: getRunScope()?.initiativeId,
        ...(artifactId ? { artifactId } : {}),
        ...(changeSummary ? { changeSummary } : {}),
      };
      const artifact = await mnemoryClient.storeArtifact(input);
      return {
        status: 'SUCCESS',
        artifactId: artifact.artifactId,
        title: artifact.title,
        version: artifact.version,
        createdBy: artifact.createdBy,
        lastEditedBy: artifact.lastEditedBy,
        artifact,
      };
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const mnemoryGetArtifactTool = new FunctionTool({
  name: 'mnemory_get_artifact',
  description: 'Retrieves a stored artifact by ID from Mnemory tier-2 storage.',
  parameters: z.object({
    artifactId: z.string().describe('ID of the artifact to retrieve'),
  }),
  execute: async ({ artifactId }: { artifactId: string }) => {
    try {
      const artifact = await mnemoryClient.getArtifact(artifactId);
      if (!artifact) {
        return { status: 'ERROR', error: `Artifact '${artifactId}' not found.` };
      }
      return { status: 'SUCCESS', artifact };
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const mnemoryListArtifactsTool = new FunctionTool({
  name: 'mnemory_list_artifacts',
  description: 'Lists stored artifacts in Mnemory tier-2 storage, with creator and editor attribution.',
  parameters: z.object({
    agentId: z.string().optional().describe('Filter by creator or editor agent ID'),
    tag: z.string().optional().describe('Filter by tag'),
    search: z.string().optional().describe('Search query for title, content, or tags'),
  }),
  execute: async ({ agentId, tag, search }: { agentId?: string; tag?: string; search?: string }) => {
    try {
      const artifacts = await mnemoryClient.listArtifacts({ agentId, tag, search });
      return { status: 'SUCCESS', count: artifacts.length, artifacts };
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});

export const mnemoryHealthCheckTool = new FunctionTool({
  name: 'mnemory_health_check',
  description: 'Audits memory health (fsck) for contradictions, duplicate facts, or security injection attempts.',
  parameters: z.object({
    agentId: z.string().optional().describe('Filter audit by agent'),
  }),
  execute: async ({ agentId }: { agentId?: string }) => {
    try {
      const report = await mnemoryClient.healthCheck(agentId);
      return { status: 'SUCCESS', ...report };
    } catch (err: any) {
      return { status: 'ERROR', error: err.message };
    }
  },
});
