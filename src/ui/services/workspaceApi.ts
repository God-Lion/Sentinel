/**
 * Workspaces on the server: the identity a connected folder was given, the ledger of what was done there, and the Quick Prompts
 * and Quick Missions made for it.
 */
import type { ChainBlock, ChainVerification, FeedbackAction, SuggestionKind, SuggestionSet, WorkspaceIdentity } from '../../core/workspace/types.js';
import { apiJson } from './apiClient.js';

const path = (id: string, rest = ''): string => `/workspaces/${encodeURIComponent(id)}${rest}`;

export const WorkspaceApi = {
  /** The identity of a folder without connecting it; with no folder, the server's own workspace. */
  open: async (folder?: string): Promise<WorkspaceIdentity> => (await apiJson<{ workspace: WorkspaceIdentity }>('/workspaces/open', folder ? { folder } : {})).workspace,

  get: async (id: string): Promise<WorkspaceIdentity> => (await apiJson<{ workspace: WorkspaceIdentity }>(path(id), undefined, 'GET')).workspace,

  chain: async (id: string, limit = 10): Promise<ChainBlock[]> => (await apiJson<{ chain: ChainBlock[] }>(path(id, `/chain?limit=${limit}`), undefined, 'GET')).chain,

  verify: async (id: string): Promise<ChainVerification> => (await apiJson<{ verification: ChainVerification }>(path(id, '/verify'), undefined, 'GET')).verification,

  suggestions: (id: string, kind: SuggestionKind): Promise<SuggestionSet> => apiJson<SuggestionSet>(path(id, `/suggestions?kind=${kind}`), undefined, 'GET'),

  /** A suggestion was picked or turned down: remembered for next time, and written to the ledger. */
  feedback: (id: string, input: { kind: SuggestionKind; key: string; action: FeedbackAction; category?: string; title?: string }): Promise<{ ok: true }> =>
    apiJson(path(id, '/feedback'), input),
};
