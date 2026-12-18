/**
 * Configuration management for mnemory-ts.
 *
 * All settings are loaded from environment variables with sensible defaults.
 * Defaults match the Python implementation for full compatibility.
 */

import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { z } from 'zod';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

function envStr(key: string, defaultValue = ''): string {
  return process.env[key] ?? defaultValue;
}

function envInt(key: string, defaultValue: number): number {
  const val = process.env[key];
  if (val === undefined || val === '') return defaultValue;
  const parsed = parseInt(val, 10);
  return isNaN(parsed) ? defaultValue : parsed;
}

function envIntOrNull(key: string, defaultValue: number | null = null): number | null {
  const val = process.env[key];
  if (!val || val === '' || val.toLowerCase() === 'null' || val.toLowerCase() === 'none') {
    return defaultValue;
  }
  const parsed = parseInt(val, 10);
  return isNaN(parsed) ? defaultValue : parsed;
}

function envFloat(key: string, defaultValue: number): number {
  const val = process.env[key];
  if (val === undefined || val === '') return defaultValue;
  const parsed = parseFloat(val);
  return isNaN(parsed) ? defaultValue : parsed;
}

function envBool(key: string, defaultValue = false): boolean {
  const val = process.env[key];
  if (val === undefined || val === '') return defaultValue;
  return ['true', '1', 'yes'].includes(val.toLowerCase());
}

function getDataDir(): string {
  const custom = process.env.DATA_DIR;
  if (custom) return custom;
  return path.join(os.homedir(), '.mnemory');
}

function getLlmApiKey(): string {
  return envStr('LLM_API_KEY') || envStr('OPENAI_API_KEY');
}

function getEmbedApiKey(): string {
  return envStr('EMBED_API_KEY') || getLlmApiKey();
}

function getLlmBaseUrl(): string {
  return envStr('LLM_BASE_URL') || envStr('OPENAI_API_BASE') || 'https://api.openai.com/v1';
}

function parseApiKeys(raw: string): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) {
      throw new Error('MCP_API_KEYS must be a JSON object');
    }
    return parsed;
  } catch (err: any) {
    throw new Error(`MCP_API_KEYS is not valid JSON: ${err.message}`);
  }
}

export interface VectorConfig {
  qdrant_host: string;
  qdrant_port: number;
  qdrant_api_key: string;
  collection_name: string;
  qdrant_path: string;
  is_remote: boolean;
}

export interface LLMConfig {
  model: string;
  base_url: string;
  api_key: string;
  temperature: number;
  reasoning_effort: string | null;
}

export interface EmbedConfig {
  model: string;
  base_url: string;
  api_key: string;
  dims: number;
}

export interface ArtifactConfig {
  backend: 'filesystem' | 's3';
  s3_endpoint: string;
  s3_access_key: string;
  s3_secret_key: string;
  s3_bucket: string;
  s3_region: string;
  filesystem_path: string;
}

export interface ServerConfig {
  host: string;
  port: number;
  api_key: string;
  api_keys: Record<string, string>;
  jwt_public_key: string;
  jwks_url: string;
  enable_delete_all: boolean;
  instruction_mode: 'passive' | 'proactive' | 'personality';
  mgmt_port: number;
  mgmt_host: string;
  enable_metrics: boolean;
  metrics_cache_ttl: number;
  download_token_ttl: number;
  download_token_max_ttl: number;
  base_url: string;
  exchange_cookie_secure: boolean;
  has_mgmt_port: boolean;
}

export interface MemoryConfig {
  max_memory_length: number;
  max_artifact_size: number;
  max_core_context_length: number;
  default_recent_days: number;
  recent_limit_user: number;
  recent_limit_agent: number;
  auto_classify: boolean;
  classify_cache_ttl: number;
  core_memories_cache_ttl: number;
  core_top_memories: number;
  core_min_importance: string;
  core_max_per_section: number;
  core_recent_min_importance: string;
  ttl_fact: number | null;
  ttl_preference: number | null;
  ttl_episodic: number | null;
  ttl_procedural: number | null;
  ttl_context: number | null;
  track_memory_access: boolean;
  validation_enabled: boolean;
  validation_max_score_roots: number;
  validation_max_score_boost: number;
  validation_ttl_multiplier: number;
  slow_decay_enabled: boolean;
  slow_decay_half_life_days: number;
  slow_decay_score_floor: number;
  slow_decay_validation_half_life_multiplier: number;
  slow_decay_candidate_multiplier: number;
  fsck_recovery_lease_seconds: number;
  fsck_recovery_max_attempts: number;
  fsck_stranded_after_seconds: number;
  legacy_failed_retry_enabled: boolean;
  legacy_failed_retry_max_batch: number;
  legacy_failed_retry_max_raw_memories: number;
  legacy_failed_retry_stop_failure_ratio: number;
  legacy_failed_retry_stop_min_attempts: number;
  legacy_failed_retry_timeout_seconds: number;
  search_score_threshold: number;
  dedup_similarity_threshold: number;
  search_similarity_weight: number;
  search_sparse_model: string;
  search_score_threshold_hybrid: number;
  find_memories_queries: number;
  find_model: string;
  find_reasoning_effort: string | null;
  default_timezone: string;
  remember_artifact_threshold: number;
  max_input_length: number;
  memory_session_ttl: number;
  memory_session_sweep_interval: number;
  session_backend: 'sqlite' | 'memory' | 'redis';
  session_path: string;
  redis_url: string;
  recall_max_results: number;
  remember_rate_limit: number;
  remember_max_session_memories: number;
  remember_summary_compaction_threshold: number;
  fsck_cache_ttl: number;
  fsck_llm_concurrency: number;
  fsck_model: string;
  fsck_reasoning_effort: string | null;
  fsck_auto_interval: number;
  fsck_auto_min_confidence: number;
  fsck_auto_min_severity: string;
  fsck_max_memories: number;
  fsck_max_llm_calls: number;
  consolidation_model: string;
  consolidation_reasoning_effort: string | null;
  consolidation_idle_threshold: number;
  consolidation_check_interval: number;
  consolidation_batch_size: number;
  consolidation_max_raw_per_user: number;
  consolidation_max_clusters: number;
  allow_client_infer: boolean;
  consolidation_raw_retention_days: number;
  recall_raw_penalty: number;
  recall_superseded_penalty: number;
  labels_max_fields: number;
  labels_max_key_length: number;
  labels_max_value_length: number;
  labels_indexes: string[];
}

export interface Config {
  vector: VectorConfig;
  llm: LLMConfig;
  embed: EmbedConfig;
  artifact: ArtifactConfig;
  server: ServerConfig;
  memory: MemoryConfig;
  validate(): void;
}

export function loadConfig(): Config {
  const dataDir = getDataDir();
  const qdrantHost = envStr('QDRANT_HOST');
  const mgmtPort = envInt('MGMT_PORT', 0);
  const serverPort = envInt('MCP_PORT', 8050);

  const config: Config = {
    vector: {
      qdrant_host: qdrantHost,
      qdrant_port: envInt('QDRANT_PORT', 6333),
      qdrant_api_key: envStr('QDRANT_API_KEY'),
      collection_name: envStr('QDRANT_COLLECTION', 'mnemory'),
      qdrant_path: envStr('QDRANT_PATH') || path.join(dataDir, 'qdrant'),
      is_remote: Boolean(qdrantHost),
    },
    llm: {
      model: envStr('LLM_MODEL', 'gpt-5.4-mini'),
      base_url: getLlmBaseUrl(),
      api_key: getLlmApiKey(),
      temperature: 0.1,
      reasoning_effort: envStr('LLM_REASONING_EFFORT') || null,
    },
    embed: {
      model: envStr('EMBED_MODEL', 'text-embedding-3-small'),
      base_url: envStr('EMBED_BASE_URL') || getLlmBaseUrl(),
      api_key: getEmbedApiKey(),
      dims: envInt('EMBED_DIMS', 1536),
    },
    artifact: {
      backend: (envStr('ARTIFACT_BACKEND', 'filesystem') as any),
      s3_endpoint: envStr('S3_ENDPOINT', 'http://localhost:9000'),
      s3_access_key: envStr('S3_ACCESS_KEY'),
      s3_secret_key: envStr('S3_SECRET_KEY'),
      s3_bucket: envStr('S3_BUCKET', 'mnemory'),
      s3_region: envStr('S3_REGION'),
      filesystem_path: envStr('ARTIFACT_PATH') || path.join(dataDir, 'artifacts'),
    },
    server: {
      host: envStr('MCP_HOST', '0.0.0.0'),
      port: serverPort,
      api_key: envStr('MCP_API_KEY'),
      api_keys: parseApiKeys(envStr('MCP_API_KEYS')),
      jwt_public_key: envStr('MNEMORY_JWT_PUBLIC_KEY'),
      jwks_url: envStr('MNEMORY_JWKS_URL'),
      enable_delete_all: envBool('ENABLE_DELETE_ALL', false),
      instruction_mode: (envStr('INSTRUCTION_MODE', 'proactive') as any),
      mgmt_port: mgmtPort,
      mgmt_host: envStr('MGMT_HOST') || envStr('MCP_HOST', '0.0.0.0'),
      enable_metrics: envBool('ENABLE_METRICS', true),
      metrics_cache_ttl: envInt('METRICS_CACHE_TTL', 600),
      download_token_ttl: envInt('DOWNLOAD_TOKEN_TTL', 3600),
      download_token_max_ttl: envInt('DOWNLOAD_TOKEN_MAX_TTL', 86400),
      base_url: envStr('SERVER_BASE_URL'),
      exchange_cookie_secure: envBool('EXCHANGE_COOKIE_SECURE', true),
      has_mgmt_port: mgmtPort > 0 && mgmtPort !== serverPort,
    },
    memory: {
      max_memory_length: envInt('MAX_MEMORY_LENGTH', 1000),
      max_artifact_size: envInt('MAX_ARTIFACT_SIZE', 10485760),
      max_core_context_length: envInt('MAX_CORE_CONTEXT_LENGTH', 4000),
      default_recent_days: envInt('DEFAULT_RECENT_DAYS', 7),
      recent_limit_user: envInt('RECENT_LIMIT_USER', 25),
      recent_limit_agent: envInt('RECENT_LIMIT_AGENT', 25),
      auto_classify: envBool('AUTO_CLASSIFY', true),
      classify_cache_ttl: envInt('CLASSIFY_CACHE_TTL', 300),
      core_memories_cache_ttl: envInt('CORE_MEMORIES_CACHE_TTL', 300),
      core_top_memories: envInt('CORE_TOP_MEMORIES', 10),
      core_min_importance: envStr('CORE_MIN_IMPORTANCE', 'normal'),
      core_max_per_section: Math.max(0, envInt('CORE_MAX_PER_SECTION', 25)),
      core_recent_min_importance: envStr('CORE_RECENT_MIN_IMPORTANCE', 'normal'),
      ttl_fact: envIntOrNull('TTL_FACT', null),
      ttl_preference: envIntOrNull('TTL_PREFERENCE', null),
      ttl_episodic: envIntOrNull('TTL_EPISODIC', 90),
      ttl_procedural: envIntOrNull('TTL_PROCEDURAL', 60),
      ttl_context: envIntOrNull('TTL_CONTEXT', 7),
      track_memory_access: envBool('TRACK_MEMORY_ACCESS', true),
      validation_enabled: envBool('VALIDATION_ENABLED', true),
      validation_max_score_roots: envInt('VALIDATION_MAX_SCORE_ROOTS', 3),
      validation_max_score_boost: envFloat('VALIDATION_MAX_SCORE_BOOST', 0.1),
      validation_ttl_multiplier: envFloat('VALIDATION_TTL_MULTIPLIER', 2.0),
      slow_decay_enabled: envBool('SLOW_DECAY_ENABLED', false),
      slow_decay_half_life_days: envFloat('SLOW_DECAY_HALF_LIFE_DAYS', 30.0),
      slow_decay_score_floor: envFloat('SLOW_DECAY_SCORE_FLOOR', 0.25),
      slow_decay_validation_half_life_multiplier: envFloat(
        'SLOW_DECAY_VALIDATION_HALF_LIFE_MULTIPLIER',
        2.0
      ),
      slow_decay_candidate_multiplier: envInt('SLOW_DECAY_CANDIDATE_MULTIPLIER', 3),
      fsck_recovery_lease_seconds: envInt('FSCK_RECOVERY_LEASE_SECONDS', 300),
      fsck_recovery_max_attempts: envInt('FSCK_RECOVERY_MAX_ATTEMPTS', 3),
      fsck_stranded_after_seconds: envInt('FSCK_STRANDED_AFTER_SECONDS', 3600),
      legacy_failed_retry_enabled: envBool('LEGACY_FAILED_RETRY_ENABLED', false),
      legacy_failed_retry_max_batch: envInt('LEGACY_FAILED_RETRY_MAX_BATCH', 10),
      legacy_failed_retry_max_raw_memories: envInt(
        'LEGACY_FAILED_RETRY_MAX_RAW_MEMORIES',
        100
      ),
      legacy_failed_retry_stop_failure_ratio: envFloat(
        'LEGACY_FAILED_RETRY_STOP_FAILURE_RATIO',
        0.2
      ),
      legacy_failed_retry_stop_min_attempts: envInt(
        'LEGACY_FAILED_RETRY_STOP_MIN_ATTEMPTS',
        5
      ),
      legacy_failed_retry_timeout_seconds: envInt(
        'LEGACY_FAILED_RETRY_TIMEOUT_SECONDS',
        300
      ),
      search_score_threshold: envFloat('SEARCH_SCORE_THRESHOLD', 0.3),
      dedup_similarity_threshold: envFloat('DEDUP_SIMILARITY_THRESHOLD', 0.4),
      search_similarity_weight: envFloat('SEARCH_SIMILARITY_WEIGHT', 0.9),
      search_sparse_model: envStr('SEARCH_SPARSE_MODEL', 'Qdrant/bm25'),
      search_score_threshold_hybrid: envFloat('SEARCH_SCORE_THRESHOLD_HYBRID', 0.0),
      find_memories_queries: envInt('FIND_MEMORIES_QUERIES', 5),
      find_model: envStr('FIND_LLM_MODEL', ''),
      find_reasoning_effort: envStr('FIND_REASONING_EFFORT', 'low') || null,
      default_timezone: envStr('DEFAULT_TIMEZONE', ''),
      remember_artifact_threshold: envInt('REMEMBER_ARTIFACT_THRESHOLD', 4000),
      max_input_length: envInt('MAX_INPUT_LENGTH', 400000),
      memory_session_ttl: envInt('MEMORY_SESSION_TTL', 86400),
      memory_session_sweep_interval: envInt('MEMORY_SESSION_SWEEP_INTERVAL', 300),
      session_backend: (envStr('SESSION_BACKEND') ||
        (process.env.REDIS_URL ? 'redis' : 'sqlite')) as any,
      session_path: envStr('SESSION_PATH') || path.join(dataDir, 'sessions.db'),
      redis_url: envStr('REDIS_URL', ''),
      recall_max_results: envInt('RECALL_MAX_RESULTS', 10),
      remember_rate_limit: envInt('REMEMBER_RATE_LIMIT', 10),
      remember_max_session_memories: envInt('REMEMBER_MAX_SESSION_MEMORIES', 50),
      remember_summary_compaction_threshold: envInt(
        'REMEMBER_SUMMARY_COMPACTION_THRESHOLD',
        10000
      ),
      fsck_cache_ttl: envInt('FSCK_CACHE_TTL', 86400),
      fsck_llm_concurrency: envInt('FSCK_LLM_CONCURRENCY', 4),
      fsck_model: envStr('FSCK_LLM_MODEL', ''),
      fsck_reasoning_effort: envStr('FSCK_REASONING_EFFORT', 'medium') || null,
      fsck_auto_interval: envInt('FSCK_AUTO_INTERVAL', 0),
      fsck_auto_min_confidence: envFloat('FSCK_AUTO_MIN_CONFIDENCE', 0.95),
      fsck_auto_min_severity: envStr('FSCK_AUTO_MIN_SEVERITY', 'medium'),
      fsck_max_memories: envInt('FSCK_MAX_MEMORIES', 5000),
      fsck_max_llm_calls: envInt('FSCK_MAX_LLM_CALLS', 200),
      consolidation_model: envStr('CONSOLIDATION_LLM_MODEL', ''),
      consolidation_reasoning_effort:
        envStr('CONSOLIDATION_REASONING_EFFORT', 'low') || null,
      consolidation_idle_threshold: envInt('CONSOLIDATION_IDLE_THRESHOLD', 3600),
      consolidation_check_interval: envInt('CONSOLIDATION_CHECK_INTERVAL', 300),
      consolidation_batch_size: envInt('CONSOLIDATION_BATCH_SIZE', 100),
      consolidation_max_raw_per_user: envInt('CONSOLIDATION_MAX_RAW_PER_USER', 500),
      consolidation_max_clusters: envInt('CONSOLIDATION_MAX_CLUSTERS', 20),
      allow_client_infer: envBool('ALLOW_CLIENT_INFER', true),
      consolidation_raw_retention_days: envInt('CONSOLIDATION_RAW_RETENTION_DAYS', 30),
      recall_raw_penalty: envFloat('RECALL_RAW_PENALTY', 0.05),
      recall_superseded_penalty: envFloat('RECALL_SUPERSEDED_PENALTY', 0.15),
      labels_max_fields: envInt('LABELS_MAX_FIELDS', 20),
      labels_max_key_length: envInt('LABELS_MAX_KEY_LENGTH', 64),
      labels_max_value_length: envInt('LABELS_MAX_VALUE_LENGTH', 1000),
      labels_indexes: (envStr('LABELS_INDEXES', '') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    },
    validate() {
      if (!this.llm.api_key) {
        throw new Error('API key is required. Set LLM_API_KEY or OPENAI_API_KEY.');
      }
      if (!['s3', 'filesystem'].includes(this.artifact.backend)) {
        throw new Error(`Unsupported ARTIFACT_BACKEND: ${this.artifact.backend}`);
      }
      if (!['passive', 'proactive', 'personality'].includes(this.server.instruction_mode)) {
        throw new Error(
          `Unsupported INSTRUCTION_MODE: ${this.server.instruction_mode}. Must be one of: passive, proactive, personality`
        );
      }
      if (this.artifact.backend === 's3') {
        if (!this.artifact.s3_access_key || !this.artifact.s3_secret_key) {
          throw new Error('S3_ACCESS_KEY and S3_SECRET_KEY are required when ARTIFACT_BACKEND=s3');
        }
      }
      if (!['memory', 'sqlite', 'redis'].includes(this.memory.session_backend)) {
        throw new Error(
          `Unsupported SESSION_BACKEND: ${this.memory.session_backend}. Must be one of: memory, sqlite, redis`
        );
      }
      if (this.memory.session_backend === 'redis' && !this.memory.redis_url) {
        throw new Error('REDIS_URL is required when SESSION_BACKEND=redis');
      }
      if (this.memory.validation_max_score_roots < 1) {
        throw new Error('VALIDATION_MAX_SCORE_ROOTS must be at least 1');
      }
      if (this.memory.validation_max_score_boost < 0 || this.memory.validation_max_score_boost > 1) {
        throw new Error('VALIDATION_MAX_SCORE_BOOST must be between 0 and 1');
      }
      if (this.server.jwt_public_key && this.server.jwks_url) {
        throw new Error(
          'Configure only one JWT verifier source: MNEMORY_JWT_PUBLIC_KEY or MNEMORY_JWKS_URL'
        );
      }
      if (this.server.jwt_public_key && !fs.existsSync(this.server.jwt_public_key)) {
        throw new Error(`MNEMORY_JWT_PUBLIC_KEY=${this.server.jwt_public_key} does not exist`);
      }
    },
  };

  try {
    fs.mkdirSync(dataDir, { recursive: true });
  } catch {}

  return config;
}

