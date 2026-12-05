import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLogger,
  logRepeatedFailure,
  setLogSink,
  setRuntimeDebugLogging,
} from '../../src/utils/logger.ts';
import { logSwallowedError } from '../../src/utils/helpers.ts';

vi.mock('../../src/config.ts', async (importOriginal) => {
  const { config } = await importOriginal<typeof import('../../src/config.ts')>();
  return { config: { ...config, logging: { ...config.logging, level: 'info' } } };
});

afterEach(() => {
  setLogSink(null);
  setRuntimeDebugLogging(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('default application logging', () => {
  it('captures info/warn/error without debug mode and preserves error causes', () => {
    const sink = vi.fn();
    setLogSink(sink);
    const log = createLogger('test-default');
    log.info('Operation completed', { durationMs: 12 });
    log.warn('Recoverable failure', { error: new Error('outer', { cause: new Error('inner') }) });
    log.error('Operation failed', { error: Object.assign(new Error('failed'), { code: 'EIO' }) });
    expect(sink.mock.calls.map(([level]) => level)).toEqual(['info', 'warn', 'error']);
    expect(sink.mock.calls[1][3].error.cause.message).toBe('inner');
    expect(sink.mock.calls[2][3].error).toMatchObject({ name: 'Error', code: 'EIO' });
    expect(sink.mock.calls[2][3].error.stack).toContain('logger.test.ts');
  });

  it('redacts credentials, searches, private paths and data while hashing identifiers', () => {
    const sink = vi.fn();
    setLogSink(sink);
    createLogger('test-privacy').info(
      'Failed https://user:password@example.com/private-user/manifest.json?api_key=hidden',
      {
        userId: 'private-user',
        apiKey: 'hidden',
        query: 'private-search',
        key: 'cache:hidden:private-user',
        extra: { search: 'private-search' },
        error: new Error(
          'Failed /private-user/catalog/movie/tmdb-1/search=private-search.json token=hidden'
        ),
      }
    );
    const captured = JSON.stringify(sink.mock.calls);
    for (const value of ['private-user', 'password', 'hidden', 'private-search'])
      expect(captured).not.toContain(value);
    expect(sink.mock.calls[0][3].userId).toMatch(/^hash:/);
    expect(sink.mock.calls[0][3].query).toBe('[REDACTED]');
  });

  it('handles circular values, bigints and getters without breaking application code', () => {
    const sink = vi.fn();
    setLogSink(sink);
    const data: Record<string, unknown> = { count: 1n };
    data.self = data;
    Object.defineProperty(data, 'broken', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    expect(() => createLogger('test-bounded').error('Failure', data)).not.toThrow();
    expect(sink.mock.calls[0][3]).toMatchObject({
      count: '1',
      self: '[Circular]',
      broken: '[Accessor]',
    });
  });

  it('surfaces sink failures without breaking requests or flooding stderr', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    setLogSink(() => {
      throw new Error('sink unavailable');
    });
    const log = createLogger('test-sink-failure');
    expect(() => log.info('First event')).not.toThrow();
    expect(() => log.info('Second event')).not.toThrow();
    expect(stderr).toHaveBeenCalledOnce();
    expect(stderr.mock.calls[0][0]).toContain('Application log sink failed');
    expect(stderr.mock.calls[0][0]).toContain('sink unavailable');
  });

  it('makes swallowed failures visible by default and counts suppressed recurrences', () => {
    vi.useFakeTimers();
    const sink = vi.fn();
    setLogSink(sink);
    logSwallowedError('test-fallback', new Error('actual cause'));
    logSwallowedError('test-fallback', new Error('actual cause'));
    expect(sink).toHaveBeenCalledTimes(1);
    expect(sink.mock.calls[0].slice(0, 3)).toEqual([
      'warn',
      'test-fallback',
      'Operation failed; using fallback',
    ]);
    expect(sink.mock.calls[0][3].error.message).toBe('actual cause');
    vi.advanceTimersByTime(60_000);
    logRepeatedFailure(
      'test-fallback',
      'Operation failed; using fallback',
      new Error('actual cause')
    );
    expect(sink.mock.calls[1][3].suppressedSinceLastLog).toBe(1);
  });

  it('expires runtime debug locally even if its remote flag is never refreshed', () => {
    vi.useFakeTimers();
    const sink = vi.fn();
    setLogSink(sink);
    setRuntimeDebugLogging(true);
    createLogger('test-expiry').debug('visible');
    vi.advanceTimersByTime(3_600_001);
    createLogger('test-expiry').debug('expired');
    expect(sink.mock.calls.map((call) => call[2])).toEqual(['visible']);
  });
});
