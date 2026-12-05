import { createClient, type RedisClientType } from 'redis';
import { createLogger, logRepeatedFailure } from '../../utils/logger.ts';
import type { IImdbRatingsAdapter } from '../../types/index.ts';

const log = createLogger('ImdbRatings:Redis');

const RATINGS_HASH = 'imdb:ratings';
const META_PREFIX = 'imdb:meta:';
// Small HSET batches keep each Redis command short, so latency-critical traffic
// (admission, cache, rate limits) can interleave between them.
const PIPELINE_BATCH = 2000;

export class RedisAdapter implements IImdbRatingsAdapter {
  private client: RedisClientType;

  constructor(redisUrl: string) {
    this.client = createClient({ url: redisUrl });
    this.client.on('error', (err: Error) =>
      logRepeatedFailure('ImdbRatings:Redis', 'Redis ratings connection failed', err)
    );
  }

  async connect(): Promise<void> {
    if (!this.client.isOpen) {
      await this.client.connect();
      log.info('Connected to Redis for IMDB ratings');
    }
  }

  private _ensureReady(): void {
    if (!this.client.isOpen) {
      throw new Error('Redis client is not connected');
    }
  }

  async set(imdbId: string, value: string): Promise<void> {
    this._ensureReady();
    await this.client.hSet(RATINGS_HASH, imdbId, value);
  }

  async get(imdbId: string): Promise<string | null> {
    this._ensureReady();
    try {
      const val = await this.client.hGet(RATINGS_HASH, imdbId);
      return val ?? null;
    } catch (err) {
      logRepeatedFailure('ImdbRatings:Redis', 'Redis rating lookup failed', err, { imdbId });
      return null;
    }
  }

  async getMany(imdbIds: string[]): Promise<Map<string, string>> {
    this._ensureReady();
    const result = new Map<string, string>();
    if (imdbIds.length === 0) return result;

    try {
      const replies = await this.client.hmGet(RATINGS_HASH, imdbIds);

      for (let i = 0; i < imdbIds.length; i++) {
        const val = replies[i];
        if (val) result.set(imdbIds[i], val);
      }
    } catch (err) {
      logRepeatedFailure(
        'ImdbRatings:Redis',
        'Redis batch lookup failed; attempting individual lookups',
        err
      );
      for (const id of imdbIds) {
        const val = await this.get(id);
        if (val) result.set(id, val);
      }
    }

    return result;
  }

  async setBatch(entries: [string, string][]): Promise<void> {
    this._ensureReady();

    for (let i = 0; i < entries.length; i += PIPELINE_BATCH) {
      const batch = entries.slice(i, i + PIPELINE_BATCH);
      const map: Record<string, string> = {};
      for (const [id, val] of batch) {
        map[id] = val;
      }
      await this.client.hSet(RATINGS_HASH, map);
    }
  }

  async clear(): Promise<void> {
    this._ensureReady();
    // UNLINK frees the (very large) hash in a background thread; DEL would block Redis.
    await this.client.unlink(RATINGS_HASH);
  }

  async replaceAll(entries: [string, string][]): Promise<void> {
    this._ensureReady();
    const stagingKey = `${RATINGS_HASH}:staging`;
    const retiredKey = `${RATINGS_HASH}:retired`;

    await this.client.unlink([stagingKey, retiredKey]);

    for (let i = 0; i < entries.length; i += PIPELINE_BATCH) {
      const batch = entries.slice(i, i + PIPELINE_BATCH);
      const map: Record<string, string> = {};
      for (const [id, val] of batch) {
        map[id] = val;
      }
      await this.client.hSet(stagingKey, map);
    }

    // Never let RENAME overwrite (and synchronously free) the live hash: move it
    // aside to an empty key first, swap staging in, then UNLINK the old copy.
    if (await this.client.exists(RATINGS_HASH)) {
      await this.client
        .multi()
        .rename(RATINGS_HASH, retiredKey)
        .rename(stagingKey, RATINGS_HASH)
        .exec();
      await this.client.unlink(retiredKey);
    } else {
      await this.client.rename(stagingKey, RATINGS_HASH);
    }
  }

  async count(): Promise<number> {
    this._ensureReady();
    try {
      return await this.client.hLen(RATINGS_HASH);
    } catch (e) {
      logRepeatedFailure('ImdbRatings:Redis', 'Redis dataset count failed', e);
      return 0;
    }
  }

  async setMeta(key: string, value: string): Promise<void> {
    this._ensureReady();
    await this.client.set(`${META_PREFIX}${key}`, value);
  }

  async getMeta(key: string): Promise<string | null> {
    this._ensureReady();
    try {
      return await this.client.get(`${META_PREFIX}${key}`);
    } catch (e) {
      logRepeatedFailure('ImdbRatings:Redis', 'Redis ratings metadata lookup failed', e, { key });
      return null;
    }
  }

  async delMeta(key: string): Promise<void> {
    this._ensureReady();
    await this.client.unlink(`${META_PREFIX}${key}`);
  }

  async destroy(): Promise<void> {
    try {
      if (this.client.isOpen) {
        await this.client.quit();
        log.info('Redis connection closed');
      }
    } catch (err) {
      log.warn('Error closing Redis connection', { error: err });
    }
  }
}
