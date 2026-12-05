import { createLogger, logRepeatedFailure } from '../../utils/logger.ts';
import {
  trackCacheOperation,
  trackCacheRead,
  isRequestAborted,
  throwIfRequestAborted,
  getRequestSignal,
  awaitWithRequestAbort,
  startOpportunisticWork,
  measureRequestStage,
} from '../../utils/requestContext.ts';
import { CACHE_ERROR_TTLS, CACHE_STORAGE } from '../../cacheTtls.ts';
import { cacheReadLayer } from './keys.ts';
import { AddonWorkLimitError } from '../../utils/addonWork.ts';
import type {
  ICacheAdapter,
  CacheErrorType,
  CacheWrapperEntry,
  CacheWrapperStats,
  CacheWrapOptions,
} from '../../types/index.ts';

const log = createLogger('CacheWrapper');

const MAX_IN_FLIGHT = 5000;
const IN_FLIGHT_WARN_THRESHOLD = MAX_IN_FLIGHT * 0.8;
const ERROR_TTLS = CACHE_ERROR_TTLS;
/** Non-serialized producer marker: coalesced callers must also recognize partial results. */
export const INCOMPLETE_RESULT = Symbol('incompleteResult');
export const STALE_RESULT = Symbol('staleResult');
export function classifyError(
  error: { message?: string; code?: string; name?: string; statusCode?: number } | null | undefined,
  statusCode?: number
): CacheErrorType {
  const msg = error?.message || '';
  statusCode ??= error?.statusCode;

  if (statusCode === 429 || msg.includes('429') || msg.toLowerCase().includes('rate limit')) {
    return 'RATE_LIMITED';
  }
  if (statusCode === 404 || msg.includes('404') || /not found|could not be found/i.test(msg)) {
    return 'NOT_FOUND';
  }
  if ((statusCode !== undefined && statusCode >= 500) || /\b5\d{2}\b/.test(msg)) {
    return 'TEMPORARY_ERROR';
  }
  if (
    error?.code === 'ECONNREFUSED' ||
    error?.code === 'ECONNRESET' ||
    error?.code === 'ETIMEDOUT' ||
    error?.name === 'FetchError' ||
    msg.includes('retryable error')
  ) {
    return 'TEMPORARY_ERROR';
  }
  if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
    return 'PERMANENT_ERROR';
  }

  return 'TEMPORARY_ERROR'; // default
}

export function classifyResult(data: unknown): CacheErrorType | null {
  if (data === null || data === undefined) return 'EMPTY_RESULT';
  if (Array.isArray(data) && data.length === 0) return 'EMPTY_RESULT';
  if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj.results) && obj.results.length === 0) return 'EMPTY_RESULT';
  }
  return null;
}
/**
 * Shorten long TTLs by a random 0-10%. Entries written together (after a
 * restart, a Redis stall, or a traffic burst) otherwise all expire in the same
 * minute hours later, and every client refetches at once - a daily burst of
 * upstream calls and TMDB 429s. Never lengthens a TTL; TTLs under 10 minutes stay exact.
 */
export function jitterTtl(ttlSeconds: number, random = Math.random): number {
  // CACHE_TTL_JITTER=0 turns it off (rollback switch; unit tests use exact TTLs).
  if (ttlSeconds < 600 || process.env.CACHE_TTL_JITTER === '0') return ttlSeconds;
  return ttlSeconds - Math.floor(random() * ttlSeconds * 0.1);
}

export class CacheWrapper {
  private adapter: ICacheAdapter;
  private keyPrefix: string;
  private inFlight: Map<string, { promise: Promise<unknown>; signal?: AbortSignal }>;
  private stats: Record<string, number>;

  constructor(adapter: ICacheAdapter, options: { version?: string } = {}) {
    this.adapter = adapter;
    this.keyPrefix = options.version ? `v${options.version}:` : '';
    this.inFlight = new Map();
    this.stats = {
      hits: 0,
      misses: 0,
      errors: 0,
      cachedErrors: 0,
      corruptedEntries: 0,
      deduplicatedRequests: 0,
      staleServed: 0,
      inFlightOverflows: 0,
      writeValidationFailures: 0,
    };
  }

  private _prefixKey(key: string): string {
    return this.keyPrefix + key;
  }
  async get(key: string): Promise<unknown> {
    const entry = await this.getEntry(key);

    if (entry && typeof entry === 'object' && entry.__cacheWrapper) {
      if (entry.__errorType) return null;
      return entry.data;
    }

    return entry;
  }

  async getEntry(
    key: string,
    ttlForResult?: (value: unknown) => number
  ): Promise<CacheWrapperEntry | null> {
    const storageKey = this._prefixKey(key);
    try {
      const raw = await measureRequestStage(
        cacheReadLayer(key) === 'episode_snapshot' ? 'episode_snapshot_read' : 'cache_read',
        () => this.adapter.get(storageKey)
      );
      if (raw === null || raw === undefined) {
        this.stats.misses++;
        trackCacheRead(cacheReadLayer(key), 'misses');
        log.debug('Cache miss', { key: storageKey.substring(0, 80) });
        return null;
      }

      if (raw && typeof raw === 'object' && (raw as CacheWrapperEntry).__cacheWrapper) {
        const entry = raw as CacheWrapperEntry;
        if (typeof entry.__storedAt !== 'number' || typeof entry.__ttl !== 'number') {
          this.stats.corruptedEntries++;
          trackCacheRead(cacheReadLayer(key), 'readErrors');
          log.warn('Malformed cache wrapper entry, cleaning up', { key: storageKey });
          await this.adapter.del(storageKey).catch((e) =>
            log.warn('Cache del failed during corruption cleanup', {
              key: storageKey,
              error: e,
            })
          );
          await this.adapter
            .set(
              storageKey,
              {
                __cacheWrapper: true,
                __errorType: 'CACHE_CORRUPTED',
                __errorMessage: 'malformed entry',
                __storedAt: Date.now(),
                __ttl: ERROR_TTLS.CACHE_CORRUPTED,
                data: null,
              },
              ERROR_TTLS.CACHE_CORRUPTED
            )
            .catch((e) =>
              log.warn('Cache set failed during corruption cleanup', {
                key: storageKey,
                error: e,
              })
            );
          return null;
        }

        if (entry.__errorType) {
          if (Date.now() >= entry.__storedAt + entry.__ttl * 1000) {
            this.stats.misses++;
            trackCacheRead(cacheReadLayer(key), 'misses');
            return null;
          }
          this.stats.cachedErrors++;
          trackCacheRead(cacheReadLayer(key), 'cachedErrors');
          return entry;
        }

        if (entry.__storedAt && entry.__ttl) {
          const age = (Date.now() - entry.__storedAt) / 1000;
          const ttl = ttlForResult ? Math.min(entry.__ttl, ttlForResult(entry.data)) : entry.__ttl;
          if (age > ttl) {
            if (age < entry.__ttl * CACHE_STORAGE.WRAPPER_STALE_MULTIPLIER) {
              this.stats.hits++;
              this.stats.staleServed++;
              trackCacheRead(cacheReadLayer(key), 'staleHits');
              return { ...entry, __isStale: true };
            }
            this.stats.misses++;
            trackCacheRead(cacheReadLayer(key), 'misses');
            return null;
          }
        }

        this.stats.hits++;
        trackCacheRead(cacheReadLayer(key), 'freshHits');
        return entry;
      }

      this.stats.hits++;
      trackCacheRead(cacheReadLayer(key), 'freshHits');
      log.debug('Cache hit (unwrapped)', { key: storageKey.substring(0, 80) });
      return raw as CacheWrapperEntry;
    } catch (err) {
      this.stats.errors++;
      trackCacheRead(cacheReadLayer(key), 'readErrors');
      const errMsg = (err as Error).message ?? '';
      if (
        err instanceof SyntaxError ||
        errMsg.includes('JSON') ||
        errMsg.includes('parse') ||
        errMsg.includes('Unexpected token')
      ) {
        this.stats.corruptedEntries++;
        logRepeatedFailure('CacheWrapper', 'Corrupted cache entry; cleaning up', err, {
          key: storageKey,
          layer: cacheReadLayer(key),
        });
        try {
          await this.adapter.del(storageKey);
          await this.adapter.set(
            storageKey,
            {
              __cacheWrapper: true,
              __errorType: 'CACHE_CORRUPTED',
              __errorMessage: 'corrupted entry',
              __storedAt: Date.now(),
              __ttl: ERROR_TTLS.CACHE_CORRUPTED,
              data: null,
            },
            ERROR_TTLS.CACHE_CORRUPTED
          );
        } catch (e) {
          log.warn('Cache cleanup failed after corruption', {
            key: storageKey,
            error: e,
          });
        }
      } else {
        logRepeatedFailure(
          'CacheWrapper',
          `Cache read failed (${cacheReadLayer(key)}); treating as miss`,
          err,
          {
            key: storageKey,
            layer: cacheReadLayer(key),
          }
        );
      }
      return null;
    }
  }
  async set(key: string, value: unknown, requestedTtlSeconds: number): Promise<void> {
    if (isRequestAborted()) return;
    const ttlSeconds = jitterTtl(requestedTtlSeconds);
    if (value === undefined) {
      this.stats.writeValidationFailures++;
      log.warn('Cache write validation failed: undefined value', { key: key.substring(0, 80) });
      return;
    }
    const storageKey = this._prefixKey(key);
    try {
      const wrapped: CacheWrapperEntry = {
        __cacheWrapper: true,
        __storedAt: Date.now(),
        __ttl: ttlSeconds,
        data: value,
      };
      await this.adapter.set(
        storageKey,
        wrapped,
        Math.ceil(ttlSeconds * CACHE_STORAGE.WRAPPER_RETENTION_MULTIPLIER)
      );
      trackCacheOperation('writes');
    } catch (err) {
      this.stats.errors++;
      trackCacheOperation('errors');
      logRepeatedFailure(
        'CacheWrapper',
        `Cache write failed (${cacheReadLayer(key)}); skipping cache write`,
        err,
        {
          key: storageKey,
          layer: cacheReadLayer(key),
        }
      );
    }
  }
  async setError(key: string, errorType: CacheErrorType, errorMessage: string): Promise<void> {
    if (isRequestAborted()) return;
    const storageKey = this._prefixKey(key);
    const ttl = ERROR_TTLS[errorType] || ERROR_TTLS.TEMPORARY_ERROR;
    try {
      const entry: CacheWrapperEntry = {
        __cacheWrapper: true,
        __errorType: errorType,
        __errorMessage: errorMessage,
        __storedAt: Date.now(),
        __ttl: ttl,
        data: null,
      };
      await this.adapter.set(storageKey, entry, ttl);
      trackCacheOperation('errors');
      trackCacheOperation('writes');
      log.debug('Cached error result', { key: storageKey.substring(0, 80), errorType, ttl });
    } catch (err) {
      this.stats.errors++;
      trackCacheOperation('errors');
      logRepeatedFailure('CacheWrapper', 'Failed to cache error result', err, {
        layer: cacheReadLayer(key),
      });
    }
  }
  async del(key: string): Promise<void> {
    try {
      await this.adapter.del(this._prefixKey(key));
      trackCacheOperation('deletes');
    } catch (err) {
      this.stats.errors++;
      trackCacheOperation('errors');
      logRepeatedFailure('CacheWrapper', 'Cache delete failed', err, {
        key,
        layer: cacheReadLayer(key),
      });
    }
  }
  async wrap(
    key: string,
    fetchFn: () => Promise<unknown>,
    ttlSeconds: number,
    options: CacheWrapOptions = {}
  ): Promise<unknown> {
    throwIfRequestAborted();
    const { allowStale = true } = options;
    const cached = await this.getEntry(key, options.ttlForResult);
    throwIfRequestAborted();
    options.onCacheRead?.(cached);

    if (cached !== null) {
      if (cached.__errorType) {
        throw new CachedError(cached.__errorType, cached.__errorMessage);
      }
      if (!cached.__isStale) {
        return cached.__cacheWrapper ? cached.data : cached;
      }
      if (allowStale && cached.__isStale) {
        this._refreshInBackground(key, fetchFn, ttlSeconds, options.ttlForResult);
        return cached.data;
      }
    }
    const existing = this.inFlight.get(key);
    if (existing) {
      this.stats.deduplicatedRequests++;
      try {
        return await awaitWithRequestAbort(existing.promise);
      } catch (error) {
        throwIfRequestAborted();
        if (!existing.signal?.aborted) throw error;
        if (this.inFlight.get(key) === existing) this.inFlight.delete(key);
        return this.wrap(key, fetchFn, ttlSeconds, options);
      }
    }

    const promise = this._executeFetch(
      key,
      fetchFn,
      ttlSeconds,
      !!cached?.__isStale,
      options.ttlForResult
    );
    if (this.inFlight.size >= MAX_IN_FLIGHT) {
      this.stats.inFlightOverflows++;
      log.warn('inFlight map at capacity, executing directly', { size: this.inFlight.size });
      return promise;
    }

    if (this.inFlight.size >= IN_FLIGHT_WARN_THRESHOLD && this.inFlight.size % 100 === 0) {
      log.warn('inFlight map approaching capacity', {
        size: this.inFlight.size,
        max: MAX_IN_FLIGHT,
      });
    }
    const entry = { promise, signal: getRequestSignal() };
    this.inFlight.set(key, entry);

    try {
      return await awaitWithRequestAbort(promise);
    } finally {
      if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
    }
  }
  async _executeFetch(
    key: string,
    fetchFn: () => Promise<unknown>,
    ttlSeconds: number,
    preserveStale = false,
    ttlForResult?: (value: unknown) => number
  ): Promise<unknown> {
    try {
      throwIfRequestAborted();
      const result = await awaitWithRequestAbort(fetchFn());
      throwIfRequestAborted();
      if (
        result &&
        typeof result === 'object' &&
        (INCOMPLETE_RESULT in result || STALE_RESULT in result)
      )
        return result;
      const resultType = classifyResult(result);
      const effectiveTtl =
        resultType === 'EMPTY_RESULT'
          ? ERROR_TTLS.EMPTY_RESULT
          : (ttlForResult?.(result) ?? ttlSeconds);
      await this.set(key, result, effectiveTtl);
      return result;
    } catch (error) {
      if (
        !preserveStale &&
        !isRequestAborted() &&
        (error as Error)?.name !== 'AbortError' &&
        (error as { code?: string })?.code !== 'VALIDATION_ERROR' &&
        (error as { code?: string })?.code !== 'SHARED_ADMISSION_UNAVAILABLE' &&
        (error as { code?: string })?.code !== 'ANILIST_ADMISSION_EXHAUSTED' &&
        (error as { statusCode?: number })?.statusCode !== 401 &&
        (error as { statusCode?: number })?.statusCode !== 403 &&
        !(error instanceof AddonWorkLimitError) &&
        !(error instanceof CachedError)
      ) {
        const errorType = classifyError(error as Error);
        await this.setError(key, errorType, (error as Error).message);
      }
      throw error;
    }
  }
  _refreshInBackground(
    key: string,
    fetchFn: () => Promise<unknown>,
    ttlSeconds: number,
    ttlForResult?: (value: unknown) => number
  ): void {
    if (this.inFlight.has(key)) return;

    const entry = startOpportunisticWork(() =>
      this._executeFetch(key, fetchFn, ttlSeconds, true, ttlForResult)
    );
    if (!entry) return;
    this.inFlight.set(key, entry);
    entry.promise
      .catch((err: unknown) => {
        if (!entry.signal?.aborted) {
          logRepeatedFailure(
            'CacheWrapper',
            `Background refresh failed (${cacheReadLayer(key)}); retaining stale data`,
            err,
            {
              key,
              layer: cacheReadLayer(key),
            }
          );
        }
      })
      .finally(() => {
        if (this.inFlight.get(key) === entry) this.inFlight.delete(key);
      });
  }
  getStats(): CacheWrapperStats {
    const total = this.stats.hits + this.stats.misses;
    const adapterStats = typeof this.adapter.getStats === 'function' ? this.adapter.getStats() : {};
    return {
      ...this.stats,
      hitRate: total > 0 ? ((this.stats.hits / total) * 100).toFixed(1) + '%' : 'N/A',
      inFlightRequests: this.inFlight.size,
      inFlightMax: MAX_IN_FLIGHT,
      adapter: adapterStats as Record<string, unknown>,
    } as CacheWrapperStats;
  }
  resetStats(): void {
    Object.keys(this.stats).forEach((k) => (this.stats[k] = 0));
  }
}
export class CachedError extends Error {
  errorType: CacheErrorType;
  statusCode?: number;
  constructor(errorType: CacheErrorType, message?: string) {
    super(message || `Cached error: ${errorType}`);
    this.name = 'CachedError';
    this.errorType = errorType;
    this.statusCode =
      errorType === 'NOT_FOUND'
        ? 404
        : errorType === 'RATE_LIMITED'
          ? 429
          : errorType === 'TEMPORARY_ERROR'
            ? 503
            : undefined;
  }
}
