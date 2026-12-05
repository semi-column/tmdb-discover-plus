import { createClient, type RedisClientType } from 'redis';
import { createLogger, logRepeatedFailure } from '../../utils/logger.ts';
import { awaitRedisCommand, redisRecoveryOptions } from '../../utils/redisConnection.ts';
import { TIMEOUTS } from '../../constants.ts';
import type { ICacheAdapter } from '../../types/index.ts';

const log = createLogger('RedisAdapter');

export class RedisAdapter implements ICacheAdapter {
  private client: RedisClientType;

  constructor(url: string) {
    this.client = createClient({
      url,
      disableOfflineQueue: true,
      commandOptions: { timeout: TIMEOUTS.REDIS_STARTUP_MS },
      ...redisRecoveryOptions(),
    });
    this.client.on('error', (err: Error) =>
      logRepeatedFailure(
        'RedisAdapter',
        'Redis cache connection failed; cache reads may degrade to misses',
        err
      )
    );
    this.client.on('ready', () => log.info('Redis cache connection ready'));
  }

  // node-redis retries until connected; this only rejects if the client is destroyed.
  async connect(): Promise<void> {
    await this.client.connect();
  }

  async get(key: string): Promise<unknown | null> {
    const val = await awaitRedisCommand(this.client.get(key));
    return val ? JSON.parse(val) : null;
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    const stringified = JSON.stringify(value);
    await awaitRedisCommand(this.client.set(key, stringified, { EX: ttlSeconds }));
  }

  async del(key: string): Promise<void> {
    await awaitRedisCommand(this.client.del(key));
  }

  getStats(): Record<string, unknown> {
    return { driver: 'redis', connected: this.client.isReady };
  }
}
