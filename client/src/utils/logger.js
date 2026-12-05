const LOG_LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const CURRENT_LEVEL = import.meta.env.DEV ? LOG_LEVELS.debug : LOG_LEVELS.info;
const CONSOLE_FN = {
  debug: console.debug,
  info: console.info,
  warn: console.warn,
  error: console.error,
};
const reports = new Map();
let minute = 0;
let sent = 0;
let suppressed = 0;
let lastReportFailure = 0;
let globalLoggingInstalled = false;

function safeText(value, max = 2000) {
  return String(value || '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, (raw) => {
      try {
        const frame = /:\d+:\d+\)?$/.exec(raw)?.[0] ?? '';
        const url = new URL(frame ? raw.slice(0, -frame.length) : raw);
        url.username = '';
        url.password = '';
        url.search = '';
        url.hash = '';
        return url.toString() + frame;
      } catch {
        return '[REDACTED URL]';
      }
    })
    .replace(/\/[^/\s]+\/(manifest\.json|(?:catalog|meta)\/[^\s"']+)/g, '/:user/$1')
    .replace(/(\/(?:api\/config|configure)\/)[^/?\s]+/gi, '$1:user')
    .replace(
      /((?:api[_-]?key|password|token|secret|client[_-]?(?:id|secret)|encryption[_-]?key|user[_-]?id|key|search|query)=)[^&\s/]+/gi,
      '$1[REDACTED]'
    )
    .replace(/(Bearer\s+|Basic\s+)[a-zA-Z0-9._+/=-]+/gi, '$1[REDACTED]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED EMAIL]')
    .slice(0, max);
}

function report(level, message, args) {
  if (level === 'debug' || typeof window === 'undefined' || typeof fetch !== 'function') return;
  const error = args.find((arg) => arg instanceof Error);
  const details = args.find((arg) => arg && typeof arg === 'object' && !(arg instanceof Error));
  const payload = {
    level,
    message: safeText(message),
    path: safeText(details?.path || window.location.pathname, 300),
    ...(error
      ? {
          errorName: safeText(error.name, 80),
          errorMessage: safeText(error.message),
          stack: safeText(error.stack, 4000),
        }
      : {}),
  };
  const requestId = error?.requestId || details?.requestId;
  if (typeof requestId === 'string' && /^[\w.-]{1,128}$/.test(requestId))
    payload.requestId = requestId;
  if (typeof error?.status === 'number') payload.status = error.status;
  if (typeof error?.code === 'string') payload.code = safeText(error.code, 80);
  if (typeof details?.component === 'string') payload.component = safeText(details.component, 200);
  if (typeof details?.attempt === 'number') payload.attempt = details.attempt;
  if (typeof details?.method === 'string') payload.method = safeText(details.method, 10);
  const now = Date.now();
  const signature = `${level}:${payload.message}:${payload.errorName || ''}`;
  const previous = reports.get(signature);
  const currentMinute = Math.floor(now / 60_000);
  if (minute !== currentMinute) {
    minute = currentMinute;
    sent = 0;
  }
  if ((previous !== undefined && now - previous < 60_000) || sent >= 20) {
    suppressed++;
    return;
  }
  if (reports.size >= 200) reports.delete(reports.keys().next().value);
  reports.set(signature, now);
  sent++;
  payload.suppressed = Math.min(suppressed, 1000);
  suppressed = 0;
  const failed = () => {
    if (Date.now() - lastReportFailure >= 60_000) {
      lastReportFailure = Date.now();
      CONSOLE_FN.warn(
        '[App] Client log delivery unavailable; diagnostics remain in the browser console.'
      );
    }
  };
  try {
    Promise.resolve(
      fetch('/api/client-logs', {
        method: 'POST',
        credentials: 'omit',
        keepalive: true,
        headers: { 'Content-Type': 'application/json', 'X-Client-Log': '1' },
        body: JSON.stringify(payload),
      })
    )
      .then((response) => {
        if (!response.ok) throw new Error(`Client log reporting failed (${response.status})`);
      })
      .catch(failed);
  } catch {
    failed();
  }
}

function log(level, message, ...args) {
  if (LOG_LEVELS[level] < CURRENT_LEVEL) return;
  const prefix = `[${new Date().toLocaleTimeString()}] [App]`;
  CONSOLE_FN[level](prefix, message, ...args);
  report(level, message, args);
}

export const logger = {
  debug: (message, ...args) => log('debug', message, ...args),
  info: (message, ...args) => log('info', message, ...args),
  warn: (message, ...args) => log('warn', message, ...args),
  error: (message, ...args) => log('error', message, ...args),
};

export function installGlobalErrorLogging() {
  if (globalLoggingInstalled) return;
  globalLoggingInstalled = true;
  window.addEventListener('error', (event) => {
    if (event.message)
      logger.error('Unhandled browser error', event.error || new Error(event.message));
  });
  window.addEventListener('unhandledrejection', (event) => {
    logger.error(
      'Unhandled promise rejection',
      event.reason instanceof Error ? event.reason : new Error('Non-Error promise rejection')
    );
  });
}
