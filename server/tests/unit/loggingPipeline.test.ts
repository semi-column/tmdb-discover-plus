import express from 'express';
import request from 'supertest';
import { get, type IncomingMessage } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import {
  getHistory,
  getLiveStore,
  initObservability,
  stopObservability,
  observabilityMiddleware,
} from '../../src/services/observability/index.ts';
import { createLogger } from '../../src/utils/logger.ts';
import { logSwallowedError } from '../../src/utils/helpers.ts';
import { requestIdMiddleware } from '../../src/utils/requestContext.ts';
import { requestLoggingMiddleware } from '../../src/utils/requestLogging.ts';

vi.mock('../../src/config.ts', async (importOriginal) => {
  const { config } = await importOriginal<typeof import('../../src/config.ts')>();
  return {
    config: {
      ...config,
      cache: { ...config.cache, driver: 'memory', redisUrl: '' },
      logging: { ...config.logging, level: 'info' },
      observability: { ...config.observability, enabled: true, redisUrl: '', alertWebhookUrl: '' },
    },
  };
});
vi.mock('../../src/services/observability/system.ts', () => ({
  startSystemSampler: () => () => {},
}));
vi.mock('../../src/services/observability/health.ts', () => ({
  startHealthMonitor: () => () => {},
}));

afterEach(async () => {
  await stopObservability();
  vi.useRealTimers();
});

it('delivers default startup, request and fallback logs into actual history, traces and live tail', async () => {
  vi.useFakeTimers();
  const log = createLogger('pipeline');
  log.info('Startup diagnostic');
  await initObservability();
  const app = express();
  app.use(requestIdMiddleware(), observabilityMiddleware(), requestLoggingMiddleware());
  app.get('/operation', (_req, res) => {
    const data = logSwallowedError('pipeline-fallback', new Error('actual cause'), []);
    log.info('Operation completed');
    log.debug('Debug diagnostic');
    res.json({ ok: true, data });
  });
  await request(app)
    .get('/operation')
    .set('X-Request-Id', 'default.trace')
    .expect(200, { ok: true, data: [] });
  await vi.advanceTimersByTimeAsync(5000);
  const history = getHistory();
  expect(history?.kind).toBe('memory');
  const trace = await history!.getTrace('default.trace');
  expect(trace.logs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ level: 'warn', context: 'pipeline-fallback' }),
      expect.objectContaining({ level: 'info', message: 'Operation completed' }),
      expect.objectContaining({ level: 'debug', message: 'Debug diagnostic' }),
      expect.objectContaining({ level: 'info', message: 'Request completed' }),
    ])
  );
  expect(JSON.stringify(trace.logs)).toContain('actual cause');
  const tail = await (await getLiveStore()).readLogTail(500);
  expect(tail).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ message: 'Startup diagnostic' }),
      expect.objectContaining({ requestId: 'default.trace', message: 'Operation completed' }),
      expect.objectContaining({
        requestId: 'default.trace',
        level: 'debug',
        message: 'Debug diagnostic',
      }),
    ])
  );
});

it('retains a trace and correlated warning when a client disconnects after response headers', async () => {
  vi.useFakeTimers();
  await initObservability();
  const app = express();
  const closed = Promise.withResolvers<void>();
  app.use(requestIdMiddleware(), observabilityMiddleware(), requestLoggingMiddleware());
  app.get('/slow', (_req, res) => {
    res.once('close', () => closed.resolve());
    res.write('started');
  });
  const server = app.listen(0, '127.0.0.1');
  let response: IncomingMessage | undefined;
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected test port');
    response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = get({
        hostname: '127.0.0.1',
        port: address.port,
        path: '/slow',
        headers: { 'X-Request-Id': 'aborted.trace' },
      });
      req.once('error', reject);
      req.once('response', resolve);
    });
    expect(response.statusCode).toBe(200);
    await new Promise<void>((resolve) => response!.once('data', () => resolve()));
    response.destroy();
    await closed.promise;
    await vi.advanceTimersByTimeAsync(5000);
    const trace = await getHistory()!.getTrace('aborted.trace');
    expect(trace.requests[0]?.status).toBe(499);
    expect(trace.logs).toContainEqual(
      expect.objectContaining({
        request_id: 'aborted.trace',
        level: 'warn',
        message: 'Request aborted before response completed',
      })
    );
  } finally {
    response?.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it('stops collecting startup logs when shutdown happens before initialization', async () => {
  vi.resetModules();
  const observability = await import('../../src/services/observability/index.ts');
  const { Collector } = await import('../../src/services/observability/collector.ts');
  const { createLogger } = await import('../../src/utils/logger.ts');
  const records = vi.spyOn(Collector.prototype, 'recordLog');
  try {
    const log = createLogger('early-shutdown');
    log.info('Startup before initialization');
    expect(records).toHaveBeenCalledOnce();
    await observability.stopObservability();
    log.info('After shutdown');
    expect(records).toHaveBeenCalledOnce();
  } finally {
    await observability.stopObservability();
    records.mockRestore();
  }
});
