import express from 'express';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { requestIdMiddleware, trackCacheOperation } from '../../src/utils/requestContext.ts';
import { requestLoggingMiddleware } from '../../src/utils/requestLogging.ts';
import { setLogSink } from '../../src/utils/logger.ts';
import { observeStorage } from '../../src/services/storage/observability.ts';
import { MemoryAdapter } from '../../src/services/storage/MemoryAdapter.ts';

afterEach(() => setLogSink(null));

it('correlates default request summaries, storage failures and stage timings without private paths', async () => {
  const sink = vi.fn();
  setLogSink(sink);
  const storage = new MemoryAdapter();
  const failure = new Error('database unavailable', { cause: new Error('connection reset') });
  vi.spyOn(storage, 'getUserConfig').mockRejectedValue(failure);
  const observed = observeStorage(storage, 'memory');
  const app = express();
  app.use(requestIdMiddleware(), requestLoggingMiddleware());
  app.get('/:userId/manifest.json', async (_req, res) => {
    try {
      trackCacheOperation('errors');
      await observed.getUserConfig('private-user');
      res.json({});
    } catch {
      res.status(503).json({ error: 'Unavailable' });
    }
  });
  await request(app)
    .get('/private-user/manifest.json')
    .set('X-Request-Id', 'trace-test')
    .expect(503);
  const summary = sink.mock.calls.find((call) => call[2] === 'Request completed');
  expect(summary?.[0]).toBe('error');
  expect(summary?.[3]).toMatchObject({
    requestId: 'trace-test',
    statusCode: 503,
    path: '/:user/manifest.json',
    cache: { errors: 1 },
    timings: { storage_read: { calls: 1 } },
  });
  const failureLog = sink.mock.calls.find((call) => call[2] === 'Storage operation failed');
  expect(failureLog?.[3].error.cause.message).toBe('connection reset');
  expect(JSON.stringify(sink.mock.calls)).not.toContain('private-user');
});

it('does not generate application-log traffic from admin log polling or probes', async () => {
  const sink = vi.fn();
  setLogSink(sink);
  const app = express();
  app.use(requestIdMiddleware(), requestLoggingMiddleware());
  app.get('/api/admin/logs', (_req, res) => res.json({ rows: [] }));
  app.get('/health', (_req, res) => res.json({ healthy: true }));
  await request(app).get('/api/admin/logs').expect(200);
  await request(app).get('/health').expect(200);
  expect(sink).not.toHaveBeenCalled();
});
