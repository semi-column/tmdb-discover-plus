import { EventEmitter } from 'node:events';
import { createClient, type RedisClientType } from 'redis';
import { TIMEOUTS } from '../../constants.ts';
import { createLogger, logRepeatedFailure } from '../../utils/logger.ts';
import { awaitRedisCommand, redisRecoveryOptions } from '../../utils/redisConnection.ts';
import type { AppLogEvent, InstanceInfo, LiveBatch, TailItem } from './types.ts';

const log = createLogger('obs:live');

const MINUTE_TTL_SEC = 24 * 3600;
const TAIL_MAX = 500;
const INSTANCE_STALE_MS = 90_000;
const LIVE_CHANNEL = 'obs:live';
const LOG_CHANNEL = 'obs:logs';

export interface LiveStore {
  readonly driver: 'redis' | 'memory';
  apply(batch: LiveBatch, hourTtlSec: number): Promise<void>;
  readBuckets(
    kind: 'm' | 'h',
    from: number,
    to: number
  ): Promise<Map<number, Record<string, number>>>;
  countUsers(keys: string[]): Promise<number>;
  readTail(limit: number): Promise<TailItem[]>;
  subscribe(listener: (items: TailItem[]) => void): () => void;
  readLogTail(limit: number): Promise<AppLogEvent[]>;
  subscribeLogs(
    listener: (items: AppLogEvent[]) => void,
    onError?: (error: unknown) => void
  ): () => void;
  heartbeat(instance: string, sample: Record<string, unknown>): Promise<void>;
  listInstances(): Promise<InstanceInfo[]>;
  incr(key: string, ttlSec: number): Promise<number>;
  getCount(key: string): Promise<number>;
  del(key: string): Promise<void>;
  setFlag(key: string, ttlSec: number): Promise<void>;
  hasFlag(key: string): Promise<boolean>;
  close(): Promise<void>;
}

function toNumbers(raw: Record<string, string>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) out[k] = Number(v);
  return out;
}

export class RedisLiveStore implements LiveStore {
  readonly driver = 'redis' as const;
  private client: RedisClientType;
  private subscriber: RedisClientType | null = null;
  private emitter = new EventEmitter();

  constructor(url: string) {
    this.client = createClient({
      url,
      disableOfflineQueue: true,
      commandOptions: { timeout: TIMEOUTS.REDIS_STARTUP_MS },
      ...redisRecoveryOptions(),
    });
    this.client.on('error', (err: Error) => log.warn('Redis error', { error: err }));
    this.client.on('ready', () => log.info('Connected to Redis live store'));
    this.emitter.setMaxListeners(50);
  }

  get isReady(): boolean {
    return this.client.isReady;
  }

  private multi() {
    if (!this.client.isReady) throw new Error('Observability Redis unavailable');
    return this.client.multi();
  }

  async connect(): Promise<void> {
    await this.client.connect();
  }

  async apply(batch: LiveBatch, hourTtlSec: number): Promise<void> {
    const multi = this.multi();
    for (const [minute, fields] of batch.minutes) {
      const key = `obs:m:${minute}`;
      for (const [field, value] of fields) multi.hIncrBy(key, field, value);
      multi.expire(key, MINUTE_TTL_SEC);
    }
    for (const [hour, fields] of batch.hours) {
      const key = `obs:h:${hour}`;
      for (const [field, value] of fields) multi.hIncrBy(key, field, value);
      multi.expire(key, hourTtlSec);
    }
    for (const [suffix, users] of batch.users) {
      const key = `obs:u:${suffix}`;
      multi.pfAdd(key, [...users]);
      multi.expire(key, hourTtlSec);
    }
    if (batch.tail.length) {
      multi.lPush(
        'obs:tail',
        batch.tail.map((item) => JSON.stringify(item))
      );
      multi.lTrim('obs:tail', 0, TAIL_MAX - 1);
      multi.publish(LIVE_CHANNEL, JSON.stringify(batch.tail));
    }
    if (batch.logs?.length) {
      multi.lPush(
        'obs:log-tail',
        batch.logs.map((item) => JSON.stringify(item))
      );
      multi.lTrim('obs:log-tail', 0, TAIL_MAX - 1);
      multi.expire('obs:log-tail', 3600);
      multi.publish(LOG_CHANNEL, JSON.stringify(batch.logs));
    }
    await awaitRedisCommand(multi.exec());
  }

  async readBuckets(kind: 'm' | 'h', from: number, to: number) {
    const out = new Map<number, Record<string, number>>();
    const buckets: number[] = [];
    for (let b = from; b <= to; b++) buckets.push(b);
    for (let i = 0; i < buckets.length; i += 200) {
      const chunk = buckets.slice(i, i + 200);
      const multi = this.multi();
      for (const b of chunk) multi.hGetAll(`obs:${kind}:${b}`);
      const results = (await awaitRedisCommand(multi.exec())) as unknown as Array<
        Record<string, string>
      >;
      chunk.forEach((b, idx) => {
        const raw = results[idx];
        if (raw && Object.keys(raw).length) out.set(b, toNumbers(raw));
      });
    }
    return out;
  }

  async countUsers(keys: string[]): Promise<number> {
    if (!keys.length) return 0;
    return awaitRedisCommand(this.client.pfCount(keys.map((k) => `obs:u:${k}`)));
  }

  async readTail(limit: number): Promise<TailItem[]> {
    const raw = await awaitRedisCommand(
      this.client.lRange('obs:tail', 0, Math.min(limit, TAIL_MAX) - 1)
    );
    return raw.map((item) => JSON.parse(item) as TailItem);
  }

  subscribe(listener: (items: TailItem[]) => void): () => void {
    this.emitter.on('live', listener);
    this.ensureSubscriber();
    return () => this.removeListener('live', listener);
  }

  async readLogTail(limit: number): Promise<AppLogEvent[]> {
    const raw = await awaitRedisCommand(
      this.client.lRange('obs:log-tail', 0, Math.min(limit, TAIL_MAX) - 1)
    );
    return raw.map((item) => JSON.parse(item) as AppLogEvent);
  }

  subscribeLogs(
    listener: (items: AppLogEvent[]) => void,
    onError?: (error: unknown) => void
  ): () => void {
    this.emitter.on('logs', listener);
    if (onError) this.emitter.on('stream-error', onError);
    this.ensureSubscriber();
    return () => {
      if (onError) this.emitter.off('stream-error', onError);
      this.removeListener('logs', listener);
    };
  }

  private removeListener<T>(event: string, listener: (items: T[]) => void): void {
    this.emitter.off(event, listener);
    if (
      this.emitter.listenerCount('live') + this.emitter.listenerCount('logs') === 0 &&
      this.subscriber
    ) {
      const sub = this.subscriber;
      this.subscriber = null;
      if (sub.isOpen) sub.destroy();
    }
  }

  private ensureSubscriber(): void {
    if (!this.subscriber) {
      const sub = this.client.duplicate();
      this.subscriber = sub;
      sub.on('error', (error: Error) => {
        logRepeatedFailure('obs:live', 'Redis subscriber error', error);
        this.emitter.emit('stream-error', error);
      });
      sub
        .connect()
        .then(() =>
          Promise.all(
            [
              ['live', LIVE_CHANNEL],
              ['logs', LOG_CHANNEL],
            ].map(([event, channel]) =>
              sub.subscribe(channel, (message: string) => {
                try {
                  const items: unknown = JSON.parse(message);
                  if (!Array.isArray(items)) throw new Error('Invalid live event payload');
                  this.emitter.emit(event, items);
                } catch (error) {
                  logRepeatedFailure('obs:live', 'Invalid live stream payload', error);
                  this.emitter.emit('stream-error', error);
                }
              })
            )
          )
        )
        .catch((error: Error) => {
          logRepeatedFailure('obs:live', 'Redis subscribe failed', error);
          this.emitter.emit('stream-error', error);
          if (this.subscriber === sub) this.subscriber = null;
          if (sub.isOpen) sub.destroy();
        });
    }
  }

  async heartbeat(instance: string, sample: Record<string, unknown>): Promise<void> {
    await awaitRedisCommand(
      this.multi()
        .zAdd('obs:instances', { score: Date.now(), value: instance })
        .set(`obs:instance:${instance}`, JSON.stringify(sample), { EX: 120 })
        .zRemRangeByScore('obs:instances', 0, Date.now() - 24 * 3600 * 1000)
        .exec()
    );
  }

  async listInstances(): Promise<InstanceInfo[]> {
    const entries = await awaitRedisCommand(this.client.zRangeWithScores('obs:instances', 0, -1));
    const out: InstanceInfo[] = [];
    for (const { value, score } of entries) {
      const fresh = Date.now() - score < INSTANCE_STALE_MS;
      const raw = fresh ? await awaitRedisCommand(this.client.get(`obs:instance:${value}`)) : null;
      out.push({ instance: value, lastSeen: score, sample: raw ? JSON.parse(raw) : null });
    }
    return out.sort((a, b) => b.lastSeen - a.lastSeen);
  }

  async incr(key: string, ttlSec: number): Promise<number> {
    const [count] = (await awaitRedisCommand(
      this.multi().incr(`obs:${key}`).expire(`obs:${key}`, ttlSec, 'NX').exec()
    )) as unknown as [number];
    return Number(count);
  }

  async getCount(key: string): Promise<number> {
    return Number((await awaitRedisCommand(this.client.get(`obs:${key}`))) ?? 0);
  }

  async del(key: string): Promise<void> {
    await awaitRedisCommand(this.client.del(`obs:${key}`));
  }

  async setFlag(key: string, ttlSec: number): Promise<void> {
    await awaitRedisCommand(this.client.set(`obs:${key}`, '1', { EX: ttlSec }));
  }

  async hasFlag(key: string): Promise<boolean> {
    return (await awaitRedisCommand(this.client.exists(`obs:${key}`))) === 1;
  }

  async close(): Promise<void> {
    const subscriber = this.subscriber;
    this.subscriber = null;
    if (subscriber?.isOpen) subscriber.destroy();
    if (this.client.isOpen) this.client.destroy();
  }
}

interface Expiring<T> {
  value: T;
  expiresAt: number;
}

/** Single-process fallback used when Redis is not configured. */
export class MemoryLiveStore implements LiveStore {
  readonly driver = 'memory' as const;
  private buckets = new Map<string, Expiring<Map<string, number>>>();
  private users = new Map<string, Expiring<Set<string>>>();
  private counters = new Map<string, Expiring<number>>();
  private tail: TailItem[] = [];
  private logTail: AppLogEvent[] = [];
  private emitter = new EventEmitter();
  private instances = new Map<string, InstanceInfo>();

  private prune(): void {
    const now = Date.now();
    for (const map of [this.buckets, this.users, this.counters] as Array<
      Map<string, Expiring<unknown>>
    >) {
      for (const [key, entry] of map) if (entry.expiresAt <= now) map.delete(key);
    }
  }

  async apply(batch: LiveBatch, hourTtlSec: number): Promise<void> {
    this.prune();
    const now = Date.now();
    const merge = (key: string, fields: Map<string, number>, ttlSec: number) => {
      const entry = this.buckets.get(key) ?? { value: new Map<string, number>(), expiresAt: 0 };
      for (const [field, value] of fields)
        entry.value.set(field, (entry.value.get(field) ?? 0) + value);
      entry.expiresAt = now + ttlSec * 1000;
      this.buckets.set(key, entry);
    };
    for (const [minute, fields] of batch.minutes) merge(`m:${minute}`, fields, MINUTE_TTL_SEC);
    for (const [hour, fields] of batch.hours) merge(`h:${hour}`, fields, hourTtlSec);
    for (const [suffix, set] of batch.users) {
      const entry = this.users.get(suffix) ?? { value: new Set<string>(), expiresAt: 0 };
      for (const u of set) entry.value.add(u);
      entry.expiresAt = now + hourTtlSec * 1000;
      this.users.set(suffix, entry);
    }
    if (batch.tail.length) {
      this.tail = [...[...batch.tail].reverse(), ...this.tail].slice(0, TAIL_MAX);
      this.emitter.emit('live', batch.tail);
    }
    if (batch.logs?.length) {
      this.logTail = [...[...batch.logs].reverse(), ...this.logTail].slice(0, TAIL_MAX);
      this.emitter.emit('logs', batch.logs);
    }
  }

  async readBuckets(kind: 'm' | 'h', from: number, to: number) {
    const out = new Map<number, Record<string, number>>();
    for (let b = from; b <= to; b++) {
      const entry = this.buckets.get(`${kind}:${b}`);
      if (entry) out.set(b, Object.fromEntries(entry.value));
    }
    return out;
  }

  async countUsers(keys: string[]): Promise<number> {
    const union = new Set<string>();
    for (const key of keys) for (const u of this.users.get(key)?.value ?? []) union.add(u);
    return union.size;
  }

  async readTail(limit: number): Promise<TailItem[]> {
    return this.tail.slice(0, limit);
  }

  subscribe(listener: (items: TailItem[]) => void): () => void {
    this.emitter.on('live', listener);
    return () => this.emitter.off('live', listener);
  }

  async readLogTail(limit: number): Promise<AppLogEvent[]> {
    this.logTail = this.logTail.filter((item) => item.ts > Date.now() - 3_600_000);
    return this.logTail.slice(0, Math.min(limit, TAIL_MAX));
  }

  subscribeLogs(listener: (items: AppLogEvent[]) => void): () => void {
    this.emitter.on('logs', listener);
    return () => this.emitter.off('logs', listener);
  }

  async heartbeat(instance: string, sample: Record<string, unknown>): Promise<void> {
    this.instances.set(instance, { instance, lastSeen: Date.now(), sample });
  }

  async listInstances(): Promise<InstanceInfo[]> {
    const now = Date.now();
    for (const [id, instance] of this.instances) {
      if (now - instance.lastSeen >= 86_400_000) this.instances.delete(id);
    }
    return [...this.instances.values()]
      .map((instance) => ({
        ...instance,
        sample: now - instance.lastSeen < INSTANCE_STALE_MS ? instance.sample : null,
      }))
      .sort((a, b) => b.lastSeen - a.lastSeen);
  }

  async incr(key: string, ttlSec: number): Promise<number> {
    this.prune();
    const entry = this.counters.get(key) ?? { value: 0, expiresAt: Date.now() + ttlSec * 1000 };
    entry.value += 1;
    this.counters.set(key, entry);
    return entry.value;
  }

  async getCount(key: string): Promise<number> {
    this.prune();
    return this.counters.get(key)?.value ?? 0;
  }

  async del(key: string): Promise<void> {
    this.counters.delete(key);
  }

  async setFlag(key: string, ttlSec: number): Promise<void> {
    this.counters.set(key, { value: 1, expiresAt: Date.now() + ttlSec * 1000 });
  }

  async hasFlag(key: string): Promise<boolean> {
    this.prune();
    return this.counters.has(key);
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}
