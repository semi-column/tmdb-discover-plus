import express from 'express';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { config } from '../config.ts';
import { createLogger, logRepeatedFailure } from '../utils/logger.ts';
import { getClientIp } from '../services/observability/identity.ts';
import { getRequestId } from '../utils/requestContext.ts';
import { sendError, ErrorCodes } from '../utils/AppError.ts';

const log = createLogger('frontend');
const fields = new Set([
  'level',
  'message',
  'errorMessage',
  'errorName',
  'stack',
  'component',
  'path',
  'requestId',
  'status',
  'method',
  'code',
  'attempt',
  'suppressed',
]);
const limits: Record<string, number> = {
  message: 2000,
  errorMessage: 2000,
  errorName: 80,
  stack: 4000,
  component: 200,
  path: 300,
  requestId: 128,
  method: 10,
  code: 80,
};

export function createClientLogRouter() {
  const router = express.Router();
  let minute = 0;
  let received = 0;
  const limit = rateLimit({
    windowMs: 60_000,
    limit: 20,
    keyGenerator: (req) => ipKeyGenerator(getClientIp(req)),
    validate: { trustProxy: true },
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => {
      logRepeatedFailure('client-logs', 'Client log intake rate limit exceeded', null, {
        classification: 'frontend',
      });
      res.set('Retry-After', '60');
      sendError(res, 429, ErrorCodes.VALIDATION_ERROR, 'Client log limit exceeded');
    },
  });
  router.post(
    '/',
    (req, res, next) => {
      const origin = req.get('Origin');
      const localOrigin = `${req.protocol}://${req.get('host')}`;
      const configuredOrigin = URL.canParse(config.baseUrl) ? new URL(config.baseUrl).origin : '';
      if (
        req.get('X-Client-Log') !== '1' ||
        !origin ||
        ![localOrigin, configuredOrigin].includes(origin) ||
        (req.get('Sec-Fetch-Site') && req.get('Sec-Fetch-Site') !== 'same-origin')
      )
        return sendError(res, 403, ErrorCodes.FORBIDDEN, 'Same-origin client reports required');
      const current = Math.floor(Date.now() / 60_000);
      if (minute !== current) {
        minute = current;
        received = 0;
      }
      if (++received > 1000) {
        logRepeatedFailure('client-logs', 'Global client log intake budget exceeded', null, {
          classification: 'frontend',
        });
        res.set('Retry-After', '60');
        return sendError(res, 429, ErrorCodes.VALIDATION_ERROR, 'Client log intake busy');
      }
      next();
    },
    limit,
    express.json({ limit: '12kb', strict: true }),
    (req, res) => {
      const body: unknown = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return sendError(res, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid client report');
      const data = body as Record<string, unknown>;
      if (
        Object.keys(data).some((field) => !fields.has(field)) ||
        !['info', 'warn', 'error'].includes(String(data.level)) ||
        typeof data.message !== 'string' ||
        !data.message.trim() ||
        Object.entries(limits).some(
          ([field, max]) =>
            data[field] !== undefined &&
            (typeof data[field] !== 'string' || data[field].length > max)
        ) ||
        (data.requestId !== undefined && !/^[\w.-]{1,128}$/.test(String(data.requestId))) ||
        ['status', 'attempt', 'suppressed'].some(
          (field) =>
            data[field] !== undefined &&
            (typeof data[field] !== 'number' ||
              !Number.isInteger(data[field]) ||
              data[field] < 0 ||
              data[field] > (field === 'status' ? 599 : 1000))
        )
      ) {
        logRepeatedFailure('client-logs', 'Invalid client log payload rejected', null, {
          classification: 'frontend',
        });
        return sendError(res, 400, ErrorCodes.VALIDATION_ERROR, 'Invalid client report fields');
      }
      const level = data.level === 'error' ? 'error' : data.level === 'warn' ? 'warn' : 'info';
      log[level](data.message, {
        untrusted: true,
        classification: 'frontend',
        component: data.component,
        path: data.path,
        method: data.method,
        attempt: data.attempt,
        suppressedReports: data.suppressed,
        relatedRequestId: data.requestId,
        intakeRequestId: getRequestId(),
        error:
          data.errorMessage || data.stack
            ? {
                name: data.errorName || 'BrowserError',
                message: data.errorMessage || data.message,
                stack: data.stack,
                code: data.code,
                status: data.status,
              }
            : null,
      });
      res.set('Cache-Control', 'no-store').status(202).json({ accepted: true });
    }
  );
  return router;
}
