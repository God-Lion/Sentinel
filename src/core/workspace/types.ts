/**
 * What a connected workspace is and what is suggested for it, shared by the server (which keeps the ledger and makes the
 * suggestions) and the UI (which shows them). Type-only: nothing here may import code that needs Node, because the browser
 * bundle imports this file too.
 */
import type { CatalogPreset } from '../server/catalog.js';

/**
 * A workspace's identity. The id is derived from the hash of the first block of its ledger, so it cannot be made up for a
 * ledger it does not belong to, and the ledger (`headHash`) says everything that has happened to the workspace since.
 */
export interface WorkspaceIdentity {
  /** `ws-` and 24 hex characters, derived from `genesisHash`. */
  id: string;
  name: string;
  root: string;
  createdAt: string;
  lastConnectedAt: string;
  /** How many times the folder has been connected. */
  connections: number;
  genesisHash: string;
  /** The hash of the newest block: it commits to every block before it. */
  headHash: string;
  /** Blocks in the ledger, the first included. */
  blocks: number;
}

/** What a ledger block records. */
export type ChainKind =
  | 'workspace.created'
  | 'workspace.connected'
  | 'task.created'
  | 'task.settled'
  | 'prompt.used'
  | 'mission.used'
  | 'suggestion.dismissed';

export interface ChainBlock {
  seq: number;
  at: string;
  kind: ChainKind;
  /** What the block is about: a task id, a suggestion key. */
  ref: string;
  data: Record<string, unknown>;
  prevHash: string;
  hash: string;
}

export interface ChainVerification {
  ok: boolean;
  blocks: number;
  head: string;
  /** The first block that does not check out, and why. */
  brokenAt?: number;
  reason?: string;
}

export type SuggestionKind = 'prompts' | 'missions';

/** Where a suggestion came from, so a person can see why it is offered. */
export type SuggestionSource = 'workspace' | 'history' | 'lesson' | 'artifact' | 'memory' | 'preset';

/**
 * One thing worth doing. It is a `CatalogPreset` on purpose: the Studio applies a mission suggestion exactly as it applies a
 * ready-made one, and the Board reads a prompt suggestion's `description` as the prompt.
 */
export interface Suggestion extends CatalogPreset {
  /** Stable across requests, so a choice or a dismissal can be remembered. */
  key: string;
  /** The family it belongs to (`tests`, `retry`...): what is learned about a person's taste is learned per category. */
  category: string;
  /** Why it is offered now, in a sentence. */
  reason: string;
  source: SuggestionSource;
  /** How well it fits right now (higher first); suggestions arrive ordered by it. */
  score: number;
  /** Artifacts to give the team as reference material. */
  referenceArtifactIds?: string[];
}

/** How things have been going, judged from how recent runs ended. It is a reading of outcomes, not of anyone's feelings. */
export type Mood = 'new' | 'returning' | 'struggling' | 'momentum' | 'steady';

export interface CompanionNote {
  mood: Mood;
  headline: string;
  message: string;
  /** Short facts the note rests on (`4 finished`, `2 failed`...). */
  facts: string[];
}

export interface SuggestionSet {
  workspace: { id: string; name: string };
  kind: SuggestionKind;
  suggestions: Suggestion[];
  companion: CompanionNote;
  generatedAt: string;
}

export type FeedbackAction = 'used' | 'dismissed';
