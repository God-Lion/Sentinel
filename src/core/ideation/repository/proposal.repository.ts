import fs from 'fs/promises';
import path from 'path';
import { Proposal, ProposalStatus } from '../types';

const DATA_DIR = path.resolve(process.cwd(), 'src/data/proposals');

export class ProposalRepository {
  async save(proposal: Proposal): Promise<void> {
    const filePath = path.join(DATA_DIR, `${proposal.id}.json`);
    await fs.writeFile(filePath, JSON.stringify(proposal, null, 2));
  }

  async findById(id: string): Promise<Proposal | null> {
    const filePath = path.join(DATA_DIR, `${id}.json`);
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
          const id = file.replace('.json', '');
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
    const filePath = path.join(DATA_DIR, `${id}.json`);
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
