import type { Request, Response, NextFunction } from 'express';
import { createLogger } from './logger.ts';
import { getRequestLiveState, getRequestSignal } from './requestContext.ts';
import { describePath } from '../services/observability/routeInfo.ts';

const log = createLogger('http');

export function requestLoggingMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const path = req.path;
    if (
      /^\/(?:health|ready)(?:\/|$)/.test(path) ||
      /^\/(?:api\/admin|admin|api\/client-logs|assets|static)(?:\/|$)/.test(path) ||
      /\.(?:js|css|map|png|jpe?g|gif|svg|ico|webp|woff2?)$/i.test(path)
    )
      return next();
    const started = performance.now();
    const state = getRequestLiveState();
    const signal = getRequestSignal();
    let completed = false;
    const record = (aborted: boolean) => {
      if (completed) return;
      completed = true;
      const info = describePath(
        path,
        typeof req.route?.path === 'string' ? `${req.baseUrl || ''}${req.route.path}` : undefined
      );
      const level = aborted ? 'warn' : res.statusCode >= 500 ? 'error' : 'info';
      log[level](aborted ? 'Request aborted before response completed' : 'Request completed', {
        requestId: state?.requestId,
        method: req.method,
        route: info.route,
        path: info.path,
        source: info.source,
        statusCode: aborted ? 499 : res.statusCode,
        outcome: aborted ? 'client_disconnected' : 'completed',
        ...(aborted ? { responseStatus: res.statusCode } : {}),
        durationMs: Math.round(performance.now() - started),
        cache: state?.cache,
        cacheReads: state?.cacheReads,
        timings: state?.timings,
        upstreamCalls: state?.obs.upstreamCalls ?? 0,
        upstreamMs: state?.obs.upstreamMs ?? 0,
        warnings: state?.obs.warningCount ?? 0,
        errors: state?.obs.errorCount ?? 0,
        ...(aborted ? { error: signal?.reason } : {}),
        classification:
          res.statusCode >= 400 && res.statusCode < 500 ? 'user_config' : 'application',
      });
    };
    res.once('finish', () => record(false));
    res.once('close', () => {
      if (!res.writableFinished) record(true);
    });
    next();
  };
}
