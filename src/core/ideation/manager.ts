import { randomUUID } from 'node:crypto';
import { Proposal, ProposalStatus, ProposalRequest, IdeationManager } from './types';
import { ProposalRepository } from './repository/proposal.repository';
import { validateProposal } from './validation/schema';

export class IdeationManagerImpl implements IdeationManager {
  private repository: ProposalRepository;

  constructor() {
    this.repository = new ProposalRepository();
  }

  async submitProposal(request: ProposalRequest): Promise<Proposal> {
    const { isValid, errors, sanitized } = validateProposal(request);
    if (!isValid) {
      throw new Error(`Validation failed: ${errors.join(', ')}`);
    }

    const proposal: Proposal = {
      id: `${Date.now()}-${randomUUID()}`,
      title: sanitized.title,
      content: sanitized.content,
      status: 'DRAFT' as ProposalStatus,
      submittedBy: sanitized.submittedBy,
      createdAt: new Date(),
      updatedAt: new Date(),
      metadata: request.metadata,
    };

    await this.repository.save(proposal);
    return proposal;
  }

  async updateProposalStatus(
    id: string,
    status: ProposalStatus,
    userId: string
  ): Promise<Proposal> {
    const actor = userId?.trim();
    if (!actor) {
      throw new Error('Unauthorized: userId is required to update proposal status');
    }

    const proposal = await this.repository.findById(id);
    if (!proposal) {
      throw new Error(`Proposal with ID ${id} not found`);
    }

    if (status === 'APPROVED' && proposal.submittedBy && proposal.submittedBy.trim() === actor) {
      throw new Error(`Forbidden: submitter "${actor}" cannot self-approve proposal "${id}"`);
    }

    proposal.status = status;
    proposal.updatedAt = new Date();
    proposal.metadata = {
      ...(proposal.metadata ?? {}),
      lastUpdatedBy: actor,
      statusUpdatedAt: proposal.updatedAt.toISOString(),
    };

    await this.repository.save(proposal);
    return proposal;
  }

  async listProposals(status?: ProposalStatus): Promise<Proposal[]> {
    const proposals = await this.repository.list();
    if (status) {
      return proposals.filter(p => p.status === status);
    }
    return proposals;
  }

  async bulkDeleteProposals(ids: string[], userId: string, options?: { isAdmin?: boolean }): Promise<void> {
    const actor = userId?.trim();
    if (!actor) {
      throw new Error('Unauthorized: userId is required to delete proposals');
    }

    const authorizedIds: string[] = [];
    for (const id of ids) {
      const proposal = await this.repository.findById(id);
      if (!proposal) continue;
      const owner = proposal.submittedBy?.trim();
      if (!options?.isAdmin && owner && owner !== actor) {
        throw new Error(`Forbidden: user "${actor}" does not own proposal "${id}"`);
      }
      authorizedIds.push(id);
    }

    await this.repository.bulkDelete(authorizedIds);
  }
}
