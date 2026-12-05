import express from 'express';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { createClientLogRouter } from '../../src/routes/clientLogs.ts';
import { setLogSink } from '../../src/utils/logger.ts';
import { requestIdMiddleware } from '../../src/utils/requestContext.ts';

afterEach(() => setLogSink(null));

function app() {
  const server = express();
  server.use(requestIdMiddleware());
  server.use('/api/client-logs', createClientLogRouter());
  return server;
}
function report(server: ReturnType<typeof app>) {
  return request(server)
    .post('/api/client-logs')
    .set('Host', 'app.example')
    .set('Origin', 'http://app.example')
    .set('X-Client-Log', '1');
}

it('accepts default frontend diagnostics, preserving cause/location and related request ID without secrets', async () => {
  const sink = vi.fn();
  setLogSink(sink);
  await report(app())
    .send({
      level: 'error',
      message: 'React render failed',
      errorMessage: 'token=secret-value',
      stack:
        'Error: token=secret-value\n    at render (https://app.example/assets/app.js?key=secret-value:5:1)',
      path: '/private-config/manifest.json',
      requestId: 'server.request-id',
    })
    .expect(202);
  expect(sink.mock.calls[0]).toMatchObject([
    'error',
    'frontend',
    'React render failed',
    {
      untrusted: true,
      classification: 'frontend',
      relatedRequestId: 'server.request-id',
      error: { message: 'token=[REDACTED]' },
    },
  ]);
  expect(JSON.stringify(sink.mock.calls)).not.toContain('secret-value');
  expect(JSON.stringify(sink.mock.calls)).not.toContain('private-config');
  expect(sink.mock.calls[0][3].error.stack).toContain('app.js:5:1)');
});

it('rejects cross-origin reports and arbitrary data instead of ingesting user configuration', async () => {
  const server = app();
  await request(server)
    .post('/api/client-logs')
    .set('Host', 'app.example')
    .set('Origin', 'https://attacker.example')
    .set('X-Client-Log', '1')
    .send({ level: 'error', message: 'fake' })
    .expect(403);
  await report(server)
    .send({ level: 'error', message: 'fake', config: { apiKey: 'secret' } })
    .expect(400);
  await report(server).send({ level: 'debug', message: 'fake' }).expect(400);
});

it('bounds payload size and anonymous report volume without feature settings', async () => {
  const server = app();
  await report(server)
    .send({ level: 'error', message: 'x'.repeat(15_000) })
    .expect(413);
  for (let index = 0; index < 19; index++)
    await report(server)
      .send({ level: 'info', message: `event ${index}` })
      .expect(202);
  await report(server).send({ level: 'info', message: 'over limit' }).expect(429);
});
