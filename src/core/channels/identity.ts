/**
 * Identity & Persona Management for Sensory Responder.
 */
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { BUILTIN_PROFILES_DIR } from '../app/profile.js';
import { listBoardAgents } from '../board/tools.js';

export const ASSISTANT_NAME = 'SERAPH';
export const ASSISTANT_NAME_EXPANDED = 'System for Executive Routing and Autonomous Personal Handling';

/** "Who are you / what's your name" style questions: answered from the profile with no model call. */
export const IDENTITY_QUERY_REGEX =
  /^\s*(?:(?:uh+|um+|so|well|hi|hello|hey)[,!.\s]+)*(?:who\s+(?:are|r)\s+(?:you|u)|what\s+(?:are|r)\s+(?:you|u)|what(?:'s|\s+is)\s+your\s+name|what\s+should\s+i\s+call\s+you|(?:tell\s+me\s+)?about\s+yourself|introduce\s+yourself|(?:who|what)\s+(?:is|are)\s+(?:seraph|s\.e\.r\.a\.p\.h\.?))\s*[?!.]*\s*$/i;

/** Bare wake-word address ("Seraph", "Hey Seraph", "Hey sir") - prompt response for conversation flow */
export const WAKE_WORD_REGEX =
  /^\s*(?:(?:uh+|um+|so|well|hi|hello|hey)[,!.\s]+)*(?:seraph|sarah|siraf|s\.e\.r\.a\.p\.h\.?|sir)\s*[?!.]*\s*$/i;

/** First-person self-introduction, built from the profile manifest rather than a model, so it is instant and never wrong. */
export function describeAssistantIdentity(): string {
  return [
    `I am ${ASSISTANT_NAME} (${ASSISTANT_NAME_EXPANDED}), your personal assistant.`,
    'I plan what you ask for, research it, draft messages and calendar entries, and hand specialist work to the right team.',
    'Anything that reaches other people waits for your approval first. Send me a request, or /help to see the commands.',
  ].join(' ');
}

/** The parsed intro of coordinator.md, kept until the file changes (one `stat` per reply instead of a read and a parse). */
let coordinatorIntroCache: { path: string; mtimeMs: number; size: number; intro: string } | undefined;

export function coordinatorIntro(): string {
  try {
    const path = resolve(BUILTIN_PROFILES_DIR, 'assistant', 'agents', 'coordinator.md');
    const { mtimeMs, size } = statSync(path);
    const hit = coordinatorIntroCache;
    if (hit && hit.path === path && hit.mtimeMs === mtimeMs && hit.size === size) return hit.intro;
    const body = readFileSync(path, 'utf8').replace(/^---[\s\S]*?---\s*/, '').trim();
    const intro = body.split(/^#{1,6}\s/m)[0].trim().slice(0, 900);
    coordinatorIntroCache = { path, mtimeMs, size, intro };
    return intro;
  } catch {
    coordinatorIntroCache = undefined;
    return '';
  }
}

/**
 * The persona for chat replies: the identity paragraph of src/profiles/assistant/agents/coordinator.md, not the whole file.
 */
export function getAssistantProfileContext(): string {
  const identity = `You are ${ASSISTANT_NAME} (${ASSISTANT_NAME_EXPANDED}), the owner's autonomous synthetic brain, executive partner, and engineering coordinator.`;
  const capabilities =
    'Think critically and reason deeply across software engineering, architecture, strategy, and general knowledge. Speak naturally and incisively in first person without robotic disclaimers, and coordinate your specialist agent teams when executing codebase, research, governance, or operations work.';
  const intro = coordinatorIntro();
  if (intro) return `${identity}\n${intro}\n${capabilities}`;
  return [
    identity,
    'You are the coordinator of a personal assistant that works for one person, the owner.',
    'You decide what a request needs, keep the work small, and report back in plain language.',
    "Follow the owner's saved preferences, tone, and memory notes.",
    capabilities,
  ].join('\n');
}

export const FALLBACK_AGENTS = ['Triage', 'Product Manager', 'System Architect', 'Software Engineer', 'DevOps', 'Code Reviewer'];

/** Reads the active team roster from the loaded profile */
export function getActiveTeamRoster(app?: string): string {
  try {
    const result = listBoardAgents(app);
    if (result && Array.isArray(result.agents) && result.agents.length > 0) {
      return `Active team agents: ${result.agents.join(', ')}.`;
    }
  } catch {}
  return 'Active team agents: Triage, Product Manager, System Architect, Software Engineer, DevOps, Code Reviewer.';
}

/** The agents the board lists, or a fixed roster when it lists none. */
export function activeAgentNames(): string[] {
  const toolResult = listBoardAgents();
  return Array.isArray(toolResult?.agents) && toolResult.agents.length > 0 ? toolResult.agents : FALLBACK_AGENTS;
}

export const AGENT_LIST_QUERIES = [
  /\b(?:list|what|which|who|show|tell\s+me|name)\b.*\b(?:agents?|personas?|specialists?)\b/i,
  /\b(?:who|which|what)\b.*\b(?:on|in)\s+(?:the|your|my|our)\s+team\b|\bteam\s+(?:members?|roster)\b/i,
  /\b(?:agents?\s+(?:you\s+can\s+)?call|call\s+agents?|list\s+all\s+agents|available\s+agents|active\s+agents|who\s+can\s+you\s+call)\b/i,
];

export const asksForAgents = (text: string): boolean => AGENT_LIST_QUERIES.some((pattern) => pattern.test(text));
