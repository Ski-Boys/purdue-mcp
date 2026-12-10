import { recordCacheOutcome } from "./telemetry.js";

interface CacheEntry<V> {
  expiresAt: number;
  value: V;
}

export interface TtlCacheOptions {
  maxEntries?: number;
  now?: () => number;
}

export interface GetOrLoadOptions<V> {
  shouldCache?: (value: V) => boolean;
  resolveTtlMs?: (value: V) => number;
  recordTelemetry?: boolean;
}

/**
 * Bounded LRU TTL cache with singleflight in-flight coalescing.
 * Callers must NOT store Entra-authenticated responses or 4xx/5xx/WAF error pages here.
 */
export class TtlCache<V = unknown> {
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry<V>>();
  private readonly inFlight = new Map<string, Promise<V>>();
  private invalidationEpoch = 0;

  constructor(opts: TtlCacheOptions = {}) {
    this.maxEntries = Math.max(1, opts.maxEntries ?? 512);
    this.now = opts.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  get(key: string): { hit: true; value: V } | { hit: false } {
    const entry = this.entries.get(key);
    if (!entry) return { hit: false };
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return { hit: false };
    }
    // Refresh LRU recency.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { hit: true, value: entry.value };
  }

  set(key: string, value: V, ttlMs: number): void {
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      this.entries.delete(key);
      return;
    }
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, {
      expiresAt: this.now() + ttlMs,
      value,
    });
  }

  delete(key: string): boolean {
    this.invalidationEpoch += 1;
    return this.entries.delete(key);
  }

  invalidatePrefix(prefix: string): number {
    this.invalidationEpoch += 1;
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  clear(): void {
    this.invalidationEpoch += 1;
    this.entries.clear();
  }

  async getOrLoad(
    key: string,
    ttlMs: number,
    loader: () => Promise<V>,
    opts: GetOrLoadOptions<V> = {},
  ): Promise<V> {
    const recordTel = opts.recordTelemetry !== false;
    const cached = this.get(key);
    if (cached.hit) {
      if (recordTel) recordCacheOutcome(true);
      return cached.value;
    }

    if (recordTel) recordCacheOutcome(false);

    const existing = this.inFlight.get(key);
    if (existing) {
      return existing;
    }

    const epochAtStart = this.invalidationEpoch;
    const work = (async () => {
      const value = await loader();
      const effectiveTtl = opts.resolveTtlMs ? opts.resolveTtlMs(value) : ttlMs;
      const allow =
        Number.isFinite(effectiveTtl) &&
        effectiveTtl > 0 &&
        this.invalidationEpoch === epochAtStart &&
        (!opts.shouldCache || opts.shouldCache(value));
      if (allow) {
        this.set(key, value, effectiveTtl);
      }
      return value;
    })().finally(() => {
      if (this.inFlight.get(key) === work) {
        this.inFlight.delete(key);
      }
    });

    this.inFlight.set(key, work);
    return work;
  }
}
