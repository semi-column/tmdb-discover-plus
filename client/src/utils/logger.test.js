import { afterEach, beforeEach, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('reports info/warn/error by default while forwarding only safe diagnostics, not arbitrary arguments', async () => {
  const { logger } = await import('./logger');
  const error = Object.assign(new Error('token=secret-value'), {
    requestId: 'server.request-id',
    status: 503,
  });
  logger.error('API request failed', error, {
    component: 'ApiService',
    path: '/private-config/manifest.json',
    apiKey: 'secret-value',
    config: { query: 'private-search' },
  });
  logger.warn('Fallback used');
  logger.info('Operation completed');
  expect(fetch).toHaveBeenCalledTimes(3);
  const payload = JSON.parse(fetch.mock.calls[0][1].body);
  expect(payload).toMatchObject({
    level: 'error',
    requestId: 'server.request-id',
    path: '/:user/manifest.json',
    status: 503,
  });
  const captured = JSON.stringify(fetch.mock.calls);
  for (const value of ['secret-value', 'private-search', 'private-config'])
    expect(captured).not.toContain(value);
  expect(fetch.mock.calls[0][1]).toMatchObject({ keepalive: true, credentials: 'omit' });
});

it('deduplicates repeated failures and caps report bursts', async () => {
  const { logger } = await import('./logger');
  logger.error('Repeat');
  logger.error('Repeat');
  for (let index = 0; index < 50; index++) logger.info(`Event ${index}`);
  expect(fetch).toHaveBeenCalledTimes(20);
  expect(JSON.parse(fetch.mock.calls[1][1].body).suppressed).toBe(1);
});

it('does not recurse or throw if report delivery fails', async () => {
  fetch.mockImplementation(() => {
    throw new Error('offline');
  });
  const { logger } = await import('./logger');
  expect(() => logger.error('Original failure')).not.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('delivery unavailable'));
});

it('installs browser crash and promise rejection capture once', async () => {
  const add = vi.spyOn(window, 'addEventListener').mockImplementation(() => {});
  const { installGlobalErrorLogging } = await import('./logger');
  installGlobalErrorLogging();
  installGlobalErrorLogging();
  const crash = add.mock.calls.find(([name]) => name === 'error')[1];
  const rejection = add.mock.calls.find(([name]) => name === 'unhandledrejection')[1];
  crash({ message: 'render broke', error: new Error('render broke') });
  rejection({ reason: new Error('promise broke') });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(add.mock.calls.filter(([name]) => name === 'error')).toHaveLength(1);
});
