import { IMPORTANCE_WEIGHTS, VALID_MEMORY_TYPES } from './categories.js';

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
