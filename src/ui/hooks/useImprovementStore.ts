import { create } from 'zustand';
import type { ChangeEffect } from '../../core/improvement/service.js';
import type { Proposal } from '../../core/improvement/store.js';

/** A proposal as the list carries it: everything but the file text, which is read one proposal at a time. */
export type ProposalSummary = Omit<Proposal, 'newContent'>;

/** One proposal opened: the file text, the diff a reviewer reads and, for an applied one, how the runs went on either side of it. */
export interface ProposalDetail {
  proposal: Proposal;
  diff: string;
  added: number;
  removed: number;
  effect: ChangeEffect | null;
}

/**
 * `off`: the server has self-improvement turned off (it answers 404), which is a setting, not a fault.
 */
export type ImprovementStatus = 'idle' | 'loading' | 'ready' | 'off' | 'error';

/** Which proposals the list shows. */
export type ImprovementFilter = 'pending' | 'applied' | 'all';

interface ImprovementStore {
  proposals: ProposalSummary[];
  details: Record<number, ProposalDetail>;
  filter: ImprovementFilter;
  status: ImprovementStatus;
  error: string | null;
  setStatus: (status: ImprovementStatus, error?: string | null) => void;
  setFilter: (filter: ImprovementFilter) => void;
  setList: (proposals: ProposalSummary[]) => void;
  setDetail: (detail: ProposalDetail) => void;
  /** Replaces one proposal after a decision, without waiting for the next refresh. */
  put: (proposal: ProposalSummary) => void;
}

export const useImprovementStore = create<ImprovementStore>()((set) => ({
  proposals: [],
  details: {},
  filter: 'pending',
  status: 'idle',
  error: null,
  setStatus: (status, error = null) => set({ status, error }),
  setFilter: (filter) => set({ filter }),
  setList: (proposals) => set({ proposals, status: 'ready', error: null }),
  setDetail: (detail) => set((s) => ({ details: { ...s.details, [detail.proposal.id]: detail } })),
  put: (proposal) =>
    set((s) => ({
      proposals: s.proposals.some((p) => p.id === proposal.id) ? s.proposals.map((p) => (p.id === proposal.id ? proposal : p)) : [proposal, ...s.proposals],
      // What was read of it is out of date now
      details: Object.fromEntries(Object.entries(s.details).filter(([id]) => Number(id) !== proposal.id)),
    })),
}));
