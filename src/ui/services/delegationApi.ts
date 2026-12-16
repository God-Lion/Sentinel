import { apiJson } from './apiClient.js';

export interface DelegationThreadMessage {
  id: string;
  sender: string;
  recipient: string;
  content: string;
  timestamp: string;
}

export interface DelegationThread {
  id: string;
  title: string;
  status: 'active' | 'resolved' | 'escalated';
  participants: string[];
  createdAt: string;
  updatedAt: string;
  messages?: DelegationThreadMessage[];
  parentTaskId?: string;
  resolution?: string;
}

export interface DelegationResult {
  success: boolean;
  threadId?: string;
  result?: unknown;
  error?: string;
}

export const DelegationApi = {
  /** Lists active or historical peer delegation threads */
  async listThreads(filter?: { status?: string; participant?: string }): Promise<DelegationThread[]> {
    const params = new URLSearchParams();
    if (filter?.status) params.set('status', filter.status);
    if (filter?.participant) params.set('participant', filter.participant);
    const query = params.toString() ? `?${params.toString()}` : '';
    const res = await apiJson<{ threads: DelegationThread[] }>(`/delegation/threads${query}`, undefined, 'GET');
    return res.threads ?? [];
  },

  /** Dispatches a peer delegation task from one agent to another */
  async delegate(params: {
    fromAgent: string;
    toAgent: string;
    task: string;
    input?: Record<string, unknown>;
    threadId?: string;
    timeoutMs?: number;
  }): Promise<DelegationResult> {
    return await apiJson<DelegationResult>('/delegation/delegate', params, 'POST');
  },
};
