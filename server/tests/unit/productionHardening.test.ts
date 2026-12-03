import { afterEach, describe, expect, it, vi } from 'vitest';
import { jitterTtl } from '../../src/services/cache/CacheWrapper.ts';
import { forEachWithConcurrency } from '../../src/utils/concurrency.ts';
import { shouldLogRateLimit } from '../../src/utils/rateLimit.ts';
import { RedisAdapter } from '../../src/services/imdbRatings/RedisAdapter.ts';

describe('jitterTtl', () => {
  afterEach(() => {
    process.env.CACHE_TTL_JITTER = '0';
  });

  it('shortens long TTLs by at most 10% and never lengthens them', () => {
    process.env.CACHE_TTL_JITTER = '1';
    expect(jitterTtl(86_400, () => 0)).toBe(86_400);
    expect(jitterTtl(86_400, () => 0.999999)).toBe(86_400 - 8_639);
    expect(jitterTtl(86_400, () => 0.5)).toBe(86_400 - 4_320);
  });

  it('keeps short TTLs exact and can be switched off', () => {
    process.env.CACHE_TTL_JITTER = '1';
    expect(jitterTtl(599, () => 0.9)).toBe(599);
    process.env.CACHE_TTL_JITTER = '0';
    expect(jitterTtl(86_400, () => 0.9)).toBe(86_400);
  });
});

describe('forEachWithConcurrency', () => {
  it('never exceeds the limit and refills a slot as soon as one finishes', async () => {
    let active = 0;
    let peak = 0;
    const started: number[] = [];
    const release = new Map<number, () => void>();
    const run = forEachWithConcurrency([1, 2, 3, 4], 2, async (n) => {
      started.push(n);
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => release.set(n, resolve));
      active--;
    });
    await vi.waitFor(() => expect(started).toEqual([1, 2]));
    // Item 2 finishing frees a slot for item 3 while item 1 is still running.
    release.get(2)!();
    await vi.waitFor(() => expect(started).toEqual([1, 2, 3]));
    release.get(1)!();
    await vi.waitFor(() => expect(started).toEqual([1, 2, 3, 4]));
    release.get(3)!();
    release.get(4)!();
    await run;
    expect(peak).toBe(2);
  });

  it('handles empty input', async () => {
    const fn = vi.fn(async () => {});
    await forEachWithConcurrency([], 10, fn);
    expect(fn).not.toHaveBeenCalled();
  });
});

describe('shouldLogRateLimit', () => {
  it('logs once per key per minute and reports how many were suppressed', () => {
    const key = `test:${Math.random()}`;
    expect(shouldLogRateLimit(key, 1_000)).toBe(0);
    expect(shouldLogRateLimit(key, 2_000)).toBe(false);
    expect(shouldLogRateLimit(key, 3_000)).toBe(false);
    expect(shouldLogRateLimit(key, 61_001)).toBe(2);
  });
});

describe('IMDb ratings RedisAdapter.replaceAll', () => {
  function fakeClient(liveExists: boolean) {
    const calls: string[] = [];
    const multi = {
      rename: vi.fn((from: string, to: string) => {
        calls.push(`multi.rename ${from} ${to}`);
        return multi;
      }),
      exec: vi.fn(async () => {
        calls.push('multi.exec');
      }),
    };
    const client = {
      isOpen: true,
      on: vi.fn(),
      unlink: vi.fn(async (keys: string | string[]) => {
        calls.push(`unlink ${[keys].flat().join(',')}`);
      }),
      del: vi.fn(async () => {
        calls.push('del');
      }),
      hSet: vi.fn(async (key: string, map: Record<string, string>) => {
        calls.push(`hSet ${key} ${Object.keys(map).length}`);
      }),
      exists: vi.fn(async () => (liveExists ? 1 : 0)),
      rename: vi.fn(async (from: string, to: string) => {
        calls.push(`rename ${from} ${to}`);
      }),
      multi: vi.fn(() => multi),
    };
    return { client, calls };
  }

  function adapterWith(client: unknown) {
    const adapter = new RedisAdapter('redis://unused');
    (adapter as unknown as { client: unknown }).client = client;
    return adapter;
  }

  it('moves the live hash aside and frees it with UNLINK, never DEL', async () => {
    const { client, calls } = fakeClient(true);
    const entries = Array.from(
      { length: 4_500 },
      (_, i) => [`tt${i}`, '7|1000'] as [string, string]
    );
    await adapterWith(client).replaceAll(entries);
    expect(client.del).not.toHaveBeenCalled();
    expect(calls).toEqual([
      'unlink imdb:ratings:staging,imdb:ratings:retired',
      'hSet imdb:ratings:staging 2000',
      'hSet imdb:ratings:staging 2000',
      'hSet imdb:ratings:staging 500',
      'multi.rename imdb:ratings imdb:ratings:retired',
      'multi.rename imdb:ratings:staging imdb:ratings',
      'multi.exec',
      'unlink imdb:ratings:retired',
    ]);
  });

  it('renames staging directly when there is no live hash yet', async () => {
    const { client, calls } = fakeClient(false);
    await adapterWith(client).replaceAll([['tt1', '8|5000']]);
    expect(calls.at(-1)).toBe('rename imdb:ratings:staging imdb:ratings');
    expect(client.multi).not.toHaveBeenCalled();
  });
});

describe('artwork host circuit breaker', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stops calling a host that keeps timing out and falls back immediately', async () => {
    const { checkArtworkExists, resetArtworkBreakersForTests } =
      await import('../../src/services/artworkService.ts');
    resetArtworkBreakersForTests();
    const timeout = Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });
    const fetchMock = vi.fn(async () => {
      throw timeout;
    });
    vi.stubGlobal('fetch', fetchMock);
    for (let i = 0; i < 8; i++) {
      expect(await checkArtworkExists(`https://api.top-posters.com/k/imdb/poster/tt${i}.jpg`)).toBe(
        false
      );
    }
    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(await checkArtworkExists('https://api.top-posters.com/k/imdb/poster/tt99.jpg')).toBe(
      false
    );
    expect(fetchMock).toHaveBeenCalledTimes(8);
    resetArtworkBreakersForTests();
  });
});
