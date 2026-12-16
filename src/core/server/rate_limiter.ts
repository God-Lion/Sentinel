/**
 * Distributed rate limiting middleware backed by Redis (or in-memory fallback).
 * Partitioned keys: rl:{tenantId}:{userIdOrIp}
 *
 * Prevents cross-tenant rate pollution and API flooding.
 */
import { envInt } from '../config/env.js';

export interface RateLimiterOptions {
  windowSeconds?: number;
  maxRequests?: number;
}

export interface RateLimitResult {
  allowed: boolean;
  total: number;
  remaining: number;
  resetSeconds: number;
}

let redisClientPromise: Promise<any> | null = null;

async function getRedisClient(): Promise<any> {
  if (process.env.PIPELINE_LEASE?.trim().toLowerCase() !== 'redis') return null;
  if (!redisClientPromise) {
    redisClientPromise = import('ioredis')
      .then(({ default: Redis }) => {
        const url = process.env.REDIS_URL || 'redis://localhost:6379';
        const client = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
        client.on('error', () => {});
        return client;
      })
      .catch(() => null);
  }
  return redisClientPromise;
}

/** In-memory sliding window store for single-instance or test environments */
const memoryStore = new Map<string, { count: number; expiresAt: number }>();

export class DistributedRateLimiter {
  readonly windowSeconds: number;
  readonly maxRequests: number;

  constructor(options: RateLimiterOptions = {}) {
    this.windowSeconds = options.windowSeconds ?? envInt('PIPELINE_RATE_LIMIT_WINDOW', 60);
    this.maxRequests = options.maxRequests ?? envInt('PIPELINE_RATE_LIMIT_MAX', 120);
  }

  async check(tenantId: string, userIdOrIp: string): Promise<RateLimitResult> {
    if (process.env.NODE_ENV === 'test' || process.env.VITEST || process.env.PIPELINE_RATE_LIMIT === 'off') {
      return { allowed: true, total: 0, remaining: 999999, resetSeconds: 0 };
    }
    const key = `rl:${tenantId}:${userIdOrIp}`;
    const redis = await getRedisClient();

    if (redis) {
      try {
        const multi = redis.multi();
        multi.incr(key);
        multi.ttl(key);
        const results = await multi.exec();
        const count = Number(results?.[0]?.[1] ?? 1);
        let ttl = Number(results?.[1]?.[1] ?? this.windowSeconds);

        if (ttl === -1 || count === 1) {
          await redis.expire(key, this.windowSeconds);
          ttl = this.windowSeconds;
        }

        const allowed = count <= this.maxRequests;
        return {
          allowed,
          total: count,
          remaining: Math.max(0, this.maxRequests - count),
          resetSeconds: Math.max(1, ttl),
        };
      } catch {
        // Fall back to in-memory store if Redis encounters network error
      }
    }

    // In-memory sliding window
    const now = Date.now();
    if (memoryStore.size > 10_000) {
      for (const [k, v] of memoryStore) {
        if (v.expiresAt <= now) memoryStore.delete(k);
      }
      if (memoryStore.size > 10_000) memoryStore.clear();
    }
    const entry = memoryStore.get(key);
    if (!entry || entry.expiresAt <= now) {
      memoryStore.set(key, { count: 1, expiresAt: now + this.windowSeconds * 1000 });
      return {
        allowed: true,
        total: 1,
        remaining: this.maxRequests - 1,
        resetSeconds: this.windowSeconds,
      };
    }

    entry.count++;
    const allowed = entry.count <= this.maxRequests;
    const remainingSeconds = Math.max(1, Math.ceil((entry.expiresAt - now) / 1000));
    return {
      allowed,
      total: entry.count,
      remaining: Math.max(0, this.maxRequests - entry.count),
      resetSeconds: remainingSeconds,
    };
  }

  clear(): void {
    memoryStore.clear();
  }
}

export const defaultRateLimiter = new DistributedRateLimiter();
