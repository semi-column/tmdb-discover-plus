import { Router, type Request, type Response } from 'express';
import { config as serverConfig } from '../config.ts';
import { getUserConfig, getApiKeyFromConfig } from '../services/configService.ts';
import type {
  UserConfig,
  ArtworkOptions,
  CatalogFilters,
  TmdbResult,
  TmdbDetails,
  ContentType,
  StremioMeta,
  StremioMetaPreview,
} from '../types/index.ts';
import type { ImdbTitle } from '../services/imdb/types.ts';
import * as tmdb from '../services/tmdb/index.ts';
import * as imdb from '../services/imdb/index.ts';
import * as anilist from '../services/anilist/index.ts';
import {
  shuffleArray,
  getBaseUrl,
  normalizeGenreName,
  parseIdArray,
  setNoCacheHeaders,
} from '../utils/helpers.ts';
import { resolveDynamicDatePreset } from '../utils/dateHelpers.ts';
import { SORT_OPTIONS } from '../services/tmdb/referenceData.ts';
import { createLogger } from '../utils/logger.ts';
import { buildImdbEnrichmentCacheKey } from '../services/imdb/cacheKey.ts';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { etagMiddleware } from '../utils/etag.ts';
import {
  CachedError,
  classifyError,
  INCOMPLETE_RESULT,
  STALE_RESULT,
} from '../services/cache/CacheWrapper.ts';
import { getCache } from '../services/cache/index.ts';
import { buildMetaCacheKey } from '../services/cache/keys.ts';
import {
  isValidUserId,
  isValidContentType,
  sanitizeImdbFilters,
  sanitizeFiltersForSource,
} from '../utils/validation.ts';
import { buildCatalogExtraFromQuery, isNoSelectionGenre } from '../utils/catalogExtras.ts';
import { AppError, sendError, ErrorCodes } from '../utils/AppError.ts';
import { isRequestAborted, throwIfRequestAborted } from '../utils/requestContext.ts';
import { DISPLAY, normalizeBaseUrl, buildCatalogId } from '../constants.ts';
import { CACHE_LIMITS, CACHE_TTLS, LOCAL_CACHE_TTLS, catalogServerTtl } from '../cacheTtls.ts';
import { logSwallowedError } from '../utils/helpers.ts';
import { getAllSources } from '../services/sources/registry.ts';
import { getEntryByPrefixedId } from '../services/animeIdMap/index.ts';
import { resolveRequestedMetaId } from '../utils/metaIdResolution.ts';
import { decrypt } from '../utils/encryption.ts';
import { filterUnknownGenreMetas } from '../utils/catalogGenreFilter.ts';
import { buildArtworkOptions, getPlaceholderUrls } from './handlers/sharedHelpers.ts';
import {
  addonRateLimit,
  addonUserRateLimit,
  invalidAddonRateLimit,
  checkInvalidAddonRateLimit,
} from '../utils/rateLimit.ts';
import { withAddonWork, sendAddonWorkLimit } from '../utils/addonWork.ts';
import { getWatchStreams } from '../services/watchLinks.ts';

// Installs with a revoked TMDB key keep polling (7k 401s/week, mostly one client).
// Let clients and the CDN reuse the 401 for a few minutes instead of re-asking;
// short enough that a user who fixes their key recovers quickly.
const INVALID_KEY_CACHE_CONTROL = 'public, max-age=300';

const log = createLogger('addon');

function resolveUserRegion(userConfig: UserConfig): string | null {
  let region = userConfig.preferences?.region || userConfig.preferences?.countries || null;

  if (!region && Array.isArray(userConfig.catalogs)) {
    const certCatalog = userConfig.catalogs.find(
      (catalog) =>
        catalog.filters?.certificationCountry && catalog.filters.certificationCountry !== 'US'
    );
    if (certCatalog) {
      region = certCatalog.filters.certificationCountry ?? null;
    } else {
      const originCatalog = userConfig.catalogs.find((catalog) => catalog.filters?.countries);
      if (originCatalog) region = originCatalog.filters.countries ?? null;
    }
  }

  if (!region) return null;
  return typeof region === 'string' ? region : String(Array.isArray(region) ? region[0] : region);
}

const recentErrors = new Map<string, number>();
const ERROR_DEDUP_TTL = LOCAL_CACHE_TTLS.ERROR_DEDUP;

const recentErrorsCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [k, ts] of recentErrors) {
    if (now - ts > ERROR_DEDUP_TTL) recentErrors.delete(k);
  }
}, 60_000);
recentErrorsCleanupTimer.unref();

function shouldLogError(userId: string, errorMsg: string): boolean {
  const key = `${userId.slice(0, 8)}:${errorMsg.slice(0, 50)}`;
  const now = Date.now();
  const last = recentErrors.get(key);
  if (last && now - last < ERROR_DEDUP_TTL) return false;
  recentErrors.set(key, now);
  if (recentErrors.size > CACHE_LIMITS.ERROR_DEDUP_MAX_SIZE) {
    for (const [k, ts] of recentErrors) {
      if (now - ts > ERROR_DEDUP_TTL) recentErrors.delete(k);
    }
  }
  return true;
}

const __filename_addon = fileURLToPath(import.meta.url);
const __dirname_addon = path.dirname(__filename_addon);
const STATIC_GENRE_MAP = (() => {
  try {
    const genresPath = path.resolve(__dirname_addon, '..', 'data', 'tmdb_genres.json');
    return JSON.parse(fs.readFileSync(genresPath, 'utf8'));
  } catch (err) {
    logSwallowedError('addon:static-genre-map-load', err);
    return {};
  }
})();

const router = Router();
router.use(addonRateLimit, checkInvalidAddonRateLimit);
router.use(etagMiddleware);

router.param('userId', (req, res, next, value) => {
  if (!isValidUserId(value)) {
    return invalidAddonRateLimit(req, res, (error?: unknown) => {
      if (error) return next(error);
      sendError(res, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid user ID format');
    });
  }
  next();
});

router.param('type', (req, res, next, value) => {
  if (!isValidContentType(value)) {
    return sendError(
      res,
      400,
      ErrorCodes.VALIDATION_ERROR,
      'Invalid content type — must be movie, series, or anime'
    );
  }
  next();
});

router.use('/:userId', async (req, res, next) => {
  try {
    const config = await getUserConfig(req.params.userId);
    if (!config) {
      return invalidAddonRateLimit(req, res, next);
    }
    return addonUserRateLimit(req, res, next);
  } catch (error) {
    log.error('Addon configuration lookup failed', { error });
    res.set('Cache-Control', 'no-store');
    return sendError(res, 503, ErrorCodes.INTERNAL_ERROR, 'Could not load addon configuration');
  }
});

router.use('/:userId', async (req, res, next) => {
  try {
    const config = await getUserConfig(req.params.userId);
    const apiKey = getApiKeyFromConfig(config);
    if (!apiKey) return next();

    const validation = await tmdb.validateApiKeyCached(apiKey);
    throwIfRequestAborted();
    if (res.headersSent || res.destroyed) return;
    if (!validation.valid) {
      // Viewing links can still offer uncached manual lookup during a TMDB outage.
      if (
        !validation.invalidApiKey &&
        (req.method === 'GET' || req.method === 'HEAD') &&
        /^\/stream\/[^/]+\/[^/]+\.json\/?$/i.test(req.path)
      ) {
        return next();
      }
      res.set('Cache-Control', 'no-store');
      return sendError(
        res,
        validation.invalidApiKey ? 401 : 503,
        validation.invalidApiKey ? ErrorCodes.INVALID_API_KEY : ErrorCodes.TMDB_UNAVAILABLE,
        validation.invalidApiKey ? 'Invalid TMDB API key' : 'Could not verify TMDB API key'
      );
    }

    next();
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    if (sendAddonWorkLimit(error, res)) return;
    if (isRequestAborted()) return;
    log.error('Addon API key validation failed', { error: error });
    res.set('Cache-Control', 'no-store');
    return sendError(res, 503, ErrorCodes.TMDB_UNAVAILABLE, 'Could not verify TMDB API key');
  }
});

import {
  buildManifest,
  enrichManifestWithGenres,
  enrichManifestWithExtras,
} from '../services/manifestService.ts';

const TMDB_PAGE_SIZE = DISPLAY.TMDB_PAGE_SIZE;
const IMDB_PAGE_SIZE = DISPLAY.IMDB_PAGE_SIZE;

function pickPreferredMetaLanguage(config: UserConfig | null): string {
  return config?.preferences?.defaultLanguage || 'en';
}

router.get('/:userId/manifest.json', async (req, res) => {
  try {
    const { userId } = req.params;
    const config = await getUserConfig(userId);
    throwIfRequestAborted();
    const baseUrl = getBaseUrl(req);

    const manifest = buildManifest(config, baseUrl);

    if (config) {
      await withAddonWork(userId, async () => {
        await enrichManifestWithGenres(manifest, config);
        await enrichManifestWithExtras(manifest, config);
      });
      throwIfRequestAborted();

      if (config.preferences?.shuffleCatalogs) {
        manifest.catalogs = shuffleArray(manifest.catalogs);
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');
        res.set('Surrogate-Control', 'no-store');
      } else {
        setNoCacheHeaders(res);
      }
    } else {
      setNoCacheHeaders(res);
    }

    if (!res.headersSent && !res.destroyed) res.etagJson(manifest, { extra: userId });
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    if (sendAddonWorkLimit(error, res)) return;
    if (isRequestAborted()) return;
    if (tmdb.isInvalidApiKeyError(error)) {
      res.set('Cache-Control', INVALID_KEY_CACHE_CONTROL);
      return sendError(res, 401, ErrorCodes.INVALID_API_KEY, 'Invalid TMDB API key');
    }
    log.error('Manifest error', { error });
    sendError(res, 500, ErrorCodes.INTERNAL_ERROR, 'Failed to load manifest');
  }
});

router.get('/:userId/stream/:type/:id.json', async (req, res) => {
  try {
    const { userId, type, id } = req.params;
    const userConfig = await getUserConfig(userId);
    throwIfRequestAborted();
    if (!userConfig) {
      res.set('Cache-Control', 'no-store');
      return res.status(404).json({ streams: [] });
    }
    const apiKey = getApiKeyFromConfig(userConfig);
    const result = apiKey
      ? await withAddonWork(userId, () => getWatchStreams(userConfig, apiKey, type, id))
      : { streams: [], cacheMaxAge: 0 };
    throwIfRequestAborted();
    if (res.headersSent || res.destroyed) return;
    res.set(
      'Cache-Control',
      result.cacheMaxAge > 0 ? `public, max-age=${result.cacheMaxAge}` : 'no-store'
    );
    res.etagJson(result, { extra: userId });
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    if (sendAddonWorkLimit(error, res)) return;
    if (isRequestAborted()) return;
    res.set('Cache-Control', 'no-store');
    if (tmdb.isInvalidApiKeyError(error)) {
      return sendError(res, 401, ErrorCodes.INVALID_API_KEY, 'Invalid TMDB API key');
    }
    log.error('Watch links error', { error });
    return sendError(res, 503, ErrorCodes.TMDB_UNAVAILABLE, 'Could not load viewing options');
  }
});

function sendMissingMetadata(res: Response, userId: string, id: string): void {
  res.set('X-Metadata-Status', 'not-found');
  res.set('Cache-Control', 'max-age=60, must-revalidate');
  res.etagJson({ meta: {}, cacheMaxAge: 60 }, { extra: `${userId}:${id}` });
}

function parseExtra(extraString: string | undefined): Record<string, string> {
  if (!extraString) return {};
  const params = new URLSearchParams(extraString);
  const result: Record<string, string> = {};
  for (const [key, value] of params) {
    result[key] = value;
  }
  return result;
}

async function resolveGenreFilter(
  extra: Record<string, string>,
  effectiveFilters: Record<string, unknown>,
  type: string,
  apiKey: string
): Promise<void> {
  if (isNoSelectionGenre(extra.genre)) return;

  try {
    const selected = String(extra.genre)
      .split(',')
      .map((s) => normalizeGenreName(s))
      .filter(Boolean);
    const mediaType = type === 'series' ? 'tv' : 'movie';

    let tmdbGenres = null;
    try {
      tmdbGenres = await tmdb.getGenres(apiKey, type);
    } catch (err) {
      tmdbGenres = null;
    }

    const reverse: Record<string, string> = {};

    if (tmdbGenres && Array.isArray(tmdbGenres)) {
      tmdbGenres.forEach((g) => {
        reverse[normalizeGenreName(g.name)] = String(g.id);
      });
    } else {
      try {
        const staticGenreMap = STATIC_GENRE_MAP;
        const mapping = staticGenreMap[mediaType] || {};
        Object.entries(mapping).forEach(([id, name]) => {
          reverse[normalizeGenreName(name as string)] = String(id);
        });
      } catch (err) {
        log.warn('Could not load static genres for mapping extra.genre', {
          error: err,
        });
      }
    }

    let genreIds = selected.map((name) => reverse[name]).filter(Boolean);

    if (genreIds.length === 0 && Object.keys(reverse).length > 0) {
      const fuzzyMatches = [];
      for (const sel of selected) {
        let found = null;
        if (reverse[sel]) found = reverse[sel];

        if (!found) {
          for (const k of Object.keys(reverse)) {
            if (k.includes(sel) || sel.includes(k)) {
              found = reverse[k];
              break;
            }
          }
        }

        if (!found) {
          const parts = sel.split(' ').filter(Boolean);
          if (parts.length > 0) {
            for (const k of Object.keys(reverse)) {
              const hasAll = parts.every((p) => k.includes(p));
              if (hasAll) {
                found = reverse[k];
                break;
              }
            }
          }
        }

        if (found) {
          fuzzyMatches.push({ selected: sel, matchedId: found });
          genreIds.push(found);
        }
      }
      if (fuzzyMatches.length > 0) {
        log.debug('Fuzzy genre matches applied', { count: fuzzyMatches.length });
      }
    }

    if (genreIds.length > 0) {
      effectiveFilters.genres = genreIds;
      log.debug('Genre filter applied', { genreCount: genreIds.length });
    } else {
      log.debug('No genre mapping found, using stored filters', { selected });
    }
  } catch (err) {
    log.warn('Error mapping extra.genre to IDs', { error: err });
  }
}

function resolveStremioExtras(
  extra: Record<string, string>,
  effectiveFilters: Record<string, unknown>,
  type: string,
  dropdownMode: 'genre' | 'year' | 'sortBy' | 'certification'
): void {
  const dropdownValue = extra.genre;

  if (dropdownMode === 'year' && !isNoSelectionGenre(dropdownValue)) {
    const year = parseInt(dropdownValue, 10);
    if (!isNaN(year)) {
      const isMovie = type === 'movie';
      effectiveFilters[isMovie ? 'releaseDateFrom' : 'airDateFrom'] = `${year}-01-01`;
      effectiveFilters[isMovie ? 'releaseDateTo' : 'airDateTo'] = `${year}-12-31`;
      delete effectiveFilters.datePreset;
      delete effectiveFilters.lastXYears;
    }
  }

  if (dropdownMode === 'sortBy' && !isNoSelectionGenre(dropdownValue)) {
    const catalogType = type === 'series' ? 'series' : 'movie';
    const sortOpts = SORT_OPTIONS[catalogType] || SORT_OPTIONS.movie;
    const match = sortOpts.find((s) => s.label === dropdownValue);
    if (match) {
      effectiveFilters.sortBy = match.value;
    }
  }

  if (dropdownMode === 'certification' && !isNoSelectionGenre(dropdownValue)) {
    effectiveFilters.certification = dropdownValue;
  }

  // Backward compatibility for previously emitted multi-extra manifests
  if (!isNoSelectionGenre(extra.year)) {
    const year = parseInt(extra.year, 10);
    if (!isNaN(year)) {
      const isMovie = type === 'movie';
      effectiveFilters[isMovie ? 'releaseDateFrom' : 'airDateFrom'] = `${year}-01-01`;
      effectiveFilters[isMovie ? 'releaseDateTo' : 'airDateTo'] = `${year}-12-31`;
      delete effectiveFilters.datePreset;
      delete effectiveFilters.lastXYears;
    }
  }

  if (!isNoSelectionGenre(extra.sortBy)) {
    const catalogType = type === 'series' ? 'series' : 'movie';
    const sortOpts = SORT_OPTIONS[catalogType] || SORT_OPTIONS.movie;
    const match = sortOpts.find((s) => s.label === extra.sortBy);
    if (match) {
      effectiveFilters.sortBy = match.value;
    }
  }

  if (!isNoSelectionGenre(extra.certification)) {
    effectiveFilters.certification = extra.certification;
  }
}

async function handleCatalogRequest(
  userId: string,
  type: ContentType,
  catalogId: string,
  extra: Record<string, string>,
  res: Response,
  req: Request
) {
  // Route to a registered source handler when the catalogId is prefixed
  // with a known source id. TMDB has no prefix and is the default
  // fallback below.
  for (const source of getAllSources()) {
    if (source.sourceId === 'tmdb') continue;
    if (source.handleCatalogRequest && catalogId.startsWith(`${source.catalogIdPrefix}-`)) {
      return source.handleCatalogRequest({ userId, type, catalogId, extra, req, res });
    }
  }

  const startTime = Date.now();
  try {
    const skip = parseInt(extra.skip, 10) || 0;
    const search = extra.search || null;

    if (skip < 0 || !Number.isSafeInteger(skip)) {
      res.set('Cache-Control', 'no-store');
      return sendError(res, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid catalog offset');
    }
    const page = Math.floor(skip / TMDB_PAGE_SIZE) + 1;

    log.debug('Catalog request', { catalogId, skip, page, extra });

    const config = await getUserConfig(userId);
    throwIfRequestAborted();
    if (!config) {
      log.debug('No config found', { userId });
      return res.json({ metas: [] });
    }

    const apiKey = getApiKeyFromConfig(config);
    if (!apiKey) {
      log.debug('No API key found for config', { userId });
      return res.json({ metas: [] });
    }

    const artworkOptions = buildArtworkOptions(config, type, 'tmdb');

    let catalogConfig = config.catalogs.find((c) => {
      const id = buildCatalogId('tmdb', c);
      return id === catalogId;
    });

    if (
      !catalogConfig &&
      (catalogId === 'tmdb-search-movie' || catalogId === 'tmdb-search-series')
    ) {
      catalogConfig = {
        _id: catalogId,
        name: 'TMDB Search',
        type: catalogId === 'tmdb-search-movie' ? 'movie' : 'series',
        filters: {},
      };
    }

    if (!catalogConfig) {
      log.debug('Catalog not found', { catalogId });
      return res.json({ metas: [] });
    }
    // Collections are sliced locally; only upstream-paginated TMDB catalogs have this cap.
    const randomized =
      !search &&
      (catalogConfig.filters?.randomize ||
        catalogConfig.filters?.sortBy === 'random' ||
        catalogConfig.filters?.listType === 'random');
    if (page > 500 && (search || catalogConfig.filters?.listType !== 'collection') && !randomized) {
      return res.json({ metas: [] });
    }

    const stremioExtraMode = (() => {
      const explicit = catalogConfig?.filters?.stremioExtraMode;
      if (
        explicit === 'genre' ||
        explicit === 'year' ||
        explicit === 'sortBy' ||
        explicit === 'certification'
      ) {
        return explicit;
      }
      const legacy = Array.isArray(catalogConfig?.filters?.stremioExtras)
        ? catalogConfig.filters.stremioExtras[0]
        : undefined;
      if (
        legacy === 'genre' ||
        legacy === 'year' ||
        legacy === 'sortBy' ||
        legacy === 'certification'
      ) {
        return legacy;
      }
      return 'genre';
    })();

    const effectiveFilters = { ...sanitizeFiltersForSource('tmdb', catalogConfig.filters || {}) };
    if (stremioExtraMode === 'genre') {
      await resolveGenreFilter(extra, effectiveFilters, type, apiKey);
    }
    resolveStremioExtras(extra, effectiveFilters, type, stremioExtraMode);
    const resolvedFilters = resolveDynamicDatePreset(
      effectiveFilters,
      type
    ) as CatalogFilters | null;

    const listType = resolvedFilters?.listType || catalogConfig.filters?.listType;
    const randomize = Boolean(
      resolvedFilters?.randomize ||
      catalogConfig.filters?.randomize ||
      resolvedFilters?.sortBy === 'random'
    );

    const displayLanguage =
      extra.displayLanguage ||
      resolvedFilters?.displayLanguage ||
      catalogConfig.filters?.displayLanguage ||
      config.preferences?.defaultLanguage;
    const userRegion = resolveUserRegion(config);

    const cache = getCache();
    const configVersion = config.updatedAt ? new Date(config.updatedAt).getTime() : 0;
    const catalogCacheKey = `catalog:${userId}:${catalogId}:${type}:${skip}:${extra.genre || ''}:${stremioExtraMode}:${displayLanguage || ''}:${configVersion}`;
    const serverTtl = catalogServerTtl(listType, resolvedFilters || effectiveFilters);

    const computeCatalogMetas = async (): Promise<StremioMetaPreview[]> => {
      let result: { results?: unknown[] } | null = null;

      if (search) {
        if (/^tt\d{7,8}$/i.test(search.trim())) {
          if (page > 1) return [];
          try {
            const found = await tmdb.findByImdbId(apiKey, search.trim(), type, {
              language: displayLanguage,
            });
            if (found?.tmdbId) {
              const details = (await tmdb.getDetails(apiKey, found.tmdbId, type, {
                displayLanguage,
              })) as TmdbDetails | null;
              if (details) {
                (details as TmdbDetails & { imdb_id?: string }).imdb_id =
                  details.external_ids?.imdb_id || search.trim();
                result = { results: [details] };
              }
            }
          } catch (e) {
            throwIfRequestAborted();
            log.warn('IMDb direct lookup failed, falling back to search', {
              search,
              error: e,
            });
          }
        }

        if (!result) {
          result = await tmdb.comprehensiveSearch(apiKey, search, type, page, {
            displayLanguage,
            includeAdult: config.preferences?.includeAdult,
          });
        }
      } else if (listType && listType !== 'discover') {
        result = (await tmdb.fetchSpecialList(apiKey, listType, type, {
          page,
          displayLanguage,
          language: resolvedFilters?.language || catalogConfig.filters?.language,
          region: resolvedFilters?.countries || catalogConfig.filters?.countries,
          collectionId: resolvedFilters?.collectionId || catalogConfig.filters?.collectionId,
          studioId: resolvedFilters?.studioId || catalogConfig.filters?.studioId,
          sortBy: resolvedFilters?.sortBy || catalogConfig.filters?.sortBy,
          randomize,
        })) as { results?: unknown[] } | null;

        if (result?.results && effectiveFilters.genres) {
          const genreIds = new Set(
            (Array.isArray(effectiveFilters.genres)
              ? effectiveFilters.genres
              : [effectiveFilters.genres]
            )
              .map((id: unknown) => Number(id))
              .filter((id: number) => !isNaN(id))
          );
          if (genreIds.size > 0) {
            result.results = result.results.filter((item: unknown) => {
              const ids = (item as { genre_ids?: number[] }).genre_ids;
              if (!Array.isArray(ids)) return true;
              return ids.some((gid: number) => genreIds.has(gid));
            });
          }
        }
      } else {
        result = (await tmdb.discover(apiKey, {
          type,
          ...(resolvedFilters as Record<string, unknown>),
          displayLanguage,
          page,
          randomize,
        })) as { results?: unknown[] } | null;
      }

      const allItems = (result?.results || []) as TmdbResult[];

      const tmdbIds = allItems.map((item) => item.id);
      const detailsMap = await tmdb.batchGetDetails(apiKey, tmdbIds, type, { displayLanguage });

      const detailsForRatings = Array.from(detailsMap.values()).map((d) => ({
        imdb_id: (d as TmdbDetails)?.external_ids?.imdb_id || undefined,
      }));
      let ratingsMap: Map<string, string> | null = null;
      if (!search) {
        try {
          ratingsMap = await tmdb.batchGetCinemetaRatings(detailsForRatings, type);
        } catch (err) {
          logSwallowedError('addon:rating-fetch', err);
        }
      }

      const mapped = (
        await Promise.all(
          allItems.map(async (item) => {
            const details = detailsMap.get(item.id) as TmdbDetails | null;
            if (!details) return null;
            return tmdb.toStremioMetaPreview(
              details,
              type,
              artworkOptions,
              displayLanguage || null,
              ratingsMap,
              userRegion
            );
          })
        )
      ).filter((m): m is StremioMetaPreview => m !== null);

      throwIfRequestAborted();
      return mapped;
    };

    const fetchCatalogMetas = () => withAddonWork(userId, computeCatalogMetas);
    const metas = (
      randomize || search
        ? await fetchCatalogMetas()
        : await cache.wrap(catalogCacheKey, fetchCatalogMetas, serverTtl, { allowStale: true })
    ) as StremioMetaPreview[];
    throwIfRequestAborted();
    if (res.headersSent || res.destroyed) return;

    const baseUrl = normalizeBaseUrl(config.baseUrl || getBaseUrl(req));
    const filteredMetas = filterUnknownGenreMetas(metas, !!resolvedFilters?.excludeUnknownGenres);
    const { posterPlaceholder } = getPlaceholderUrls(baseUrl);
    for (const m of filteredMetas) {
      if (!m.poster) m.poster = posterPlaceholder;
    }

    if (randomize) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.set('Pragma', 'no-cache');
      res.set('Expires', '0');
      res.set('Surrogate-Control', 'no-store');
    } else {
      res.set(
        'Cache-Control',
        `max-age=${CACHE_TTLS.CATALOG_HEADER}, stale-while-revalidate=${CACHE_TTLS.CATALOG_STALE_REVALIDATE}, stale-if-error=${CACHE_TTLS.CATALOG_STALE_IF_ERROR}`
      );
    }

    log.debug('Returning catalog results', {
      count: filteredMetas.length,
      page,
      skip,
      randomize,
      cacheHeader: res.get('Cache-Control'),
      durationMs: Date.now() - startTime,
    });

    if (res.headersSent) return;

    res.etagJson(
      {
        metas: filteredMetas,
        cacheMaxAge: randomize ? 0 : CACHE_TTLS.CATALOG_HEADER,
        staleRevalidate: randomize ? 0 : CACHE_TTLS.CATALOG_STALE_REVALIDATE,
      },
      { extra: `${userId}:${catalogId}:${skip}` }
    );
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    if (sendAddonWorkLimit(error, res)) return;
    if (isRequestAborted()) return;
    if (tmdb.isInvalidApiKeyError(error)) {
      res.set('Cache-Control', INVALID_KEY_CACHE_CONTROL);
      return sendError(res, 401, ErrorCodes.INVALID_API_KEY, 'Invalid TMDB API key');
    }
    if (error instanceof AppError && error.code === ErrorCodes.VALIDATION_ERROR) {
      // A saved catalog that is invalid stays invalid until the user edits it: warn
      // once per user+error every few minutes, and let clients reuse the answer.
      if (shouldLogError(userId, `${catalogId}:${error.message}`)) {
        log.warn('Invalid catalog configuration', {
          catalogId,
          type,
          classification: 'user_config',
          code: error.code,
          error,
        });
      }
      res.set('Cache-Control', 'public, max-age=600');
      return sendError(res, error.statusCode, error.code, error.message);
    }

    const durationMs = Date.now() - startTime;
    const errMsg = (error as Error).message;
    if (shouldLogError(userId, errMsg)) {
      log.error('Catalog error', {
        catalogId,
        type,
        userIdPrefix: userId.slice(0, 8),
        error,
        durationMs,
        isTimeout: (error as Error).name === 'AbortError',
        code: (error as Error & { code?: string }).code || 'CATALOG_FETCH_ERROR',
      });
    }
    res.set('Cache-Control', 'no-store');
    res.set(
      'X-Catalog-Status',
      classifyError(error as Error) === 'NOT_FOUND' ? 'not-found' : 'degraded'
    );
    res.json({ metas: [] });
  }
}

async function handleMetaRequest(
  userId: string,
  type: ContentType,
  id: string,
  extra: Record<string, string>,
  res: Response,
  req: Request
) {
  if ((type as string) === 'tv') type = 'series';
  const stremioType = type;
  const tmdbType: ContentType = type === 'anime' ? 'series' : type;
  const startTime = Date.now();
  try {
    const config = await getUserConfig(userId);
    throwIfRequestAborted();
    if (!config) {
      if (!res.headersSent) res.json({ meta: {} });
      return;
    }

    const apiKey = getApiKeyFromConfig(config);
    if (!apiKey) {
      if (!res.headersSent) res.json({ meta: {} });
      return;
    }

    const artworkOptions = buildArtworkOptions(config, type);

    const requestedId = String(id || '');
    const configuredLanguage = pickPreferredMetaLanguage(config);
    const language = extra?.displayLanguage || configuredLanguage || extra?.language || 'en';
    const baseUrl = getBaseUrl(req);
    const resolvedBaseUrl = normalizeBaseUrl(config.baseUrl || baseUrl);

    log.debug('Meta language resolution', {
      configured: configuredLanguage,
      extraDisplay: extra?.displayLanguage,
      extraLang: extra?.language,
      final: language,
    });
    const cache = getCache();
    const manifestUrl = `${baseUrl}/${userId}/manifest.json`;
    const genreCatalogId =
      (config.catalogs || [])
        .filter(
          (catalog) =>
            catalog.enabled !== false &&
            (catalog.type === stremioType ||
              catalog.type === tmdbType ||
              (!catalog.type && tmdbType === 'movie'))
        )
        .map((catalog) => buildCatalogId('tmdb', catalog))[0] || null;
    const userRegion = resolveUserRegion(config);
    const metaCacheKey = buildMetaCacheKey({
      userId,
      type,
      requestedId,
      language,
      baseUrl: resolvedBaseUrl,
      manifestUrl,
      genreCatalogId,
      userRegion,
      artworkOptions,
    });

    let cacheState = 'miss';

    const computeMeta = async (): Promise<Partial<StremioMeta> | null> => {
      const resolvedId = resolveRequestedMetaId(requestedId, getEntryByPrefixedId);
      let tmdbId = resolvedId.tmdbId;
      let imdbId = resolvedId.imdbId;

      // Hybrid metadata: TMDB is primary for all types. Anime that have no TMDB
      // mapping fall back to AniList (rich anime metadata + real episode lists).
      const resolveAnilistFallbackMeta = async (): Promise<Partial<StremioMeta> | null> => {
        if (stremioType !== 'anime') return null;
        if (!resolvedId.anilistId && !resolvedId.malId) return null;
        return anilist.getAnimeMeta({
          anilistId: resolvedId.anilistId,
          malId: resolvedId.malId,
          type: stremioType,
          requestedId,
          artworkOptions,
        });
      };

      if (!tmdbId && resolvedId.requiresImdbLookup && imdbId) {
        const found = await tmdb.findByImdbId(apiKey, imdbId, tmdbType, { language });
        tmdbId = found?.tmdbId || null;
      }

      if (!tmdbId) return resolveAnilistFallbackMeta();

      const details = (await tmdb.getDetails(apiKey, tmdbId, tmdbType, {
        language,
      })) as TmdbDetails | null;
      if (!details) return resolveAnilistFallbackMeta();

      const detailsImdb = details?.external_ids?.imdb_id || null;
      imdbId = imdbId || detailsImdb;

      const hasLogos = (details?.images?.logos?.length ?? 0) > 0;
      const [episodesResult, allLogos] = await Promise.all([
        tmdbType === 'series'
          ? tmdb.getSeriesEpisodes(apiKey, tmdbId, details as TmdbDetails, {
              language,
              artworkOptions,
            })
          : Promise.resolve(null),
        !hasLogos ? tmdb.getLogos(apiKey, tmdbId, tmdbType) : Promise.resolve(null),
      ]);

      if (episodesResult) {
        log.debug('Fetched series episodes', { tmdbId, episodeCount: episodesResult.length || 0 });
      }

      const fullMeta = await tmdb.toStremioFullMeta(
        details,
        stremioType,
        imdbId,
        requestedId,
        artworkOptions,
        episodesResult,
        language,
        { manifestUrl, genreCatalogId, allLogos, userRegion }
      );

      throwIfRequestAborted();
      if (fullMeta && episodesResult && INCOMPLETE_RESULT in episodesResult) {
        Object.defineProperty(fullMeta, INCOMPLETE_RESULT, { value: true });
      }
      if (fullMeta && episodesResult && STALE_RESULT in episodesResult) {
        Object.defineProperty(fullMeta, STALE_RESULT, { value: true });
      }
      return fullMeta;
    };

    const fetchMeta = () => withAddonWork(userId, computeMeta);
    const metaTtl = (value: unknown): number => {
      const status =
        value && typeof value === 'object' && 'status' in value ? value.status : undefined;
      return serverConfig.features?.demandFirst !== false &&
        tmdbType === 'series' &&
        status !== 'Ended' &&
        status !== 'Canceled' &&
        status !== 'FINISHED' &&
        status !== 'CANCELLED'
        ? CACHE_TTLS.META_ACTIVE_SERIES
        : CACHE_TTLS.META_HEADER;
    };
    const meta = (await cache.wrap(metaCacheKey, fetchMeta, CACHE_TTLS.META_HEADER, {
      allowStale: true,
      ttlForResult: metaTtl,
      onCacheRead: (entry) => {
        cacheState = entry?.__errorType
          ? 'error'
          : entry?.__isStale
            ? 'stale'
            : entry
              ? 'hit'
              : 'miss';
      },
    })) as Partial<StremioMeta> | null;
    if (!meta) {
      log.info('Metadata not found', { id: requestedId, type, cacheState });
      return sendMissingMetadata(res, userId, id);
    }

    const responseMeta = meta;
    const incomplete = INCOMPLETE_RESULT in meta;
    const staleEpisodes = STALE_RESULT in meta;
    const uncacheable = incomplete || staleEpisodes;
    const { posterPlaceholder, backdropPlaceholder } = getPlaceholderUrls(resolvedBaseUrl);
    if (!responseMeta.poster) responseMeta.poster = posterPlaceholder;
    if (responseMeta.videos) {
      for (const v of responseMeta.videos) {
        if (!v.thumbnail) v.thumbnail = backdropPlaceholder;
      }
    }

    log.debug('Meta response served', {
      id: requestedId,
      type,
      userIdPrefix: userId.slice(0, 8),
      language,
      cacheState,
      durationMs: Date.now() - startTime,
      hasVideos: Array.isArray(responseMeta.videos),
      videoCount: Array.isArray(responseMeta.videos) ? responseMeta.videos.length : 0,
    });

    if (res.headersSent) return;

    const cacheMaxAge = metaTtl(meta);
    const staleRevalidate =
      cacheMaxAge === CACHE_TTLS.META_ACTIVE_SERIES
        ? CACHE_TTLS.META_ACTIVE_SERIES
        : CACHE_TTLS.META_STALE_REVALIDATE;
    res.set(
      'Cache-Control',
      `max-age=${cacheMaxAge}, stale-while-revalidate=${staleRevalidate}, stale-if-error=${CACHE_TTLS.CATALOG_STALE_IF_ERROR}`
    );
    if (uncacheable) {
      res.set('Cache-Control', 'no-store');
      res.set('X-Metadata-Status', incomplete ? 'degraded' : 'stale');
    }
    res.etagJson(
      {
        meta: responseMeta,
        cacheMaxAge: uncacheable ? 0 : cacheMaxAge,
        staleRevalidate: uncacheable ? 0 : staleRevalidate,
        staleError: uncacheable ? 0 : CACHE_TTLS.CATALOG_STALE_IF_ERROR,
      },
      { extra: `${userId}:${id}` }
    );
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    if (sendAddonWorkLimit(error, res)) return;
    if (isRequestAborted()) return;
    if (tmdb.isInvalidApiKeyError(error)) {
      res.set('Cache-Control', INVALID_KEY_CACHE_CONTROL);
      return sendError(res, 401, ErrorCodes.INVALID_API_KEY, 'Invalid TMDB API key');
    }

    if (classifyError(error as Error) === 'NOT_FOUND') {
      log.info('Metadata not found', {
        id,
        type,
        cacheState: error instanceof CachedError ? 'negative-hit' : 'miss',
      });
      return sendMissingMetadata(res, userId, id);
    }
    const durationMs = Date.now() - startTime;
    const errMsg = (error as Error).message;
    if (shouldLogError(userId, errMsg)) {
      log.error('Meta error', {
        id,
        type,
        userIdPrefix: userId.slice(0, 8),
        error,
        durationMs,
        isTimeout: (error as Error).name === 'AbortError',
        code: (error as Error & { code?: string }).code || 'META_FETCH_ERROR',
      });
    }
    res.set('Cache-Control', 'no-store');
    return sendError(res, 503, ErrorCodes.TMDB_UNAVAILABLE, 'Metadata is temporarily unavailable');
  }
}

function parseAddonUrlExtra(originalUrl: string, splitId: string, fallback: string): string {
  try {
    const splitMarker = `/${splitId}/`;
    const parts = originalUrl.split(splitMarker);
    if (parts.length > 1) {
      let after = parts[1];
      const qIdx = after.indexOf('?');
      if (qIdx !== -1) after = after.substring(0, qIdx);
      const jsonIdx = after.indexOf('.json');
      if (jsonIdx !== -1) after = after.substring(0, jsonIdx);
      return after;
    }
  } catch (err) {
    logSwallowedError('addon:url-parse', err);
  }
  return fallback;
}

router.get('/:userId/meta/:type/:id/:extra.json', async (req, res) => {
  const { userId, type, id } = req.params;
  const original = req.originalUrl || req.url || '';
  const rawExtra = parseAddonUrlExtra(original, id, req.params.extra || '');

  const extraParams = parseExtra(rawExtra);
  await handleMetaRequest(userId, type as ContentType, id, extraParams, res, req);
});

router.get('/:userId/meta/:type/:id.json', async (req, res) => {
  const { userId, type, id } = req.params;
  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.query)) {
    if (typeof v === 'string') extra[k] = v;
  }
  await handleMetaRequest(userId, type as ContentType, id, extra, res, req);
});

router.get('/:userId/catalog/:type/:catalogId/:extra.json', async (req, res) => {
  const { userId, type, catalogId } = req.params;
  const original = req.originalUrl || req.url || '';
  const rawExtra = parseAddonUrlExtra(original, catalogId, req.params.extra || '');

  const extraParams = parseExtra(rawExtra);
  await handleCatalogRequest(userId, type as ContentType, catalogId, extraParams, res, req);
});

router.get('/:userId/catalog/:type/:catalogId.json', async (req, res) => {
  const { userId, type, catalogId } = req.params;
  const extra = buildCatalogExtraFromQuery(req.query as Record<string, unknown>);
  await handleCatalogRequest(userId, type as ContentType, catalogId, extra, res, req);
});

export { router as addonRouter };
