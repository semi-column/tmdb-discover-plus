import { createLogger } from '../../utils/logger.ts';
import type {
  CounterBatch,
  AppLogEvent,
  ErrorEvent,
  LiveBatch,
  RequestEvent,
  SystemSample,
  TailItem,
  UpstreamEvent,
} from './types.ts';
import type { LiveStore } from './liveStore.ts';
import type { HistoryStore } from './history/types.ts';
import { INSTANCE_ID } from './identity.ts';

const log = createLogger('obs:collector');

/** Upper bounds (ms) of the latency histogram buckets; the last bucket is open-ended. */
export const LATENCY_BUCKETS = [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000];
const MAX_TAIL_PER_FLUSH = 200;
const MAX_EVENTS_PER_FINGERPRINT_PER_FLUSH = 50;
const MAX_LOG_BUFFER_BYTES = 8 * 1024 * 1024;

export function latencyBucket(ms: number): number {
  const idx = LATENCY_BUCKETS.findIndex((bound) => ms <= bound);
  return idx === -1 ? LATENCY_BUCKETS.length : idx;
}

function bump(batch: CounterBatch, bucket: number, field: string, by = 1): void {
  let fields = batch.get(bucket);
  if (!fields) {
    fields = new Map();
    batch.set(bucket, fields);
  }
  fields.set(field, (fields.get(field) ?? 0) + by);
}

function utcDayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10).replace(/-/g, '');
}

export interface CollectorOptions {
  sampleRate: number;
  slowMs: number;
  maxBuffer: number;
  hourTtlSec: number;
}

export interface CollectorStats {
  dropped: {
    requests: number;
    upstream: number;
    errors: number;
    storageCap: number;
    tail: number;
    sampledErrors: number;
    system: number;
    logs: number;
    liveLogs: number;
  };
  failedWrites: { liveBatches: number; historyBatches: number; historyRecords: number };
  lastFlushAt: number;
  lastFlushMs: number;
  lastFlushError: string;
  storagePaused: boolean;
}

export class Collector {
  private opts: CollectorOptions;
  private live: LiveStore | null = null;
  private history: HistoryStore | null = null;

  private minutes: CounterBatch = new Map();
  private hours: CounterBatch = new Map();
  private users = new Map<string, Set<string>>();
  private tail: TailItem[] = [];
  private requests: RequestEvent[] = [];
  private upstream: UpstreamEvent[] = [];
  private errorEvents: ErrorEvent[] = [];
  private errorRepresentatives = new Map<string, ErrorEvent>();
  private errorGroups = new Map<string, { count: number; first: ErrorEvent; lastTs: number }>();
  private logs: AppLogEvent[] = [];
  private logBytes = 0;
  private liveLogs: AppLogEvent[] = [];
  private liveLogBytes = 0;
  private reportedLogDrops = 0;
  private system: SystemSample[] = [];

  private flushing = false;
  private lastWarnAt = 0;
  readonly stats: CollectorStats = {
    dropped: {
      requests: 0,
      upstream: 0,
      errors: 0,
      storageCap: 0,
      tail: 0,
      sampledErrors: 0,
      system: 0,
      logs: 0,
      liveLogs: 0,
    },
    failedWrites: { liveBatches: 0, historyBatches: 0, historyRecords: 0 },
    lastFlushAt: 0,
    lastFlushMs: 0,
    lastFlushError: '',
    storagePaused: false,
  };

  constructor(opts: CollectorOptions) {
    this.opts = opts;
  }

  setLiveStore(live: LiveStore): void {
    this.live = live;
  }

  /** Raw events are buffered until this is called, so nothing is lost while storage initialises. */
  setHistory(history: HistoryStore): void {
    this.history = history;
  }

  /** True when raw rows must be skipped because OBS_MAX_STORAGE_MB is exceeded. */
  private capped(): boolean {
    this.stats.storagePaused = !!this.history?.isPaused();
    return this.stats.storagePaused;
  }

  recordRequest(event: Omit<RequestEvent, 'weight'>): void {
    const minute = Math.floor(event.ts / 60_000);
    const hour = Math.floor(event.ts / 3_600_000);
    const statusClass = `${Math.floor(event.status / 100)}xx`;
    const isServerError = event.status >= 500;
    const isSlow = event.durationMs >= this.opts.slowMs;

    bump(this.minutes, minute, 'req');
    bump(this.minutes, minute, `sc:${statusClass}`);
    bump(this.minutes, minute, 'dur', event.durationMs);
    bump(this.minutes, minute, `lat:${latencyBucket(event.durationMs)}`);
    if (isSlow) bump(this.minutes, minute, 'slow');
    if (event.cacheHits) bump(this.minutes, minute, 'ch', event.cacheHits);
    if (event.cacheMisses) bump(this.minutes, minute, 'cm', event.cacheMisses);
    bump(this.minutes, minute, `inst:${event.instance}`);

    bump(this.hours, hour, 'req');
    bump(this.hours, hour, `sc:${statusClass}`);
    bump(this.hours, hour, 'dur', event.durationMs);
    bump(this.hours, hour, `lat:${latencyBucket(event.durationMs)}`);
    if (isSlow) bump(this.hours, hour, 'slow');
    if (event.cacheHits) bump(this.hours, hour, 'ch', event.cacheHits);
    if (event.cacheMisses) bump(this.hours, hour, 'cm', event.cacheMisses);
    bump(this.hours, hour, `inst:${event.instance}`);
    bump(this.hours, hour, `st:${event.status}`);
    bump(this.hours, hour, `r:${event.route}`);
    bump(this.hours, hour, `rd:${event.route}`, event.durationMs);
    if (isServerError) bump(this.hours, hour, `re:${event.route}`);
    if (event.status >= 400 && event.status < 500) bump(this.hours, hour, `r4:${event.route}`);
    if (event.resource) bump(this.hours, hour, `res:${event.resource}`);
    if (event.source) bump(this.hours, hour, `src:${event.source}`);
    if (event.contentType) bump(this.hours, hour, `ct:${event.contentType}`);
    bump(this.hours, hour, `cli:${event.client}`);
    if (event.country) bump(this.hours, hour, `cty:${event.country}`);
    if (event.colo) bump(this.hours, hour, `colo:${event.colo}`);

    if (event.userHash) {
      for (const key of [`d:${utcDayKey(event.ts)}`, `h:${hour}`]) {
        let set = this.users.get(key);
        if (!set) {
          set = new Set();
          this.users.set(key, set);
        }
        set.add(event.userHash);
      }
    }

    if (this.tail.length < MAX_TAIL_PER_FLUSH) {
      this.tail.push({
        ts: event.ts,
        requestId: event.requestId,
        instance: event.instance,
        method: event.method,
        path: event.path,
        route: event.route,
        status: event.status,
        durationMs: event.durationMs,
        source: event.source,
        resource: event.resource,
        client: event.client,
        country: event.country,
        cacheHits: event.cacheHits,
        cacheMisses: event.cacheMisses,
        upstreamCalls: event.upstreamCalls,
        errorFp: event.errorFp,
      });
    } else {
      this.stats.dropped.tail++;
    }

    const alwaysKeep = isServerError || isSlow || !!event.errorFp;
    if (!alwaysKeep && Math.random() >= this.opts.sampleRate) return;
    if (this.capped()) {
      this.stats.dropped.storageCap++;
      return;
    }
    if (this.requests.length >= this.opts.maxBuffer) {
      this.stats.dropped.requests++;
      return;
    }
    const weight = alwaysKeep || this.opts.sampleRate <= 0 ? 1 : 1 / this.opts.sampleRate;
    this.requests.push({ ...event, weight });
  }

  recordUpstream(event: UpstreamEvent): void {
    const minute = Math.floor(event.ts / 60_000);
    const hour = Math.floor(event.ts / 3_600_000);
    const p = event.provider;
    const failed = !event.cancelled && (event.status === 0 || event.status >= 500);
    for (const [batch, bucket] of [
      [this.minutes, minute],
      [this.hours, hour],
    ] as const) {
      bump(batch, bucket, `u:${p}`);
      bump(batch, bucket, `ud:${p}`, event.durationMs);
      bump(batch, bucket, `ul:${p}:${latencyBucket(event.durationMs)}`);
      if (failed) bump(batch, bucket, `ue:${p}`);
      if (event.status === 429) bump(batch, bucket, `u429:${p}`);
      if (event.cancelled) bump(batch, bucket, `uc:${p}`);
      if (event.status >= 400 && event.status < 500 && event.status !== 429)
        bump(batch, bucket, `u4:${p}`);
      if (event.timedOut) bump(batch, bucket, `ut:${p}`);
    }

    if (this.capped()) {
      this.stats.dropped.storageCap++;
      return;
    }
    if (this.upstream.length >= this.opts.maxBuffer) {
      this.stats.dropped.upstream++;
      return;
    }
    this.upstream.push(event);
  }

  recordError(event: ErrorEvent): void {
    const minute = Math.floor(event.ts / 60_000);
    const cohort = JSON.stringify([
      event.fingerprint,
      minute,
      event.route,
      event.classification ?? '',
    ]);
    bump(this.minutes, minute, event.level === 'error' ? 'err' : 'warn');
    bump(this.hours, Math.floor(event.ts / 3_600_000), event.level === 'error' ? 'err' : 'warn');

    const group = this.errorGroups.get(event.fingerprint);
    if (group) {
      group.count++;
      group.lastTs = event.ts;
    } else {
      this.errorGroups.set(event.fingerprint, { count: 1, first: event, lastTs: event.ts });
    }
    const currentGroup = this.errorGroups.get(event.fingerprint)!;
    if (this.capped()) {
      this.stats.dropped.storageCap++;
      return;
    }
    if (currentGroup.count > MAX_EVENTS_PER_FINGERPRINT_PER_FLUSH) {
      const representative = this.errorRepresentatives.get(cohort);
      if (representative) {
        this.stats.dropped.sampledErrors++;
        representative.occurrences = (representative.occurrences ?? 1) + 1;
        return;
      }
    }
    if (this.errorEvents.length >= this.opts.maxBuffer) {
      this.stats.dropped.errors++;
      return;
    }
    const sample = { ...event, occurrences: 1 };
    this.errorEvents.push(sample);
    this.errorRepresentatives.set(cohort, sample);
  }

  recordLog(event: AppLogEvent): void {
    const bytes = Buffer.byteLength(JSON.stringify(event));
    if (
      this.liveLogs.length >= this.opts.maxBuffer ||
      this.liveLogBytes + bytes > MAX_LOG_BUFFER_BYTES
    )
      this.stats.dropped.liveLogs++;
    else {
      this.liveLogs.push(event);
      this.liveLogBytes += bytes;
    }
    if (this.capped()) {
      this.stats.dropped.storageCap++;
      return;
    }
    if (this.logs.length >= this.opts.maxBuffer || this.logBytes + bytes > MAX_LOG_BUFFER_BYTES) {
      this.stats.dropped.logs++;
      return;
    }
    this.logs.push(event);
    this.logBytes += bytes;
  }

  recordSystem(sample: SystemSample): void {
    if (this.capped()) {
      this.stats.dropped.storageCap++;
      return;
    }
    this.system.push(sample);
    if (this.system.length > 1000) {
      this.system.shift();
      this.stats.dropped.system++;
    }
  }

  private warnThrottled(message: string, err: unknown): void {
    this.stats.lastFlushError = `${message}: ${(err as Error)?.message ?? String(err)}`;
    if (Date.now() - this.lastWarnAt < 60_000) return;
    this.lastWarnAt = Date.now();
    log.warn(message, { error: err });
  }

  async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    const started = Date.now();
    this.stats.lastFlushError = '';

    const liveBatch: LiveBatch = {
      minutes: this.minutes,
      hours: this.hours,
      users: this.users,
      tail: this.tail,
      logs: this.liveLogs,
    };
    this.minutes = new Map();
    this.hours = new Map();
    this.users = new Map();
    this.tail = [];
    this.liveLogs = [];
    this.liveLogBytes = 0;
    if (this.stats.dropped.liveLogs > this.reportedLogDrops) {
      liveBatch.logs!.push({
        ts: Date.now(),
        level: 'warn',
        context: 'obs:collector',
        message: 'Live log buffer full; events dropped',
        data: { dropped: this.stats.dropped.liveLogs - this.reportedLogDrops },
        requestId: '',
        instance: INSTANCE_ID,
        route: '',
      });
      this.reportedLogDrops = this.stats.dropped.liveLogs;
    }

    // Keep raw buffers in place until a history store is attached.
    const history = this.history;
    const requests = history ? this.requests : [];
    const upstream = history ? this.upstream : [];
    const errorEvents = history ? this.errorEvents : [];
    const errorGroups = history ? this.errorGroups : new Map();
    const logs = history ? this.logs : [];
    const system = history ? this.system : [];
    if (history) {
      this.requests = [];
      this.upstream = [];
      this.errorEvents = [];
      this.errorRepresentatives = new Map();
      this.errorGroups = new Map();
      this.logs = [];
      this.logBytes = 0;
      this.system = [];
    }

    try {
      const hasLiveData =
        liveBatch.minutes.size ||
        liveBatch.hours.size ||
        liveBatch.tail.length ||
        liveBatch.logs?.length;
      if (this.live && hasLiveData) {
        try {
          await this.live.apply(liveBatch, this.opts.hourTtlSec);
        } catch (err) {
          this.stats.failedWrites.liveBatches++;
          this.warnThrottled('Live store flush failed', err);
        }
      }
      if (history) {
        const writes = [
          requests.length
            ? { records: requests.length, promise: history.insertRequests(requests) }
            : null,
          upstream.length
            ? { records: upstream.length, promise: history.insertUpstream(upstream) }
            : null,
          errorEvents.length || errorGroups.size
            ? {
                records: errorEvents.length + errorGroups.size,
                promise: history.insertErrors(errorEvents, errorGroups),
              }
            : null,
          logs.length ? { records: logs.length, promise: history.insertLogs(logs) } : null,
          system.length ? { records: system.length, promise: history.insertSystem(system) } : null,
        ].filter((write): write is { records: number; promise: Promise<void> } => write !== null);
        const results = await Promise.allSettled(writes.map((write) => write.promise));
        for (const [index, r] of results.entries()) {
          if (r.status === 'rejected') {
            this.stats.failedWrites.historyBatches++;
            this.stats.failedWrites.historyRecords += writes[index].records;
            this.warnThrottled(`History (${history.kind}) flush failed`, r.reason);
          }
        }
      }
      this.stats.lastFlushAt = Date.now();
      this.stats.lastFlushMs = Date.now() - started;
    } finally {
      this.flushing = false;
    }
  }
}
