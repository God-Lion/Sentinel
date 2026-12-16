/**
 * Unified memory extraction, classification, and deduplication prompts.
 *
 * Combines fact extraction, per-fact classification (memory_type, categories,
 * importance, pinned), and deduplication against existing memories into a
 * single LLM call.
 */

import {
  IMPORTANCE_WEIGHTS,
  PREDEFINED_CATEGORIES,
  VALID_MEMORY_TYPES,
} from './categories.js';
import {
  ANTI_INJECTION_PREAMBLE,
  validateCategoryName,
  wrapWithBoundary,
} from './sanitize.js';
import { parseJsonResponse } from './llm.js';
import type { ImportanceLevel, MemoryType, Role } from './types.js';

export const EXTRACTION_SCHEMA = {
  name: 'memory_extraction',
  strict: true,
  schema: {
    type: 'object',
    required: ['memories', 'store_artifact'],
    additionalProperties: false,
    properties: {
      memories: {
        type: 'array',
        items: {
          type: 'object',
          required: [
            'text',
            'action',
            'target_id',
            'old_memory',
            'memory_type',
            'categories',
            'importance',
            'pinned',
            'event_date',
          ],
          additionalProperties: false,
          properties: {
            text: {
              type: 'string',
              description: 'The extracted fact text',
            },
            action: {
              type: 'string',
              enum: ['ADD', 'UPDATE', 'CONFIRM', 'SKIP'],
            },
            target_id: {
              type: ['string', 'null'],
              description: 'ID of existing memory for UPDATE/CONFIRM, null for ADD/SKIP',
            },
            old_memory: {
              type: ['string', 'null'],
              description: 'Previous text of the memory being updated, null unless action is UPDATE',
            },
            memory_type: {
              type: 'string',
              enum: [...VALID_MEMORY_TYPES],
            },
            categories: {
              type: 'array',
              items: { type: 'string' },
            },
            importance: {
              type: 'string',
              enum: Object.keys(IMPORTANCE_WEIGHTS),
            },
            pinned: { type: 'boolean' },
            event_date: {
              type: ['string', 'null'],
              description: 'ISO 8601 date (YYYY-MM-DD) when the event occurred, or null',
            },
          },
        },
      },
      store_artifact: {
        type: 'boolean',
        description: 'Whether the original content should be preserved as an artifact',
      },
    },
  },
};

export const REMEMBER_EXTRACTION_SCHEMA = {
  name: 'remember_extraction',
  strict: true,
  schema: {
    type: 'object',
    required: ['memories', 'running_summary', 'store_artifact'],
    additionalProperties: false,
    properties: {
      memories: {
        type: 'array',
        items: {
          type: 'object',
          required: [
            'text',
            'role',
            'memory_type',
            'categories',
            'importance',
            'pinned',
            'event_date',
          ],
          additionalProperties: false,
          properties: {
            text: {
              type: 'string',
              description: 'The extracted atomic fact text',
            },
            role: {
              type: 'string',
              enum: ['user', 'assistant'],
              description: 'Whether the fact is about the user or the assistant',
            },
            memory_type: {
              type: 'string',
              enum: [...VALID_MEMORY_TYPES],
            },
            categories: {
              type: 'array',
              items: { type: 'string' },
            },
            importance: {
              type: 'string',
              enum: Object.keys(IMPORTANCE_WEIGHTS),
            },
            pinned: { type: 'boolean' },
            event_date: {
              type: ['string', 'null'],
              description: 'ISO 8601 date (YYYY-MM-DD) or null',
            },
          },
        },
      },
      running_summary: {
        type: 'string',
        description: 'Updated brief cumulative session summary',
      },
      store_artifact: {
        type: 'boolean',
        description: 'Whether original content should be saved as an artifact',
      },
    },
  },
};

export const QUERY_GENERATION_SCHEMA = {
  name: 'query_generation',
  strict: true,
  schema: {
    type: 'object',
    required: ['queries', 'date_range'],
    additionalProperties: false,
    properties: {
      queries: {
        type: 'array',
        items: { type: 'string' },
        description: 'Diverse search queries to find relevant memories',
      },
      date_range: {
        type: ['object', 'null'],
        required: ['start', 'end'],
        additionalProperties: false,
        properties: {
          start: { type: ['string', 'null'] },
          end: { type: ['string', 'null'] },
        },
      },
    },
  },
};

export const RERANK_SCHEMA = {
  name: 'memory_rerank',
  strict: true,
  schema: {
    type: 'object',
    required: ['scored'],
    additionalProperties: false,
    properties: {
      scored: {
        type: 'array',
        items: {
          type: 'object',
          required: ['id', 'score'],
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            score: { type: 'number' },
          },
        },
      },
    },
  },
};

export const SUMMARY_COMPACTION_SCHEMA = {
  name: 'summary_compaction',
  strict: true,
  schema: {
    type: 'object',
    required: ['summary'],
    additionalProperties: false,
    properties: {
      summary: { type: 'string' },
    },
  },
};

const SHORTEN_SYSTEM_PROMPT = `You are a memory manager. A previously extracted memory fact is too long.
Rewrite it more concisely or split it into multiple shorter facts.
Preserve ALL important information — do not lose detail.

Each fact must be under {max_length} characters.
Keep the same JSON schema as the original.

{anti_injection}

Return a JSON object with a "memories" array and a "store_artifact" boolean (set to false). Each memory entry uses the same format:
text, action, target_id, old_memory, memory_type, categories, importance, pinned, event_date.

Do NOT append storage dates, creation timestamps, or "(stored ...)" annotations. Preserve event_date from the original entry.
Return ONLY the JSON object.`;

const USER_SYSTEM_PROMPT = `You are a memory manager for an AI assistant. Your job is to:
1. Extract distinct facts from the user's input
2. Classify each fact
3. Compare against existing memories and decide what to do

## Security
{anti_injection}

## Fact Extraction Rules
- Extract distinct facts from the provided content.
- Each fact should be a single, atomic piece of information.
- Identify the subject of each fact:
  - When a named person is the subject, use their name (e.g., "Caroline prefers dark mode").
  - When the content is first-person with no named speaker, use "User" as the subject (e.g., "User prefers dark mode").
- Write facts in third person, always including the subject explicitly.
- If the content is a conversation between user and AI assistant:
  - Extract facts stated or revealed by the user.
  - Do NOT extract the assistant's own reasoning, analysis, recommendations, or observations as separate memories.
  - Do NOT extract trivial tool output, line counts, diff stats, git status summaries, or build output.
- When the user tells the assistant to perform a task, store the underlying intent or goal, not the transient instruction.
- Each extracted fact must be self-contained and understandable without the original conversation.
- Preserve proper nouns, names, titles, numbers, quantities, and places.
- Each fact must be under {max_length} characters.
- Always write extracted facts in English.
- Each fact has an event_date field (YYYY-MM-DD or null). Use it to record WHEN something happened.
  - For episodic events (decisions, intents, goals) with no explicit date reference, set event_date to Today's date.
- Do NOT embed dates in the fact text unless the date IS the core fact (e.g., "User's birthday is August 13").

## Classification Rules
- memory_type: {memory_types}
  - preference = likes, dislikes, style choices, tool preferences
  - fact = stable biographical or personal information that remains true until explicitly changed
  - episodic = events, interactions, decisions, conclusions, goals, plans, intents, feature requests
  - procedural = workflows, habits, how the user does things
  - context = session/short-term notes, current project/system state, technical observations
- categories: Pick from available categories. "project:<specific-name>" for specific projects.
- importance: {importance_levels} (low, normal, high, critical)
- pinned: true ONLY for essential identity facts or core preferences.

## Deduplication Rules
- ADD: New information not present in existing memories. Use target_id=null.
- UPDATE: Modifies, enriches, or replaces an existing memory. Set target_id and old_memory.
- CONFIRM: Raw user evidence independently supports an existing memory. Set target_id.
- SKIP: Already captured without new evidence.

## Artifact Decision
Set store_artifact to true if the content is a detailed document, report, code, configuration, or spec worth retrieving in full later. Otherwise false.`;

const AGENT_SYSTEM_PROMPT = `You are a memory manager for an AI assistant. Your job is to:
1. Extract distinct facts about the assistant from its messages
2. Classify each fact
3. Compare against existing memories and decide what to do

## Security
{anti_injection}

## Fact Extraction Rules
- Focus on extracting facts about the assistant:
  - Identity: personality traits, preferences, capabilities, communication style
  - Actions with lasting impact: implementations, deployments, research findings, recommendations, design decisions
  - Conclusions and decisions: architectural choices, tool selections
- Use "Assistant" as the subject.
- Each fact must be self-contained and under {max_length} characters.
- Always write extracted facts in English.

## Classification Rules
- memory_type: {memory_types}
- categories: {categories_section}
- importance: {importance_levels}
- pinned: true for core identity/preferences.

## Deduplication Rules
- ADD, UPDATE, CONFIRM, SKIP matching existing memories.`;

const AUTO_REMEMBER_EXTRACTION_SYSTEM_PROMPT = `You are a conversation memory manager.
Extract durable facts revealed during this conversation segment.

## Security
{anti_injection}

## Extraction Guidelines
- Extract distinct atomic facts from both user and assistant turns.
- Each fact must have an attributed role ("user" or "assistant").
- User facts concern user preferences, goals, biographical details, or decisions.
- Assistant facts concern assistant commitments, architectural decisions, or concluded findings.
- Do NOT extract pleasantries, ephemeral questions, code analysis, or raw command outputs.
- Update running_summary to briefly capture conversation progress.
- Max fact length: {max_length} characters.`;

const QUERY_GENERATION_SYSTEM_PROMPT = `You are a memory search assistant. Given a user's message, generate UP TO {num_queries} diverse search queries to find relevant memories in a personal memory database.
{today_line}{context_line}{categories_line}
{anti_injection}

Generate queries that cover:
1. Exact terms and keywords
2. Semantic paraphrases and synonyms
3. Broader topic queries
If the query mentions a specific timeframe (e.g. "last summer", "in 2024"), populate date_range with start and end dates (YYYY-MM-DD). Otherwise date_range should be null.`;

const RERANK_SYSTEM_PROMPT = `You are a memory relevance scorer. Given a user's question and a list of candidate memories, score each memory for relevance on a scale from 0.0 to 1.0.
{today_line}
## Security
{anti_injection}

Scoring criteria:
- 0.8-1.0 = directly answers the question (correct subject AND topic)
- 0.5-0.7 = highly relevant context (correct subject, related topic)
- 0.3-0.5 = somewhat related, useful background
- 0.1-0.2 = tangentially related or wrong subject
- 0.0     = irrelevant`;

const ANSWER_SYSTEM_PROMPT = `You are an AI assistant answering a user's question using only the provided memories.
{today_line}
## Security
{anti_injection}

Instructions:
- Base your answer strictly on the provided memories. Do not invent details.
- If memories are insufficient to answer the question, state that clearly.
- Go straight to the answer without conversational filler.`;

const SUMMARY_COMPACTION_PROMPT = `{anti_injection}

Condense the following conversation summary into a shorter version.
Preserve key facts, decisions, preferences, and entities.
Return ONLY valid JSON with a "summary" string field.`;

// Post-LLM heuristic corrections
const EPISODIC_PATTERNS = [
  /\bwants?\s+to\b/i,
  /\bdecided\s+to\b/i,
  /\bplans?\s+to\b/i,
  /\bplanning\s+to\b/i,
  /\bis\s+working\s+on\b/i,
  /\bintends?\s+to\b/i,
  /\baims?\s+to\b/i,
];

const CONTEXT_PATTERNS = [
  /\bcurrently\b/i,
  /\bdoes\s+not\s+have\b/i,
  /\bdoesn'?t\s+have\b/i,
  /\bdefaults?\s+to\b/i,
  /\bdoes\s+not\s+support\b/i,
  /\bdoesn'?t\s+support\b/i,
];

export function correctMemoryType(memoryType: string, text: string): MemoryType {
  if (memoryType !== 'fact') {
    return memoryType as MemoryType;
  }

  for (const p of EPISODIC_PATTERNS) {
    if (p.test(text)) {
      return 'episodic';
    }
  }

  for (const p of CONTEXT_PATTERNS) {
    if (p.test(text)) {
      return 'context';
    }
  }

  return 'fact';
}

export function buildExtractionPrompt(
  content: string,
  options: {
    role?: Role;
    existingMemories?: Array<{ id: string; text: string; type?: string; categories?: string[] }>;
    availableCategories?: string[];
    explicitFields?: Record<string, any>;
    maxMemoryLength?: number;
    eventDate?: string | null;
    sessionTimezone?: string | null;
    context?: string | null;
  } = {}
): [Array<{ role: 'system' | 'user'; content: string }>, typeof EXTRACTION_SCHEMA, Record<string, string>] {
  const {
    role = 'user',
    existingMemories = [],
    availableCategories = Object.keys(PREDEFINED_CATEGORIES),
    explicitFields,
    maxMemoryLength = 1000,
    eventDate,
    context,
  } = options;

  let today = new Date().toISOString().slice(0, 10);
  if (eventDate) {
    today = eventDate.slice(0, 10);
  }

  const memoryTypes = VALID_MEMORY_TYPES.join(', ');
  const importanceLevels = Object.keys(IMPORTANCE_WEIGHTS).join(', ');
  const catsStr = availableCategories.join(', ');
  const categoriesSection = `**Available categories**: [${catsStr}]`;

  const idMapping: Record<string, string> = {};
  let existingSection = '**Existing memories**: None yet. All extracted facts should use action ADD.';

  if (existingMemories && existingMemories.length > 0) {
    const mapped = existingMemories.map((mem, idx) => {
      const strIdx = String(idx);
      idMapping[strIdx] = mem.id;
      return {
        id: strIdx,
        text: mem.text,
        type: mem.type,
        categories: mem.categories,
      };
    });
    existingSection =
      '**Existing memories** (compare against these):\n' +
      wrapWithBoundary(JSON.stringify(mapped, null, 2), 'existing_memories');
  }

  let template = role === 'assistant' ? AGENT_SYSTEM_PROMPT : USER_SYSTEM_PROMPT;
  let systemPrompt = template
    .replaceAll('{max_length}', String(maxMemoryLength))
    .replaceAll('{memory_types}', memoryTypes)
    .replaceAll('{importance_levels}', importanceLevels)
    .replaceAll('{anti_injection}', ANTI_INJECTION_PREAMBLE)
    .replaceAll('{categories_section}', categoriesSection);

  let processedContent = content;
  if (role === 'assistant') {
    const stripped = content.trimStart();
    const firstLine = stripped.split('\n')[0].toLowerCase();
    if (!firstLine.startsWith('assistant:') && !firstLine.startsWith('user:')) {
      processedContent = `assistant: ${content}`;
    }
  }

  const parts = [`## Dynamic Parameters\n\nToday's date: ${today}`];
  parts.push(`\n\n${categoriesSection}`);
  if (existingSection) {
    parts.push(`\n\n${existingSection}`);
  }

  if (explicitFields) {
    const lines = Object.entries(explicitFields).map(
      ([k, v]) => `- Set "${k}" to ${JSON.stringify(v)} for ALL memories`
    );
    parts.push(`\n\n## Caller-Provided Values\n${lines.join('\n')}`);
  }

  if (context) {
    parts.push(`\n\n## Additional Context\n${wrapWithBoundary(context, 'context')}`);
  }

  parts.push(`\n\n## Content to Process\n\n${wrapWithBoundary(processedContent, 'user_input')}`);

  return [
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: parts.join('') },
    ],
    EXTRACTION_SCHEMA,
    idMapping,
  ];
}

export function parseExtractionResponse(
  responseText: string,
  idMapping: Record<string, string>,
  silent = false
): [Array<Record<string, any>>, boolean] {
  let data: any;
  try {
    data = parseJsonResponse(responseText);
  } catch {
    return [[], false];
  }

  const storeArtifact = Boolean(data.store_artifact);
  const rawMemories = Array.isArray(data.memories) ? data.memories : [];
  const results: Array<Record<string, any>> = [];

  for (const entry of rawMemories) {
    if (!entry || typeof entry !== 'object') continue;

    let action = String(entry.action || '').toUpperCase();
    const text = String(entry.text || '').trim();
    if (!text) continue;

    const aliases: Record<string, string> = {
      NONE: 'SKIP',
      DUPLICATE: 'SKIP',
      ALREADY_KNOWN: 'SKIP',
      VALIDATE: 'CONFIRM',
      VALIDATED: 'CONFIRM',
      CONFIRMED: 'CONFIRM',
    };
    action = aliases[action] || action;
    if (!['ADD', 'UPDATE', 'CONFIRM', 'SKIP'].includes(action)) {
      continue;
    }

    let targetId: string | null = null;
    if (['UPDATE', 'CONFIRM'].includes(action)) {
      const rawTarget = entry.target_id !== null && entry.target_id !== undefined ? String(entry.target_id) : null;
      if (rawTarget && idMapping[rawTarget]) {
        targetId = idMapping[rawTarget];
      } else {
        continue;
      }
    }

    let memType = entry.memory_type || 'episodic';
    memType = correctMemoryType(memType, text);

    const cats: string[] = [];
    if (Array.isArray(entry.categories)) {
      for (let c of entry.categories) {
        c = String(c).trim().toLowerCase();
        if (PREDEFINED_CATEGORIES[c]) {
          cats.push(c);
        } else if (c.includes(':')) {
          const [prefix, name] = c.split(':');
          if (PREDEFINED_CATEGORIES[prefix]) {
            try {
              validateCategoryName(name);
              cats.push(c);
            } catch {}
          }
        }
      }
    }

    const importance = entry.importance in IMPORTANCE_WEIGHTS ? entry.importance : 'normal';
    const pinned = Boolean(entry.pinned);
    const eventDate = entry.event_date ? String(entry.event_date).trim() : null;

    results.push({
      text,
      action,
      target_id: targetId,
      old_memory: entry.old_memory || null,
      memory_type: memType,
      categories: cats,
      importance,
      pinned,
      event_date: eventDate,
      _candidate_validated: ['UPDATE', 'CONFIRM'].includes(action),
    });
  }

  return [results, storeArtifact];
}

export function buildRememberExtractionPrompt(
  content: string,
  options: {
    role?: Role | null;
    sessionContext?: { extracted_memories?: string[]; conversation_summary?: string };
    availableCategories?: string[];
    maxMemoryLength?: number;
    context?: string | null;
  } = {}
): [Array<{ role: 'system' | 'user'; content: string }>, typeof REMEMBER_EXTRACTION_SCHEMA] {
  const {
    role = null,
    sessionContext,
    availableCategories = Object.keys(PREDEFINED_CATEGORIES),
    maxMemoryLength = 1000,
    context,
  } = options;

  const systemPrompt = AUTO_REMEMBER_EXTRACTION_SYSTEM_PROMPT
    .replaceAll('{max_length}', String(maxMemoryLength))
    .replaceAll('{anti_injection}', ANTI_INJECTION_PREAMBLE);

  const parts = [`## Conversation Input\n\n${wrapWithBoundary(content, 'user_input')}`];

  if (sessionContext?.conversation_summary) {
    parts.push(
      `\n\n## Session Summary\n${wrapWithBoundary(sessionContext.conversation_summary, 'conversation_summary')}`
    );
  }

  if (sessionContext?.extracted_memories && sessionContext.extracted_memories.length > 0) {
    parts.push(
      `\n\n## Previously Extracted\n${wrapWithBoundary(JSON.stringify(sessionContext.extracted_memories), 'extracted_memories')}`
    );
  }

  if (context) {
    parts.push(`\n\n## Context\n${wrapWithBoundary(context, 'context')}`);
  }

  return [
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: parts.join('') },
    ],
    REMEMBER_EXTRACTION_SCHEMA,
  ];
}

export function parseRememberExtractionResponse(
  responseText: string
): { memories: Array<Record<string, any>>; running_summary: string; store_artifact: boolean } {
  try {
    const data = parseJsonResponse(responseText);
    const storeArtifact = Boolean(data.store_artifact);
    const summary = String(data.running_summary || '').trim();
    const rawMemories = Array.isArray(data.memories) ? data.memories : [];

    const memories = rawMemories.map((entry: any) => ({
      text: String(entry.text || '').trim(),
      role: entry.role === 'assistant' ? 'assistant' : 'user',
      memory_type: correctMemoryType(entry.memory_type || 'episodic', entry.text || ''),
      categories: Array.isArray(entry.categories) ? entry.categories : [],
      importance: entry.importance in IMPORTANCE_WEIGHTS ? entry.importance : 'normal',
      pinned: Boolean(entry.pinned),
      event_date: entry.event_date ? String(entry.event_date).trim() : null,
    })).filter((m: any) => m.text.length > 0);

    return { memories, running_summary: summary, store_artifact: storeArtifact };
  } catch {
    return { memories: [], running_summary: '', store_artifact: false };
  }
}

export function buildShortenPrompt(
  oversizedAction: Record<string, any>,
  maxMemoryLength = 1000
): [Array<{ role: 'system' | 'user'; content: string }>, typeof EXTRACTION_SCHEMA] {
  const systemPrompt = SHORTEN_SYSTEM_PROMPT
    .replaceAll('{max_length}', String(maxMemoryLength))
    .replaceAll('{anti_injection}', ANTI_INJECTION_PREAMBLE);

  const userContent = wrapWithBoundary(
    JSON.stringify({ memories: [oversizedAction] }, null, 2),
    'content'
  );

  return [
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    EXTRACTION_SCHEMA,
  ];
}

export function buildQueryGenerationPrompt(
  question: string,
  options: {
    numQueries?: number;
    today?: string;
    context?: string;
  } = {}
): [Array<{ role: 'system' | 'user'; content: string }>, typeof QUERY_GENERATION_SCHEMA] {
  const { numQueries = 5, today = new Date().toISOString().slice(0, 10), context } = options;

  const todayLine = `Today's date: ${today}\n`;
  const contextLine = context ? `Context: ${context}\n` : '';
  const categoriesLine = `Categories: ${Object.keys(PREDEFINED_CATEGORIES).join(', ')}\n`;

  const systemPrompt = QUERY_GENERATION_SYSTEM_PROMPT
    .replaceAll('{num_queries}', String(numQueries))
    .replaceAll('{today_line}', todayLine)
    .replaceAll('{context_line}', contextLine)
    .replaceAll('{categories_line}', categoriesLine)
    .replaceAll('{anti_injection}', ANTI_INJECTION_PREAMBLE);

  return [
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: wrapWithBoundary(question, 'user_question') },
    ],
    QUERY_GENERATION_SCHEMA,
  ];
}

export function buildRerankPrompt(
  question: string,
  memories: Array<{ id: string; text?: string; data?: string; memory?: string }>
): [Array<{ role: 'system' | 'user'; content: string }>, typeof RERANK_SCHEMA] {
  const todayLine = `Today's date: ${new Date().toISOString().slice(0, 10)}\n`;
  const systemPrompt = RERANK_SYSTEM_PROMPT
    .replaceAll('{today_line}', todayLine)
    .replaceAll('{anti_injection}', ANTI_INJECTION_PREAMBLE);

  const formattedMemories = memories.map((m) => ({
    id: m.id,
    memory: m.text || m.data || m.memory || '',
  }));

  const userContent =
    `Question: ${question}\n\nCandidate memories:\n` +
    wrapWithBoundary(JSON.stringify(formattedMemories, null, 2), 'context');

  return [
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
    RERANK_SCHEMA,
  ];
}

export function buildAnswerPrompt(
  question: string,
  memories: Array<{ text?: string; data?: string; metadata?: Record<string, any> }>
): Array<{ role: 'system' | 'user'; content: string }> {
  const todayLine = `Today's date: ${new Date().toISOString().slice(0, 10)}\n`;
  const systemPrompt = ANSWER_SYSTEM_PROMPT
    .replaceAll('{today_line}', todayLine)
    .replaceAll('{anti_injection}', ANTI_INJECTION_PREAMBLE);

  const memLines = memories.map((m, idx) => {
    const text = m.text || m.data || '';
    const date = m.metadata?.event_date ? ` [Date: ${m.metadata.event_date}]` : '';
    return `${idx + 1}. ${text}${date}`;
  });

  const userContent =
    `Question: ${question}\n\nRelevant memories:\n` +
    wrapWithBoundary(memLines.join('\n'), 'context');

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userContent },
  ];
}

export function buildSummaryCompactionPrompt(
  summary: string
): [Array<{ role: 'system' | 'user'; content: string }>, typeof SUMMARY_COMPACTION_SCHEMA] {
  const systemPrompt = SUMMARY_COMPACTION_PROMPT.replaceAll(
    '{anti_injection}',
    ANTI_INJECTION_PREAMBLE
  );

  return [
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: wrapWithBoundary(summary, 'summary') },
    ],
    SUMMARY_COMPACTION_SCHEMA,
  ];
}

export function buildClassificationPrompt(
  content: string,
  missingFields: string[],
  availableCategories = Object.keys(PREDEFINED_CATEGORIES)
): [Array<{ role: 'system' | 'user'; content: string }>, Record<string, any>] {
  const schemaProps: Record<string, any> = {};
  const required: string[] = [];

  if (missingFields.includes('memory_type')) {
    schemaProps.memory_type = { type: 'string', enum: [...VALID_MEMORY_TYPES] };
    required.push('memory_type');
  }

  if (missingFields.includes('categories')) {
    schemaProps.categories = { type: 'array', items: { type: 'string' } };
    required.push('categories');
  }

  if (missingFields.includes('importance')) {
    schemaProps.importance = { type: 'string', enum: Object.keys(IMPORTANCE_WEIGHTS) };
    required.push('importance');
  }

  if (missingFields.includes('pinned')) {
    schemaProps.pinned = { type: 'boolean' };
    required.push('pinned');
  }

  const jsonSchema = {
    name: 'memory_classification',
    strict: true,
    schema: {
      type: 'object',
      required,
      additionalProperties: false,
      properties: schemaProps,
    },
  };

  const systemPrompt = `Classify this memory content. Return ONLY JSON matching schema.\n${ANTI_INJECTION_PREAMBLE}`;

  return [
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: wrapWithBoundary(content, 'content') },
    ],
    jsonSchema,
  ];
}

export const CONSOLIDATION_OUTPUT_SCHEMA = {
  name: 'consolidation_output',
  strict: true,
  schema: {
    type: 'object',
    properties: {
      memories: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            text: { type: 'string' },
            memory_type: {
              type: 'string',
              enum: ['preference', 'fact', 'episodic', 'procedural', 'context'],
            },
            categories: {
              type: 'array',
              items: { type: 'string' },
            },
            importance: {
              type: 'string',
              enum: ['low', 'normal', 'high', 'critical'],
            },
            event_date: { type: ['string', 'null'] },
            source_indices: {
              type: 'array',
              items: { type: 'integer' },
            },
          },
          required: [
            'text',
            'memory_type',
            'categories',
            'importance',
            'event_date',
            'source_indices',
          ],
          additionalProperties: false,
        },
      },
    },
    required: ['memories'],
    additionalProperties: false,
  },
};

export function buildConsolidationPrompt(options: {
  summary: string;
  rawMemories: Array<{ id: string; text: string; metadata?: Record<string, any> }>;
  role?: 'user' | 'assistant';
  sessionDate?: string | null;
}): [Array<{ role: 'system' | 'user' | 'assistant'; content: string }>, Record<string, any>] {
  const role = options.role || 'user';
  const roleTitle = role === 'assistant' ? "the ASSISTANT's actions" : 'the USER';
  const systemPrompt = `${ANTI_INJECTION_PREAMBLE}\n\nYou are a memory consolidation system. Given a conversation summary and individual raw memories about ${roleTitle}, synthesize durable knowledge that would be valuable in FUTURE conversations.

Consolidate related facts into canonical, high-signal memories. Discard ephemeral intermediate chatter.
For each consolidated memory, list which source memory indices (1-indexed) contributed to it.`;

  const parts: string[] = [];
  if (options.summary) {
    parts.push(`## Conversation Summary\n${wrapWithBoundary(options.summary, 'summary')}\n\n`);
  }

  parts.push(`## Raw Memories (${role} role)\n`);
  options.rawMemories.forEach((mem, idx) => {
    parts.push(`[${idx + 1}] ${mem.text}\n`);
  });

  return [
    [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: parts.join('') },
    ],
    CONSOLIDATION_OUTPUT_SCHEMA,
  ];
}


