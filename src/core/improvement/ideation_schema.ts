/**
 * Schema for mapping agent-suggested prompt changes to the IdeationProposal format.
 */
export interface IdeationProposal {
  /** Unique identifier for the proposal. */
  id: string;
  /** Short descriptive title. */
  title: string;
  /** Detailed description of the change. */
  description: string;
  /** Current status of the proposal. */
  status: 'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED';
  /** The agent or system that proposed the change. */
  author: string;
  /** The literal text or code of the suggested change. */
  suggestedChange: string;
  /** The justification for the change. */
  reasoning: string;
  /** Searchable tags. */
  tags: string[];
}

/**
 * Helper to map a raw agent suggestion to an IdeationProposal.
 * @param suggestion An object containing the raw prompt change data.
 * @returns A structured IdeationProposal.
 */
export function mapSuggestionToProposal(suggestion: {
  title: string;
  description: string;
  change: string;
  reason: string;
  tags?: string[];
}): IdeationProposal {
  return {
    id: `prop-${Date.now()}`,
    title: suggestion.title,
    description: suggestion.description,
    status: 'DRAFT',
    author: 'system',
    suggestedChange: suggestion.change,
    reasoning: suggestion.reason,
    tags: suggestion.tags ?? [],
  };
}
