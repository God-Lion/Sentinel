/**
 * Bounded runtime handle cache with idle TTL, LRU eviction, and explicit eviction metrics.
 *
 * Used for MCP connections, provider/runtime handles, and other long-lived resources so idle
 * handles are cleanly torn down instead of leaking or serving stale state across restarts.
 */

export interface RuntimeHandleCacheOptions<T> {
  /** Idle time in ms before an unused handle is eligible for eviction (default: 5 min). */
  idleTtlMs?: number;
  /** Maximum number of live handles to retain concurrently (default: 64). */
  maxEntries?: number;
  /** Optional teardown hook called whenever a handle is evicted or closed. */
  onEvict?: (key: string, handle: T, reason: 'idle_ttl' | 'capacity' | 'manual' | 'close') => void | Promise<void>;
  /** Clock seam for deterministic testing. */
  clock?: () => number;
}

export interface HandleCacheStats {
  size: number;
  maxEntries: number;
  idleTtlMs: number;
  hits: number;
  misses: number;
  evictions: number;
  idleEvictions: number;
  capacityEvictions: number;
  lastEvictedAt: number | null;
}

interface CacheEntry<T> {
  value: T;
  createdAt: number;
  lastUsedAt: number;
}

export class RuntimeHandleCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly idleTtlMs: number;
  private readonly maxEntries: number;
  private readonly onEvict?: RuntimeHandleCacheOptions<T>['onEvict'];
  private readonly clock: () => number;

  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private idleEvictions = 0;
  private capacityEvictions = 0;
  private lastEvictedAt: number | null = null;

  constructor(options: RuntimeHandleCacheOptions<T> = {}) {
    this.idleTtlMs = Math.max(0, options.idleTtlMs ?? 5 * 60_000);
    this.maxEntries = Math.max(1, options.maxEntries ?? 64);
    this.onEvict = options.onEvict;
    this.clock = options.clock ?? Date.now;
  }

  /** Returns a live handle if present and not expired, refreshing its `lastUsedAt`. */
  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    const now = this.clock();
    if (this.idleTtlMs > 0 && now - entry.lastUsedAt >= this.idleTtlMs) {
      this.evictKey(key, 'idle_ttl');
      this.misses++;
      return undefined;
    }
    entry.lastUsedAt = now;
    // Refresh insertion order for LRU eviction
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits++;
    return entry.value;
  }

  /** Stores a handle, sweeping expired entries and evicting the least-recently-used if over capacity. */
  set(key: string, value: T): void {
    const now = this.clock();
    this.sweepIdle(now);
    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else {
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.evictKey(oldestKey, 'capacity');
      }
    }
    this.entries.set(key, { value, createdAt: now, lastUsedAt: now });
  }

  /** Gets an existing handle or creates and caches one via `factory`. */
  getOrCreate(key: string, factory: () => T): T {
    const existing = this.get(key);
    if (existing !== undefined) return existing;
    const created = factory();
    this.set(key, created);
    return created;
  }

  /** Removes a handle explicitly without counting it as an automatic idle/capacity eviction. */
  delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    void Promise.resolve(this.onEvict?.(key, entry.value, 'manual')).catch(() => {});
    return true;
  }

  /** Evicts all handles whose idle age has reached `idleTtlMs`. Returns how many were evicted. */
  sweepIdle(now: number = this.clock()): number {
    if (this.idleTtlMs <= 0) return 0;
    let count = 0;
    for (const [key, entry] of [...this.entries.entries()]) {
      if (now - entry.lastUsedAt >= this.idleTtlMs) {
        this.evictKey(key, 'idle_ttl', now);
        count++;
      }
    }
    return count;
  }

  /** Tears down every cached handle and clears the cache. */
  async closeAll(): Promise<void> {
    const snapshot = [...this.entries.entries()];
    this.entries.clear();
    if (!this.onEvict) return;
    await Promise.allSettled(snapshot.map(([key, entry]) => Promise.resolve(this.onEvict!(key, entry.value, 'close'))));
  }

  stats(): HandleCacheStats {
    return {
      size: this.entries.size,
      maxEntries: this.maxEntries,
      idleTtlMs: this.idleTtlMs,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      idleEvictions: this.idleEvictions,
      capacityEvictions: this.capacityEvictions,
      lastEvictedAt: this.lastEvictedAt,
    };
  }

  private evictKey(key: string, reason: 'idle_ttl' | 'capacity', now: number = this.clock()): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.evictions++;
    if (reason === 'idle_ttl') this.idleEvictions++;
    else this.capacityEvictions++;
    this.lastEvictedAt = now;
    void Promise.resolve(this.onEvict?.(key, entry.value, reason)).catch(() => {});
  }
}
