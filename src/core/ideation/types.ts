export type ProposalStatus = 'DRAFT' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED';

export interface Proposal {
  id: string;
  title: string;
  content: string;
  status: ProposalStatus;
  submittedBy: string;
  createdAt: Date;
  updatedAt: Date;
  metadata?: Record<string, any>;
}

export interface ProposalRequest {
  title: string;
  content: string;
  submittedBy: string;
  metadata?: Record<string, any>;
}

export interface IdeationManager {
  submitProposal(request: ProposalRequest): Promise<Proposal>;
  updateProposalStatus(id: string, status: ProposalStatus, userId: string): Promise<Proposal>;
  listProposals(status?: ProposalStatus): Promise<Proposal[]>;
  bulkDeleteProposals(ids: string[], userId: string, options?: { isAdmin?: boolean }): Promise<void>;
}
