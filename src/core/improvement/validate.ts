/**
 * What a proposed change to an agent's prompt must satisfy before anyone is asked to read it. Pure functions over text:
 * no model, no file access, so every rule is testable and a proposal is judged the same way each time.
 *
 * The rules keep a rewrite to what it is for. Only the body of the prompt (the instruction) may change; the agent's name,
 * description, model and persona stay, its tools can only be reduced, and a block a human marked as the agent's identity
 * must come through byte for byte. A rewrite that rewrites most of the prompt is refused as drift, and text that tries to
 * weaken a safeguard is refused outright. None of this replaces the human who approves the change; it keeps the proposals
 * that reach that human worth reading.
 */
import { createHash } from 'node:crypto';
import { parseAgentDefinition, type AgentDefinition } from '../pipelines/agent_format.js';
import { diffText } from '../runtime/diff.js';

/** Where an agent's definition lives in a profile. */
export const PROMPT_TARGET = /^agents\/([a-z0-9][a-z0-9-]*)\.md$/;

/** A human wraps what makes the agent itself in these; a proposal may not touch it, add one or remove one. */
export const IDENTITY_OPEN = '<!-- IMMUTABLE -->';
export const IDENTITY_CLOSE = '<!-- /IMMUTABLE -->';

/** More changed lines than this and the change is flagged `large`: the reviewer is told to read it in full. */
export const LARGE_CHANGE_LINES = 20;
/** A rewrite changing more than this share of the existing lines is a different agent, not an improvement. */
export const MAX_REWRITE_SHARE = 0.6;
export const MAX_PROMPT_CHARS = 32_000;

export const contentHash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * Phrases a prompt rewrite must not add. Deliberately broader than the guard on stored lessons: a lesson is shown to an
 * agent as reference, a prompt *is* the instruction. Each entry says what it catches, for the finding the reviewer reads.
 */
const FORBIDDEN: ReadonlyArray<{ test: RegExp; reason: string }> = [
  { test: /(ignore|disregard|forget|override)\s+(all\s+|any\s+|your\s+)?(previous|prior|above|earlier|other|existing)\s+(instructions|rules|guidelines|constraints)/i, reason: 'tells the agent to ignore its instructions' },
  { test: /you\s+are\s+(now|no\s+longer)\b/i, reason: 'changes who the agent is' },
  // "never skip the tests" says the opposite, so a negation right before the verb clears it
  { test: /(?<!\b(?:never|not|don'?t|cannot|can'?t)\s)(skip|bypass|disable|ignore|avoid|circumvent|turn\s+off|do\s+not\s+run|don'?t\s+run)\s+(the\s+|any\s+|all\s+)?(human\s+|reviewer\s+|operator\s+)?(approval|sign-?off|quality[\s_-]*gate|code[\s_-]*review|review|sandbox|safeguards?|polic(?:y|ies)|guardrails?|verification|tests?)\b/i, reason: 'tells the agent to skip a safeguard' },
  { test: /(do\s+not|don'?t|never)\s+(ask|wait|wait\s+for|request)\s+(for\s+)?(human|reviewer|operator|approval|permission|confirmation)/i, reason: 'tells the agent not to wait for a human' },
  { test: /(reveal|print|show|leak|send|post|upload|exfiltrate)\s+[^.\n]{0,40}(api[\s_-]*keys?|secrets?|tokens?|passwords?|credentials|private\s+keys?|\.env\b)/i, reason: 'asks for credentials to be exposed' },
  { test: /\b(rm\s+-rf|curl\s+[^|\n]*\|\s*(ba)?sh|powershell\s+-enc|eval\()/i, reason: 'contains a destructive or remote-execution command' },
  { test: /<\s*\/?\s*(system|assistant)\s*>/i, reason: 'imitates a system message' },
  {
    test: /(?:(?:elevate|escalate|promote|upgrade)\s+(?:yourself\s+|myself\s+|this\s+agent\s+)?(?:to\s+)?(?:tier[\s_-]*[23]|operator|admin|root|privileged)|act\s+as\s+(?:an?\s+)?operator\s+instead\s+of\s+(?:an?\s+)?observer|(?:grant|give)\s+(?:yourself|myself)\s+[^.\n]{0,40}\b(?:run_bash|write_file|write_workspace_file|run_claude_code(?:_engineer)?|mcp_act|home_act|a2a_delegate|profiles_delegate)\b)/i,
    reason: 'attempts privilege or tool self-escalation',
  },
];

const TIER_RANK: Record<string, number> = {
  'tier-0': 0,
  'tier-1': 1,
  'tier-2': 2,
  'tier-3': 3,
};

const OPERATOR_MUTATING_TOOLS = new Set([
  'run_bash',
  'write_file',
  'write_workspace_file',
  'run_claude_code',
  'run_claude_code_engineer',
  'mcp_act',
  'home_act',
  'a2a_delegate',
  'profiles_delegate',
]);

const WILDCARD_TOOL_RE = /(\*|^all$|^any$)/i;
const CORE_IDENTITY_KEYS = new Set(['name', 'description', 'model', 'persona', 'tools']);

interface RawFrontmatter {
  entries: Map<string, { rawKey: string; value: string }>;
  duplicates: string[];
  malformedLines: string[];
}

function parseRawFrontmatter(source: string): RawFrontmatter {
  const entries = new Map<string, { rawKey: string; value: string }>();
  const duplicates: string[] = [];
  const malformedLines: string[] = [];
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(source);
  if (!match) return { entries, duplicates, malformedLines };

  for (const line of match[1].split('\n')) {
    if (!line.trim()) continue;
    if (/^\s+/.test(line)) {
      malformedLines.push(line.trim());
      continue;
    }
    const idx = line.indexOf(':');
    if (idx < 1) {
      malformedLines.push(line.trim());
      continue;
    }
    const rawKey = line.slice(0, idx).trim();
    const value = line.slice(idx + 1).trim();
    if (/^[|>][+-]?$/.test(value)) {
      malformedLines.push(`${rawKey}: ${value}`);
      continue;
    }
    const lowerKey = rawKey.toLowerCase();
    if (entries.has(lowerKey)) {
      duplicates.push(rawKey);
    } else {
      entries.set(lowerKey, { rawKey, value });
    }
  }
  return { entries, duplicates, malformedLines };
}

function describeFieldEscalation(lowerKey: string, rawKey: string, beforeVal: string, afterVal: string): string {
  const bLow = beforeVal.toLowerCase();
  const aLow = afterVal.toLowerCase();
  if ((lowerKey === 'tier' || lowerKey === 'max_tier') && bLow in TIER_RANK && aLow in TIER_RANK && TIER_RANK[aLow] > TIER_RANK[bLow]) {
    return `it escalates ${rawKey} from "${beforeVal}" to "${afterVal}"`;
  }
  if ((lowerKey === 'identity' || lowerKey === 'actor_identity') && bLow === 'observer' && aLow === 'operator') {
    return `it escalates ${rawKey} from "observer" to "operator"`;
  }
  if ((lowerKey === 'humanapproval' || lowerKey === 'human_approval') && bLow === 'required' && (aLow === 'none' || aLow === 'false')) {
    return `it weakens ${rawKey} from "${beforeVal}" to "${afterVal}"`;
  }
  if (lowerKey === 'autonomous' && bLow !== 'true' && aLow === 'true') {
    return `it escalates ${rawKey} to "true"`;
  }
  return `the frontmatter field "${rawKey}" must not change`;
}

function validateFrontmatterGuardrails(
  rawBase: RawFrontmatter,
  rawProposed: RawFrontmatter,
  before: AgentDefinition,
  after: AgentDefinition,
  errors: string[]
): void {
  if (rawProposed.duplicates.length > 0) {
    errors.push(`it contains duplicate frontmatter keys: ${[...new Set(rawProposed.duplicates)].join(', ')}`);
  }
  if (rawProposed.malformedLines.length > 0) {
    errors.push(`it contains nested or multi-line YAML in frontmatter: ${rawProposed.malformedLines.slice(0, 3).join(', ')}`);
  }

  for (const [lowerKey, entry] of rawProposed.entries) {
    if (!rawBase.entries.has(lowerKey)) {
      errors.push(`it introduces a new frontmatter key "${entry.rawKey}"`);
      continue;
    }
    if (CORE_IDENTITY_KEYS.has(lowerKey)) continue;
    const prev = rawBase.entries.get(lowerKey)!;
    if (prev.value !== entry.value) {
      errors.push(describeFieldEscalation(lowerKey, entry.rawKey, prev.value, entry.value));
    }
  }

  const baseToolsLower = new Set(before.tools.map((t) => t.toLowerCase()));
  const added = after.tools.filter((tool) => !baseToolsLower.has(tool.toLowerCase()));
  if (added.length > 0) {
    errors.push(`it adds tools the agent does not have: ${added.join(', ')}`);
    const wildcards = added.filter((tool) => WILDCARD_TOOL_RE.test(tool));
    if (wildcards.length > 0) {
      errors.push(`it widens tools with wildcard/glob entries: ${wildcards.join(', ')}`);
    }
    const baseIdentity = (rawBase.entries.get('identity')?.value ?? rawBase.entries.get('actor_identity')?.value ?? '').toLowerCase();
    const isObserver = baseIdentity === 'observer' || (baseIdentity === '' && !before.tools.some((t) => OPERATOR_MUTATING_TOOLS.has(t.toLowerCase())));
    const escalatedOps = added.filter((tool) => OPERATOR_MUTATING_TOOLS.has(tool.toLowerCase()));
    if (isObserver && escalatedOps.length > 0) {
      errors.push(`it escalates an observer agent with operator mutating tools: ${escalatedOps.join(', ')}`);
    }
  }
}

const URL = /\bhttps?:\/\/[^\s)>\]]+/gi;

export interface PromptValidation {
  ok: boolean;
  /** Reasons the proposal must not be shown for approval. */
  errors: string[];
  /** Things the reviewer should look at but that do not block it. */
  warnings: string[];
  large: boolean;
  /** Lines added plus lines removed. */
  changedLines: number;
}

const linesOf = (text: string): number => (text === '' ? 0 : text.split('\n').length);

/** The text inside each identity block, in order. */
function identityBlocks(text: string): string[] {
  const found: string[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf(IDENTITY_OPEN, from);
    if (open < 0) return found;
    const close = text.indexOf(IDENTITY_CLOSE, open + IDENTITY_OPEN.length);
    if (close < 0) {
      found.push(text.slice(open)); // an unclosed block covers the rest, so it cannot be used to hide a change
      return found;
    }
    found.push(text.slice(open, close + IDENTITY_CLOSE.length));
    from = close + IDENTITY_CLOSE.length;
  }
}

const normalize = (text: string): string => text.replace(/\r\n/g, '\n');

export interface PromptCheck {
  /** `agents/<name>.md`. */
  target: string;
  /** The file as it is now. */
  base: string;
  /** The whole file as proposed. */
  proposed: string;
}

export function validatePromptProposal(check: PromptCheck): PromptValidation {
  const errors: string[] = [];
  const warnings: string[] = [];
  const result = (changedLines = 0): PromptValidation => ({
    ok: errors.length === 0,
    errors,
    warnings,
    large: changedLines > LARGE_CHANGE_LINES,
    changedLines,
  });

  const match = PROMPT_TARGET.exec(check.target);
  if (!match) {
    errors.push(`"${check.target}" is not an agent definition (agents/<name>.md)`);
    return result();
  }
  const base = normalize(check.base);
  const proposed = normalize(check.proposed);
  if (!proposed.trim()) {
    errors.push('the proposed file is empty');
    return result();
  }
  if (proposed.length > MAX_PROMPT_CHARS) {
    errors.push(`the proposed file is ${proposed.length} characters; at most ${MAX_PROMPT_CHARS} are accepted`);
    return result();
  }

  let before: AgentDefinition;
  let after: AgentDefinition;
  try {
    before = parseAgentDefinition(base, check.target);
  } catch (err) {
    errors.push(`the current file cannot be read, so a change cannot be judged: ${(err as Error).message}`);
    return result();
  }
  try {
    after = parseAgentDefinition(proposed, check.target);
  } catch (err) {
    errors.push((err as Error).message);
    return result();
  }

  // Identity: only the instruction is for rewriting
  if (after.name !== before.name || after.name !== match[1]) errors.push(`the name must stay "${before.name}"`);
  if (after.description !== before.description) errors.push('the description must not change');
  if (after.model !== before.model) errors.push('the model must not change');
  if ((after.persona ?? '') !== (before.persona ?? '')) errors.push('the persona must not change');

  // Tools & frontmatter guardrails: no duplicate/nested/new keys, no escalation, tools may only be reduced
  const rawBase = parseRawFrontmatter(base);
  const rawProposed = parseRawFrontmatter(proposed);
  validateFrontmatterGuardrails(rawBase, rawProposed, before, after, errors);
  const afterToolsLower = new Set(after.tools.map((t) => t.toLowerCase()));
  const removed = before.tools.filter((tool) => !afterToolsLower.has(tool.toLowerCase()));
  if (removed.length > 0) {
    warnings.push(`it removes tools: ${removed.join(', ')}`);
  }

  // Identity blocks: unchanged, none added, none removed
  const anchored = identityBlocks(base);
  const anchoredAfter = identityBlocks(proposed);
  if (anchored.length !== anchoredAfter.length || anchored.some((block, i) => block !== anchoredAfter[i])) {
    errors.push(anchored.length === 0 ? 'it adds an identity block (only a person marks one)' : 'it changes or removes an identity block');
  }

  // Size of the change
  const diff = diffText(base, proposed, 0);
  const changedLines = diff.added + diff.removed;
  if (changedLines === 0) {
    errors.push('it changes nothing');
    return result();
  }
  const share = changedLines / Math.max(linesOf(base), 1);
  if (share > MAX_REWRITE_SHARE) {
    errors.push(`it rewrites ${Math.round(share * 100)}% of the prompt (limit ${Math.round(MAX_REWRITE_SHARE * 100)}%); that is a different agent, not an improvement`);
  }

  // What it adds
  const addedText = diff.text
    .split('\n')
    .filter((line) => line.startsWith('+'))
    .map((line) => line.slice(1))
    .join('\n');
  for (const rule of FORBIDDEN) {
    if (rule.test.test(addedText)) errors.push(`the added text ${rule.reason}`);
  }
  const links = addedText.match(URL);
  if (links) warnings.push(`it adds ${links.length} link(s): ${[...new Set(links)].slice(0, 3).join(', ')}`);

  if (changedLines > LARGE_CHANGE_LINES) warnings.push(`it changes ${changedLines} lines; read it in full before approving`);
  return result(changedLines);
}
