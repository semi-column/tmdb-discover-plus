import { getCache } from '../cache/index.ts';
import { CachedError, classifyError } from '../cache/CacheWrapper.ts';
import { createLogger } from '../../utils/logger.ts';
import { getTmdbThrottle, RATE_LIMITER_TIMEOUT_CODE } from '../../infrastructure/tmdbThrottle.ts';
import { config } from '../../config.ts';
import {
  getRequestId,
  getRequestSignal,
  throwIfRequestAborted,
  awaitWithRequestAbort,
  measureRequestStage,
} from '../../utils/requestContext.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { TIMEOUTS, CONCURRENCY, CIRCUIT_BREAKER_DEFAULTS } from '../../constants.ts';
import { CACHE_TTLS, tmdbResponseTtl } from '../../cacheTtls.ts';
import { logSwallowedError } from '../../utils/helpers.ts';
import { createRejectedCredentials } from '../../utils/rejectedCredentials.ts';
import { computeApiKeyId } from '../../utils/security.ts';
import { AppError, ErrorCodes } from '../../utils/AppError.ts';
import {
  TMDB_API_ORIGIN,
  TMDB_API_BASE_PATH,
  TMDB_SITE_ORIGIN,
  TMDB_FALLBACK_API_HOST,
} from './constants.ts';

import type { ApiKeyValidationResult, CacheErrorType, Logger } from '../../types/index.ts';

type TmdbFetchError = Error & { code?: string; statusCode?: number; invalidApiKey?: boolean };

type TmdbApiParams = Record<string, string | number | boolean | undefined | null>;
type TmdbFetchOptions = { skipCache?: boolean; cacheOnly?: boolean };

const log = createLogger('tmdb:client') as Logger;
/** TMDB status_code 7 = "Invalid API key"; other 401s can be endpoint permissions, not a bad key. */
const TMDB_INVALID_API_KEY_STATUS = 7;
const rejectedApiKeys = createRejectedCredentials();

function apiKeyStatusCacheKey(apiKeyId: string): string {
  return `tmdb:api-key-status:${apiKeyId}`;
}

async function cacheApiKeyStatus(apiKey: string, valid: boolean): Promise<void> {
  const apiKeyId = await computeApiKeyId(apiKey);
  await getCache().set(
    apiKeyStatusCacheKey(apiKeyId),
    valid ? 'valid' : 'invalid',
    valid ? 3_600 : CACHE_TTLS.TMDB_API_KEY_STATUS
  );
}

const FETCH_TIMEOUT_MS = TIMEOUTS.TMDB_FETCH_MS;
const MAX_IN_FLIGHT = CONCURRENCY.MAX_IN_FLIGHT;

const inFlightRequests = new Map<string, { promise: Promise<unknown>; signal?: AbortSignal }>();
const FALLBACK_HOST_MS = 10 * 60_000;
let fallbackHostUntil = 0;
const validations = new Map<
  string,
  { promise: Promise<ApiKeyValidationResult>; signal?: AbortSignal }
>();

const CIRCUIT_BREAKER = {
  threshold: CIRCUIT_BREAKER_DEFAULTS.THRESHOLD,
  windowMs: CIRCUIT_BREAKER_DEFAULTS.WINDOW_MS,
  cooldownMs: CIRCUIT_BREAKER_DEFAULTS.COOLDOWN_MS,
  failures: [] as number[],
  openedAt: 0,
};

function recordCircuitFailure(): void {
  const now = Date.now();
  CIRCUIT_BREAKER.failures.push(now);
  CIRCUIT_BREAKER.failures = CIRCUIT_BREAKER.failures.filter(
    (ts) => now - ts < CIRCUIT_BREAKER.windowMs
  );
  if (CIRCUIT_BREAKER.failures.length >= CIRCUIT_BREAKER.threshold) {
    CIRCUIT_BREAKER.openedAt = now;
    log.warn('TMDB circuit breaker OPEN', { failures: CIRCUIT_BREAKER.failures.length });
  }
}

function recordCircuitSuccess(): void {
  CIRCUIT_BREAKER.failures = [];
  CIRCUIT_BREAKER.openedAt = 0;
}

function isCircuitOpen(): boolean {
  if (!CIRCUIT_BREAKER.openedAt) return false;
  if (Date.now() - CIRCUIT_BREAKER.openedAt > CIRCUIT_BREAKER.cooldownMs) {
    CIRCUIT_BREAKER.openedAt = 0;
    return false;
  }
  return true;
}

export function getCircuitBreakerState(): {
  state: 'closed' | 'open';
  recentFailures: number;
  openedAt: number;
} {
  return {
    state: isCircuitOpen() ? 'open' : 'closed',
    recentFailures: CIRCUIT_BREAKER.failures.length,
    openedAt: CIRCUIT_BREAKER.openedAt,
  };
}

export function resetCircuitBreaker(): void {
  CIRCUIT_BREAKER.failures = [];
  CIRCUIT_BREAKER.openedAt = 0;
  fallbackHostUntil = 0;
}

export function redactTmdbUrl(urlString: string): string {
  if (typeof urlString !== 'string') return urlString;
  return urlString.replace(/([?&]api_key=)[^&\s]+/gi, '$1[REDACTED]');
}

export function isProbablyAbsoluteUrl(input: string): boolean {
  const s = String(input || '').trim();
  return /^([a-zA-Z][a-zA-Z0-9+.-]*:)?\/\//.test(s);
}

export function normalizeEndpoint(endpoint: string): string {
  const ep = String(endpoint || '').trim();
  if (!ep) throw new Error('Invalid TMDB endpoint: empty');
  if (isProbablyAbsoluteUrl(ep)) throw new Error('Invalid TMDB endpoint: absolute URL not allowed');
  return ep.startsWith('/') ? ep : `/${ep}`;
}

export function assertAllowedUrl(
  url: URL,
  { origin, pathPrefix }: { origin?: string; pathPrefix?: string }
): void {
  if (!(url instanceof URL)) throw new Error('Invalid URL');
  if (url.protocol !== 'https:') throw new Error('Blocked non-HTTPS outbound request');
  if (url.username || url.password) throw new Error('Blocked URL with credentials');
  if (origin && url.origin !== origin)
    throw new Error(`Blocked outbound request to untrusted origin: ${url.origin}`);
  if (pathPrefix && !url.pathname.startsWith(pathPrefix)) {
    throw new Error(`Blocked outbound request to untrusted path: ${url.pathname}`);
  }
}

export function normalizeLoose(s: string): string {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function matchesLoose(haystack: string, needle: string): boolean {
  const h = normalizeLoose(haystack);
  const n = normalizeLoose(needle);
  if (!n) return false;
  return h.includes(n);
}

export async function tmdbFetch(
  endpoint: string,
  apiKey: string,
  params: TmdbApiParams = {},
  retries: number = 3,
  options: TmdbFetchOptions = {}
): Promise<unknown> {
  throwIfRequestAborted();
  const ep = normalizeEndpoint(endpoint);
  if (ep.startsWith('/search/') && [...String(params.query ?? '')].length > 500) {
    log.warn('Invalid TMDB search query length', {
      classification: 'user_config',
      code: ErrorCodes.VALIDATION_ERROR,
    });
    throw new AppError(
      400,
      ErrorCodes.VALIDATION_ERROR,
      'Search query must not exceed 500 characters'
    );
  }
  const url = new URL(TMDB_API_ORIGIN);
  url.pathname = `${TMDB_API_BASE_PATH}${ep}`;

  assertAllowedUrl(url, { origin: TMDB_API_ORIGIN, pathPrefix: `${TMDB_API_BASE_PATH}/` });

  url.searchParams.set('api_key', apiKey);

  Object.entries(params).forEach(([key, value]) => {
    if (key === 'api_key') return;
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });

  const cacheUrl = new URL(url.toString());
  cacheUrl.searchParams.delete('api_key');
  if (/^\/3\/discover\/(movie|tv)$/.test(cacheUrl.pathname)) {
    for (const name of [
      'with_genres',
      'without_genres',
      'with_watch_providers',
      'with_watch_monetization_types',
      'with_networks',
      'with_companies',
      'without_companies',
      'with_keywords',
      'without_keywords',
      'with_cast',
      'with_crew',
      'with_people',
      'with_origin_country',
      'with_release_type',
      'with_status',
      'with_type',
    ]) {
      const value = cacheUrl.searchParams.get(name);
      if (!value || (value.includes(',') && value.includes('|'))) continue;
      const separator = value.includes('|') ? '|' : ',';
      const values = value.split(separator);
      if (values.some((item) => !item)) continue;
      cacheUrl.searchParams.set(name, [...new Set(values)].sort().join(separator));
    }
  }
  cacheUrl.searchParams.sort();
  const cacheKey = cacheUrl.toString();

  if (options.skipCache) {
    return awaitWithRequestAbort(_tmdbFetchInner(url, cacheKey, retries, true));
  }
  if (options.cacheOnly) {
    return awaitWithRequestAbort(_tmdbFetchInner(url, cacheKey, retries, false, true));
  }

  const existingRequest = inFlightRequests.get(cacheKey);
  if (existingRequest) {
    try {
      return await awaitWithRequestAbort(existingRequest.promise);
    } catch (error) {
      throwIfRequestAborted();
      if (!existingRequest.signal?.aborted) throw error;
      if (inFlightRequests.get(cacheKey) === existingRequest) inFlightRequests.delete(cacheKey);
      return tmdbFetch(endpoint, apiKey, params, retries);
    }
  }

  const requestPromise = _tmdbFetchInner(url, cacheKey, retries);
  const entry = { promise: requestPromise, signal: getRequestSignal() };

  if (inFlightRequests.size < MAX_IN_FLIGHT) {
    inFlightRequests.set(cacheKey, entry);
  }

  return awaitWithRequestAbort(requestPromise).finally(() => {
    if (inFlightRequests.get(cacheKey) === entry) inFlightRequests.delete(cacheKey);
  });
}

async function _tmdbFetchInner(
  url: URL,
  cacheKey: string,
  retries: number,
  skipCache = false,
  cacheOnly = false
): Promise<unknown> {
  const cache = getCache();
  const apiKey = url.searchParams.get('api_key') ?? '';

  if (!skipCache && apiKey && rejectedApiKeys.has(apiKey)) {
    const err = new Error('Invalid API key: You must be granted a valid key.') as TmdbFetchError;
    err.statusCode = 401;
    err.invalidApiKey = true;
    throw err;
  }

  if (isCircuitOpen()) {
    const err = new Error('TMDB circuit breaker is open') as TmdbFetchError;
    err.statusCode = 503;
    throw err;
  }

  if (!skipCache) {
    try {
      const cached = (await cache.getEntry(cacheKey, (data) =>
        tmdbResponseTtl(url.pathname.slice(TMDB_API_BASE_PATH.length), data, url.searchParams)
      )) as Record<string, unknown> | null;
      throwIfRequestAborted();
      if (cached !== null && cached !== undefined && !cached.__isStale) {
        if (cached.__errorType) {
          if (cacheOnly) return null;
          throw new CachedError(
            cached.__errorType as CacheErrorType,
            cached.__errorMessage as string
          );
        }
        if (cached.__cacheWrapper) return cached.data;
        return cached;
      }
    } catch (err) {
      throwIfRequestAborted();
      if (err instanceof CachedError) throw err;
      const cacheErr = err as Error;
      log.warn('Cache get failed', { error: cacheErr });
    }
  }

  if (cacheOnly) return null;

  let lastError: TmdbFetchError | undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    let usedFallback = false;
    try {
      throwIfRequestAborted();
      if (config.tmdb.debug) {
        log.debug(`TMDB request (attempt ${attempt + 1})`, { url: redactTmdbUrl(url.toString()) });
      }

      const throttle = getTmdbThrottle();
      await measureRequestStage('tmdb_throttle', () => throttle.acquire());

      throwIfRequestAborted();
      const requestSignal = getRequestSignal();
      const signal = AbortSignal.any([
        AbortSignal.timeout(FETCH_TIMEOUT_MS),
        ...(requestSignal ? [requestSignal] : []),
      ]);
      const target = new URL(url);
      usedFallback = Date.now() < fallbackHostUntil;
      if (usedFallback) target.hostname = TMDB_FALLBACK_API_HOST;
      const response = await fetch(target.toString(), {
        signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'TMDB-Discover-Plus/2.10.5',
        },
      });

      if (!response.ok) {
        if (response.status >= 500 || response.status === 429) {
          if (response.status === 429) {
            const retryAfter = response.headers.get('Retry-After');
            const waitMs = retryAfter ? Math.min(parseInt(retryAfter) * 1000, 10000) || 1000 : 1000;
            log.warn('TMDB 429 — respecting Retry-After', { retryAfter, waitMs });
            await throttle.notifyRateLimited(waitMs);
            await delay(waitMs, undefined, { signal: getRequestSignal() });
          }
          throw Object.assign(new Error(`TMDB API retryable error: ${response.status}`), {
            statusCode: response.status,
          });
        }

        const errorBody = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        const statusMessage =
          typeof errorBody.status_message === 'string' ? errorBody.status_message : undefined;
        const err = new Error(
          statusMessage || `TMDB API error: ${response.status}`
        ) as TmdbFetchError;
        err.statusCode = response.status;
        if (response.status === 401 && errorBody.status_code === TMDB_INVALID_API_KEY_STATUS) {
          rejectedApiKeys.add(apiKey);
          err.invalidApiKey = true;
          await cacheApiKeyStatus(apiKey, false);
        }
        throw err;
      }

      const data: unknown = await response.json();
      throwIfRequestAborted();
      recordCircuitSuccess();

      if (!skipCache) {
        try {
          await cache.set(
            cacheKey,
            data,
            tmdbResponseTtl(url.pathname.slice(TMDB_API_BASE_PATH.length), data, url.searchParams)
          );
        } catch (cacheErr) {
          log.warn('Failed to cache TMDB response', {
            key: cacheKey,
            error: cacheErr,
          });
        }
      }

      return data;
    } catch (err) {
      throwIfRequestAborted();
      const error = err as TmdbFetchError;
      lastError = error;
      const networkCode = error.code ?? (error.cause as { code?: string } | undefined)?.code;
      const isNetworkError =
        [
          'ECONNREFUSED',
          'ECONNRESET',
          'ETIMEDOUT',
          'UND_ERR_CONNECT_TIMEOUT',
          'UND_ERR_HEADERS_TIMEOUT',
          'UND_ERR_BODY_TIMEOUT',
          'UND_ERR_SOCKET',
        ].includes(networkCode ?? '') ||
        error.message.includes('retryable error') ||
        error.name === 'FetchError' ||
        error.name === 'AbortError' ||
        error.name === 'TimeoutError';

      if (['ECONNRESET', 'ECONNREFUSED', 'UND_ERR_SOCKET'].includes(networkCode ?? '')) {
        // Alternate hosts so a block on either one never pins every request to it.
        const useFallback = !usedFallback;
        if (useFallback !== Date.now() < fallbackHostUntil) {
          fallbackHostUntil = useFallback ? Date.now() + FALLBACK_HOST_MS : 0;
          log.warn(
            `TMDB connection failed; using ${useFallback ? TMDB_FALLBACK_API_HOST : 'api.themoviedb.org'}`,
            { error: networkCode }
          );
        }
      }

      if (attempt < retries && isNetworkError) {
        const delayMs = 300 * Math.pow(2, attempt);
        log.warn(`TMDB request failed, retrying in ${delayMs}ms`, {
          attempt: attempt + 1,
          error,
        });
        await delay(delayMs, undefined, { signal: getRequestSignal() });
        continue;
      }

      break;
    }
  }

  const isRateLimiterTimeout = lastError!.code === RATE_LIMITER_TIMEOUT_CODE;
  const isAdmissionUnavailable = lastError!.code === 'SHARED_ADMISSION_UNAVAILABLE';
  if (isAdmissionUnavailable) {
    log.warn('TMDB request blocked by unavailable shared admission', {
      endpoint: url.pathname.slice(0, 80),
      statusCode: 503,
      requestId: getRequestId(),
      ...(lastError!.cause ? { error: lastError!.cause } : {}),
    });
  } else if (isRateLimiterTimeout) {
    log.warn('TMDB request skipped after local rate limiter timeout', {
      endpoint: url.pathname.slice(0, 80),
      requestId: getRequestId(),
    });
  } else if (lastError!.statusCode === 404) {
    log.info('TMDB resource not found', {
      endpoint: url.pathname.slice(0, 80),
      statusCode: 404,
      requestId: getRequestId(),
    });
  } else if (lastError!.invalidApiKey) {
    log.warn('Invalid TMDB API key', {
      classification: 'user_config',
      endpoint: url.pathname.slice(0, 80),
      statusCode: 401,
      requestId: getRequestId(),
    });
  } else {
    log.error('TMDB fetch failed', {
      error: lastError,
      endpoint: url.pathname.slice(0, 80),
      statusCode: lastError!.statusCode,
      requestId: getRequestId(),
    });
  }

  const shouldTrip =
    !isRateLimiterTimeout &&
    !isAdmissionUnavailable &&
    (!lastError!.statusCode ||
      lastError!.statusCode >= 500 ||
      lastError!.statusCode === 429 ||
      ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(lastError!.code || ''));

  if (shouldTrip) {
    recordCircuitFailure();
  }

  const errorType = classifyError(lastError!, lastError!.statusCode) as CacheErrorType;

  // Never cache auth errors (401/403) globally — they are API-key-specific.
  // Caching them would block valid users from getting results for up to 30 minutes.
  const isAuthError = lastError!.statusCode === 401 || lastError!.statusCode === 403;
  // Do not cache transient connection-level errors (resets/timeouts/refused).
  // In filtered/unreliable network environments these are intermittent; caching
  // them on a shared key would block all users (e.g. login validation) for the
  // negative-cache TTL even though the next attempt may well succeed.
  const isTransientNetworkError =
    !lastError!.statusCode &&
    (lastError!.code === 'ECONNREFUSED' ||
      lastError!.code === 'ECONNRESET' ||
      lastError!.code === 'ETIMEDOUT' ||
      lastError!.name === 'FetchError' ||
      lastError!.name === 'AbortError' ||
      lastError!.name === 'TimeoutError' ||
      lastError!.name === 'TypeError' ||
      lastError!.message.includes('fetch failed'));
  if (
    !isAuthError &&
    !isTransientNetworkError &&
    !isRateLimiterTimeout &&
    !isAdmissionUnavailable
  ) {
    try {
      await cache.setError(cacheKey, errorType, lastError!.message);
    } catch (e) {
      log.warn('Failed to cache error response', {
        cacheKey: cacheKey.slice(0, 60),
        error: e,
      });
    }
  }

  throw lastError;
}

export async function tmdbWebsiteFetchJson(
  endpoint: string,
  params: TmdbApiParams = {}
): Promise<unknown> {
  throwIfRequestAborted();
  const ep = normalizeEndpoint(endpoint);
  const url = new URL(TMDB_SITE_ORIGIN);
  url.pathname = ep;

  assertAllowedUrl(url, { origin: TMDB_SITE_ORIGIN });

  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, String(value));
    }
  });

  const cacheKey = `tmdb_site:${url.toString()}`;
  const cache = getCache();

  try {
    const cached = await cache.getEntry(cacheKey, (data) =>
      tmdbResponseTtl(url.pathname, data, url.searchParams)
    );
    if (cached && !cached.__isStale && !cached.__errorType)
      return cached.__cacheWrapper ? cached.data : cached;
  } catch (err) {
    logSwallowedError('tmdb-client:cache-get', err);
  }

  const throttle = getTmdbThrottle();
  await measureRequestStage('tmdb_throttle', () => throttle.acquire());

  const response = await fetch(url.toString(), {
    signal: AbortSignal.any([
      AbortSignal.timeout(FETCH_TIMEOUT_MS),
      ...(getRequestSignal() ? [getRequestSignal()!] : []),
    ]),
    headers: {
      Accept: 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': 'tmdb-discover-plus/2.x',
    },
  });

  if (!response.ok) {
    throw new Error(`TMDB website search error: ${response.status}`);
  }

  const text = await response.text();
  throwIfRequestAborted();
  const trimmed = text.trim();
  const data: unknown = trimmed ? JSON.parse(trimmed) : null;

  try {
    await cache.set(cacheKey, data, tmdbResponseTtl(url.pathname, data, url.searchParams));
  } catch (err) {
    log.warn('Failed to cache TMDB website response', {
      key: cacheKey,
      error: err,
    });
  }

  return data;
}

export async function validateApiKey(apiKey: string): Promise<ApiKeyValidationResult> {
  try {
    await tmdbFetch('/configuration', apiKey, {}, 3, { skipCache: true });
    rejectedApiKeys.delete(apiKey);
    await cacheApiKeyStatus(apiKey, true);
    return { valid: true };
  } catch (error) {
    const fetchError = error as TmdbFetchError;
    if (fetchError.invalidApiKey) {
      return {
        valid: false,
        invalidApiKey: true,
        error: fetchError.message,
      };
    }
    return {
      valid: false,
      unavailable: true,
      error: fetchError.message,
      statusCode: fetchError.statusCode,
    };
  }
}

export async function validateApiKeyCached(apiKey: string): Promise<ApiKeyValidationResult> {
  if (rejectedApiKeys.has(apiKey)) {
    return {
      valid: false,
      invalidApiKey: true,
      error: 'Invalid API key: You must be granted a valid key.',
    };
  }

  const apiKeyId = await computeApiKeyId(apiKey);
  const cached = await getCache().getEntry(apiKeyStatusCacheKey(apiKeyId));
  if (cached && !cached.__errorType && !cached.__isStale) {
    if (cached.data === 'valid') return { valid: true };
    if (cached.data === 'invalid') {
      rejectedApiKeys.add(apiKey);
      return {
        valid: false,
        invalidApiKey: true,
        error: 'Invalid API key: You must be granted a valid key.',
      };
    }
  }
  const pending = validations.get(apiKeyId);
  if (pending) {
    const result = await awaitWithRequestAbort(pending.promise);
    throwIfRequestAborted();
    if (pending.signal?.aborted) return validateApiKeyCached(apiKey);
    return result;
  }
  if (validations.size >= MAX_IN_FLIGHT) {
    log.warn('API key validation coalescing at capacity');
    return validateApiKey(apiKey);
  }
  const entry = { promise: validateApiKey(apiKey), signal: getRequestSignal() };
  validations.set(apiKeyId, entry);
  try {
    return await awaitWithRequestAbort(entry.promise);
  } finally {
    if (validations.get(apiKeyId) === entry) validations.delete(apiKeyId);
  }
}

export function isInvalidApiKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as TmdbFetchError).invalidApiKey === true
  );
}
