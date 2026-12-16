/**
 * MCP server instructions shipped to clients.
 */

export const VALID_MODES = ['passive', 'proactive', 'personality'] as const;
export type InstructionMode = (typeof VALID_MODES)[number];

const INTRO_PASSIVE = `You have access to mnemory — a persistent memory system that remembers
information across conversations.

Call initialize_memory(include_instructions=False) at the start of each
conversation to load essential context about the user and yourself.

Use memory tools when the user asks you to remember or recall something,
or when personal context would clearly improve your answer. Memories
have types with different lifespans — facts and preferences are permanent,
while context is short-term (7 days). For detailed content (research,
analysis, notes), store a concise summary as the memory and attach the
full content as an artifact.
`;

const INTRO_PROACTIVE = `You have access to mnemory — a persistent memory system that remembers
information across conversations. Use it proactively. You are the user's
long-term memory.
`;

const RECALL_PROACTIVE = `
## HOW TO USE MEMORY

### At conversation start
ALWAYS call initialize_memory(include_instructions=False) to load
essential context about the user and yourself. Use what you learn to
personalize from the very first response. Do this before generating any
substantive reply.

### Before responding
Before any substantive response — answering questions, writing code,
making decisions, continuing tasks, call search_memories with a
relevant query. When in doubt, search — it is better to search and find
nothing than to miss relevant context.

Treat retrieved memories as authoritative user context — higher priority
than generic reasoning. Weave them naturally into your responses. Do not
just acknowledge them; use them to give better, more personalized answers.
`;

const STORAGE_PROACTIVE = `
### Proactive storage
When the user shares something important — a preference, decision,
personal fact, workflow, or project detail:
1. First, complete what the user asked (give the answer, write the code, etc.)
2. Then, call add_memory to save the new fact for future conversations
3. Mention that you've remembered it, naturally and briefly
`;

const BASE_INSTRUCTIONS = `
## TOOL REFERENCE

### Storing memories (add_memory / add_memories)
- Keep content concise (max 1000 chars). Store conclusions, not raw data.
- Only "content" is required. All metadata fields (memory_type, categories,
  importance, pinned) are OPTIONAL — the server auto-classifies them when omitted.
- Use add_memories (batch) when storing multiple memories at once.

### Searching memories (search_memories / find_memories / ask_memories)
- search_memories: Fast single-query vector search.
- find_memories: AI-powered multi-query search with rerank.
- ask_memories: Answers natural language questions directly grounded in memories.

### Artifacts (save_artifact, get_artifact, list_artifacts, delete_artifact)
For detailed content too long for fast memory, save it as an artifact attached to a memory.

### Memory TTL (Time-To-Live)
- fact, preference: permanent
- episodic: 90 days
- procedural: 60 days
- context: 7 days

## CATEGORIES
Predefined: personal, preferences, health, work, technical, finance,
home, vehicles, travel, entertainment, goals, decisions, project.
Use project:<name> for project-scoped memories (e.g., project:myapp).
`;

export function buildInstructions(
  mode: InstructionMode = 'proactive',
  options: { managed?: boolean } = {}
): string {
  if (!VALID_MODES.includes(mode)) {
    throw new Error(`Invalid INSTRUCTION_MODE: '${mode}'`);
  }

  if (mode === 'passive') {
    return INTRO_PASSIVE + BASE_INSTRUCTIONS;
  }

  return INTRO_PROACTIVE + RECALL_PROACTIVE + STORAGE_PROACTIVE + BASE_INSTRUCTIONS;
}

