import { config } from '../config.ts';
import { getRequestId, isRequestAborted, trackRequestLog } from './requestContext.ts';
import { hashIdentifier } from '../services/observability/identity.ts';
import { describePath } from '../services/observability/routeInfo.ts';

import type { Logger } from '../types/index.ts';

const LOG_LEVELS: Record<string, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
  silent: 4,
};

const currentLevel: number = LOG_LEVELS[config.logging.level] ?? LOG_LEVELS.info;
const useJson: boolean = config.logging.format === 'json';
let runtimeDebugUntil = 0;

const SENSITIVE_KEYS = [
  'api_key',
  'apikey',
  'tmdbapikey',
  'password',
  'token',
  'secret',
  'auth',
  'authorization',
  'bearer',
  'secretkey',
  'privatekey',
  'encryptionkey',
  'encryption_key',
  'credential',
  'pass',
  'email',
  'cookie',
  'clientid',
  'jwt',
  'sessiontoken',
];

const PRIVATE_FIELDS = new Set([
  'query',
  'search',
  'extra',
  'filters',
  'formstate',
  'preferences',
  'catalogs',
  'config',
  'body',
  'headers',
  'requestbody',
  'responsebody',
]);
const IDENTIFIER_FIELDS = new Set([
  'userid',
  'useridprefix',
  'configid',
  'originuserid',
  'actoruserid',
  'jti',
  'ip',
  'clientip',
]);
const CACHE_KEY_FIELDS = new Set(['key', 'cachekey', 'storagekey']);
const MAX_SANITIZE_DEPTH = 6;
const MAX_STRING_LENGTH = 2000;

function sanitizeText(value: string): string {
  return value
    .replace(/https?:\/\/[^\s"'<>]+/gi, (raw) => {
      try {
        const frame = /:\d+:\d+\)?$/.exec(raw)?.[0] ?? '';
        const url = new URL(frame ? raw.slice(0, -frame.length) : raw);
        url.username = '';
        url.password = '';
        url.search = '';
        url.hash = '';
        url.pathname = describePath(url.pathname).path;
        if (
          /(^|\.)ratingposterdb\.com$|^api\.top-(?:posters\.com|streaming\.stream)$/.test(
            url.hostname
          )
        )
          url.pathname = url.pathname.replace(/^\/[^/]+/, '/:credential');
        return url.toString() + frame;
      } catch {
        return '[REDACTED URL]';
      }
    })
    .replace(
      /\/[^/\s]+\/(?:manifest\.json|(?:catalog|meta)\/[^\s"']+)/g,
      (path) => describePath(path.split('?')[0]).path
    )
    .replace(/(\/(?:api\/(?:config|configs)|configure)\/)[^/?\s]+/gi, '$1:user')
    .replace(
      /(^|[?&\s/])((?:api[_-]?key|token|key|password|secret|client[_-]?(?:id|secret)|encryption[_-]?key|user[_-]?id|id|search|query|q)=)[^&\s/]+/gi,
      '$1$2[REDACTED]'
    )
    .replace(/(Bearer\s+|Basic\s+)[a-zA-Z0-9._+/=-]+/gi, '$1[REDACTED]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED EMAIL]')
    .slice(0, MAX_STRING_LENGTH);
}

function sanitizeValue(
  value: unknown,
  key: string = '',
  depth: number = 0,
  seen = new WeakSet<object>(),
  budget = { nodes: 500 }
): unknown {
  if (value === null || value === undefined) return value;
  if (depth > MAX_SANITIZE_DEPTH || budget.nodes-- <= 0) return '[Truncated]';

  const lowerKey = String(key).toLowerCase().replace(/[_-]/g, '');
  if (
    SENSITIVE_KEYS.some((sk) => lowerKey.includes(sk.replace(/_/g, ''))) ||
    PRIVATE_FIELDS.has(lowerKey)
  ) {
    return '[REDACTED]';
  }
  if (IDENTIFIER_FIELDS.has(lowerKey) || CACHE_KEY_FIELDS.has(lowerKey))
    return typeof value === 'string' ? `hash:${hashIdentifier(value)}` : '[REDACTED]';

  if (typeof value === 'string') return sanitizeText(value);
  if (typeof value === 'bigint') return String(value);
  if (typeof value !== 'object') return typeof value === 'function' ? '[Function]' : value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (value instanceof Error) {
    const metadata = value as Error & { code?: unknown; statusCode?: unknown; status?: unknown };
    return {
      name: sanitizeText(value.name),
      message: sanitizeValue(value.message, 'message', depth + 1, seen, budget),
      stack: sanitizeValue(value.stack, 'stack', depth + 1, seen, budget),
      ...(metadata.code !== undefined
        ? { code: sanitizeValue(metadata.code, 'code', depth + 1, seen, budget) }
        : {}),
      ...(typeof metadata.statusCode === 'number' ? { statusCode: metadata.statusCode } : {}),
      ...(typeof metadata.status === 'number' ? { status: metadata.status } : {}),
      ...(value.cause !== undefined
        ? { cause: sanitizeValue(value.cause, 'cause', depth + 1, seen, budget) }
        : {}),
    };
  }

  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, '', depth + 1, seen, budget));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value)).slice(
      0,
      50
    )) {
      out[k] =
        'value' in descriptor
          ? sanitizeValue(descriptor.value, k, depth + 1, seen, budget)
          : '[Accessor]';
    }
    return out;
  }

  return value;
}

const output = (level: string, formatted: string): void => {
  const message = String(formatted);
  if (level === 'error') {
    process.stderr.write(message + '\n');
  } else {
    process.stdout.write(message + '\n');
  }
};

function formatMessage(
  level: string,
  context: string,
  message: string,
  safeData: unknown = null
): string {
  const timestamp = new Date().toISOString();
  const requestId = getRequestId();

  if (useJson) {
    const obj: Record<string, unknown> = { timestamp, level, context, message };
    if (requestId) obj.requestId = requestId;
    if (safeData) obj.data = safeData;
    return JSON.stringify(obj);
  }

  const ridTag = requestId ? ` [${requestId}]` : '';
  const prefix = `[${timestamp}] [${level.toUpperCase()}] [${context}]${ridTag}`;
  if (safeData) {
    return `${prefix} ${message} ${JSON.stringify(safeData)}`;
  }
  return `${prefix} ${message}`;
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogSink = (
  level: LogLevel,
  context: string,
  message: string,
  safeData: Record<string, unknown> | null
) => void;

let logSink: LogSink | null = null;
let lastSinkFailureAt = -Infinity;

/** The admin switch is time-limited by its caller and applies across logger instances. */
export function setRuntimeDebugLogging(enabled: boolean): void {
  if (!enabled) runtimeDebugUntil = 0;
  else if (runtimeDebugUntil === 0) runtimeDebugUntil = Date.now() + 3_600_000;
}

/** Receives captured application logs after redaction. */
export function setLogSink(sink: LogSink | null): void {
  logSink = sink;
}

function emitToSink(
  level: LogLevel,
  context: string,
  message: string,
  data: Record<string, unknown> | null
): void {
  if (!logSink) return;
  try {
    logSink(level, context, message, data);
  } catch (error) {
    if (Date.now() - lastSinkFailureAt >= 60_000) {
      lastSinkFailureAt = Date.now();
      output(
        'error',
        formatMessage('error', 'logging', 'Application log sink failed', sanitizeValue({ error }))
      );
    }
  }
}

function emit(
  level: LogLevel,
  context: string,
  message: string,
  data: Record<string, unknown> | null
): void {
  const debugEnabled = runtimeDebugUntil > Date.now() || currentLevel <= LOG_LEVELS.debug;
  if (level === 'debug' && !debugEnabled) return;
  trackRequestLog(level);
  const safeContext = sanitizeText(context);
  const safeMessage = sanitizeText(message);
  const safeData = data ? (sanitizeValue(data) as Record<string, unknown>) : null;
  emitToSink(level, safeContext, safeMessage, safeData);
  if (currentLevel <= LOG_LEVELS[level] || (level === 'debug' && debugEnabled))
    output(level, formatMessage(level, safeContext, safeMessage, safeData));
}

export function createLogger(context: string): Logger {
  return {
    debug: (message, data = null) => emit('debug', context, message, data),
    info: (message, data = null) => emit('info', context, message, data),
    warn: (message, data = null) => emit('warn', context, message, data),
    error: (message, data = null) => emit('error', context, message, data),
  };
}

export const logger: Logger = createLogger('app');

const repeatedFailures = new Map<string, { at: number; suppressed: number }>();

/** Keep the first failure and a per-minute recurrence count, without flooding busy fallbacks. */
export function logRepeatedFailure(
  context: string,
  operation: string,
  error: unknown,
  details: Record<string, unknown> = {}
): void {
  if (isRequestAborted() && error instanceof Error && error.name === 'AbortError') return;
  const key = `${context}:${operation}`;
  const previous = repeatedFailures.get(key);
  if (previous && Date.now() - previous.at < 60_000) {
    previous.suppressed++;
    trackRequestLog('warn');
    return;
  }
  if (repeatedFailures.size >= 1000) repeatedFailures.delete(repeatedFailures.keys().next().value!);
  repeatedFailures.set(key, { at: Date.now(), suppressed: 0 });
  createLogger(context).warn(operation, {
    ...details,
    error,
    ...(previous?.suppressed ? { suppressedSinceLastLog: previous.suppressed } : {}),
  });
}
