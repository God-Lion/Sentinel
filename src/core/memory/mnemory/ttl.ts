/**
 * TTL (Time-To-Live) management for memories.
 *
 * Provides pure utility functions for calculating expiration, detecting decay,
 * and building TTL-related metadata.
 */

import type { MemoryType } from './types.js';

export interface TTLConfigSubset {
  ttl_fact?: number | null;
  ttl_preference?: number | null;
  ttl_episodic?: number | null;
  ttl_procedural?: number | null;
  ttl_context?: number | null;
  validation_enabled?: boolean;
  validation_max_score_roots?: number;
  validation_max_score_boost?: number;
  slow_decay_enabled?: boolean;
  slow_decay_half_life_days?: number;
  slow_decay_score_floor?: number;
  slow_decay_validation_half_life_multiplier?: number;
}

const TTL_CONFIG_MAP: Record<MemoryType, keyof TTLConfigSubset> = {
  fact: 'ttl_fact',
  preference: 'ttl_preference',
  episodic: 'ttl_episodic',
  procedural: 'ttl_procedural',
  context: 'ttl_context',
};

export function getDefaultTtl(
  memoryType: string | null | undefined,
  config: TTLConfigSubset
): number | null {
  if (!memoryType) return null;
  const key = TTL_CONFIG_MAP[memoryType as MemoryType];
  if (!key) return null;
  return (config[key] as number | null) ?? null;
}

export function calculateExpiration(
  ttlDays: number | null | undefined,
  fromTime?: Date
): string | null {
  if (ttlDays === null || ttlDays === undefined) {
    return null;
  }
  const base = fromTime || new Date();
  const expires = new Date(base.getTime() + ttlDays * 86400 * 1000);
  return expires.toISOString();
}

export function buildExpiryMetadata(
  ttlDays: number | null | undefined,
  memoryType: string | null | undefined,
  config: TTLConfigSubset
): {
  ttl_days: number | null;
  expires_at: string | null;
  decayed_at: null;
  last_accessed_at: null;
  access_count: number;
} {
  const effectiveTtl =
    ttlDays !== undefined && ttlDays !== null
      ? ttlDays
      : getDefaultTtl(memoryType, config);

  return {
    ttl_days: effectiveTtl,
    expires_at: calculateExpiration(effectiveTtl),
    decayed_at: null,
    last_accessed_at: null,
    access_count: 0,
  };
}

export function isExpired(memory: { metadata?: Record<string, any>; [key: string]: any }): boolean {
  const metadata = memory.metadata || {};
  if (metadata.pinned) {
    return false;
  }
  const expiresAt = metadata.expires_at;
  if (!expiresAt) {
    return false;
  }
  try {
    const expiresDt = new Date(expiresAt);
    if (isNaN(expiresDt.getTime())) return false;
    return Date.now() >= expiresDt.getTime();
  } catch {
    return false;
  }
}

export function isDecayed(memory: { metadata?: Record<string, any>; [key: string]: any }): boolean {
  const metadata = memory.metadata || {};
  return metadata.decayed_at !== null && metadata.decayed_at !== undefined;
}

export function shouldExclude(
  memory: { metadata?: Record<string, any>; [key: string]: any },
  includeDecayed = false
): boolean {
  if (includeDecayed) {
    return false;
  }
  return isExpired(memory) || isDecayed(memory);
}

export function buildReinforcementMetadata(
  memory: { metadata?: Record<string, any>; [key: string]: any }
): Record<string, any> {
  const metadata = memory.metadata || {};
  const now = new Date();

  const updates: Record<string, any> = {
    last_accessed_at: now.toISOString(),
    access_count: (Number(metadata.access_count) || 0) + 1,
  };

  const ttlDays = metadata.ttl_days;
  if (ttlDays !== undefined && ttlDays !== null) {
    updates.expires_at = calculateExpiration(Number(ttlDays), now);
    if (metadata.decayed_at !== null && metadata.decayed_at !== undefined) {
      updates.decayed_at = null;
    }
  }

  return updates;
}

export function applyValidationAndDecayScore(
  memory: { metadata?: Record<string, any>; score?: number; [key: string]: any },
  config: TTLConfigSubset
): number {
  const metadata = memory.metadata || {};
  let score = Number(memory.score) || 0;

  const configuredRoots = config.validation_max_score_roots ?? 3;
  const maxRoots = Math.max(configuredRoots, 1);
  const validationCount = Math.max(Number(metadata.validation_count) || 0, 0);
  const validationStrength = Math.min(validationCount, maxRoots) / maxRoots;
  const validationEnabled = config.validation_enabled === true;
  const boost = Number(config.validation_max_score_boost) || 0.1;

  if (validationEnabled) {
    score *= 1.0 + Math.max(boost, 0) * validationStrength;
  }

  if (config.slow_decay_enabled !== true || metadata.pinned) {
    return score;
  }

  const anchors = [
    metadata.revision_created_at_utc,
    metadata.created_at_utc,
    memory.created_at,
    metadata.last_accessed_at,
    metadata.last_validated_at,
  ];

  const parsedDates: Date[] = [];
  for (const val of anchors) {
    if (!val) continue;
    const dt = new Date(val);
    if (!isNaN(dt.getTime())) {
      parsedDates.push(dt);
    }
  }

  if (parsedDates.length === 0) {
    return score;
  }

  const latestAnchor = Math.max(...parsedDates.map((d) => d.getTime()));
  const ageSeconds = Math.max((Date.now() - latestAnchor) / 1000, 0);
  const ageDays = ageSeconds / 86400;

  const baseHalfLife = Math.max(Number(config.slow_decay_half_life_days) || 30, 0.001);
  const validationMultiplier = Math.max(
    Number(config.slow_decay_validation_half_life_multiplier) || 2.0,
    1.0
  );
  const halfLife = baseHalfLife * (1.0 + (validationMultiplier - 1.0) * validationStrength);
  const floor = Math.min(Math.max(Number(config.slow_decay_score_floor) ?? 0.25, 0), 1);

  const decayFactor = Math.max(floor, Math.pow(2.0, -ageDays / halfLife));
  return score * decayFactor;
}

