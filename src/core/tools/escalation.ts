import { FunctionTool } from '@google/adk';
import { z } from 'zod';

export class EscalationRequestedError extends Error {
  constructor(public readonly reason: string, public readonly complexityScore: number) {
    super(`Escalation to frontier model requested: ${reason}`);
    this.name = 'EscalationRequestedError';
  }
}

export const escalateToFrontierTool = new FunctionTool({
  name: 'escalate_to_frontier',
  description:
    'Call this IMMEDIATELY if the task requires complex multi-file architectural synthesis, ' +
    'deep security vulnerability audits, full-codebase refactors, or exceeds your reasoning confidence. ' +
    'Do not struggle or generate partial code.',
  parameters: z.object({
    reason: z.string().describe('Specific reason why this task requires frontier reasoning capabilities'),
    complexityScore: z.number().min(1).max(10).describe('Estimated cognitive complexity (7-10 triggers immediate frontier transfer)'),
  }),
  execute: ({ reason, complexityScore }: { reason: string; complexityScore: number }) => {
    throw new EscalationRequestedError(reason, complexityScore);
  },
});
