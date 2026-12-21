import fs from 'fs/promises';
import path from 'path';
import { Proposal } from '../types';

const DATA_DIR = path.resolve(process.cwd(), 'src/data/proposals');
const SAFE_PROPOSAL_ID = /^[a-zA-Z0-9_-]{1,128}$/;

function resolveProposalPath(id: string): string {
  if (!id || !SAFE_PROPOSAL_ID.test(id)) {
    throw new Error(`Invalid proposal ID: ${JSON.stringify(id)}`);
  }
  const resolved = path.resolve(DATA_DIR, `${id}.json`);
  if (!resolved.startsWith(DATA_DIR + path.sep)) {
    throw new Error('Invalid proposal ID: resolved path escapes proposal storage directory');
  }
  return resolved;
}

export class ProposalRepository {
  async save(proposal: Proposal): Promise<void> {
    const filePath = resolveProposalPath(proposal.id);
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(proposal, null, 2));
  }

  async findById(id: string): Promise<Proposal | null> {
    const filePath = resolveProposalPath(id);
    try {
      const data = await fs.readFile(filePath, 'utf8');
      const proposal = JSON.parse(data);
      proposal.createdAt = new Date(proposal.createdAt);
      proposal.updatedAt = new Date(proposal.updatedAt);
      return proposal;
    } catch (error) {
      return null;
    }
  }

  async list(): Promise<Proposal[]> {
    try {
      const files = await fs.readdir(DATA_DIR);
      const proposals: Proposal[] = [];
      for (const file of files) {
        if (file.endsWith('.json')) {
          const id = file.slice(0, -'.json'.length);
          if (!SAFE_PROPOSAL_ID.test(id)) continue;
          const proposal = await this.findById(id);
          if (proposal) proposals.push(proposal);
        }
      }
      return proposals;
    } catch (error) {
      return [];
    }
  }

  async delete(id: string): Promise<void> {
    const filePath = resolveProposalPath(id);
    try {
      await fs.unlink(filePath);
    } catch (error) {
      // Handle file not found
    }
  }

  async bulkDelete(ids: string[]): Promise<void> {
    for (const id of ids) {
      await this.delete(id);
    }
  }
}
