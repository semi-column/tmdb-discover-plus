import type { IStorageAdapter } from '../../types/index.ts';
import { createLogger } from '../../utils/logger.ts';
import { measureRequestStage } from '../../utils/requestContext.ts';

const log = createLogger('storage');

export function observeStorage(storage: IStorageAdapter, driver: string): IStorageAdapter {
  const methods = new Map<
    PropertyKey,
    { original: unknown; observed: (...args: unknown[]) => Promise<unknown> }
  >();
  return new Proxy(storage, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (
        typeof value !== 'function' ||
        typeof property !== 'string' ||
        property === 'constructor' ||
        property in Object.prototype
      )
        return value;
      const cached = methods.get(property);
      if (cached && cached.original === value) return cached.observed;
      const operation = String(property);
      const write =
        /^(?:save|delete|upsert|increment|set|remove|record|update|reconcile|toggle)/.test(
          operation
        );
      const observed = async (...args: unknown[]) => {
        const started = performance.now();
        try {
          const result: unknown = await measureRequestStage(
            write ? 'storage_write' : 'storage_read',
            () => Promise.resolve(Reflect.apply(value, target, args))
          );
          const durationMs = Math.round(performance.now() - started);
          if (write)
            log.info('Storage mutation completed', {
              driver,
              operation,
              durationMs,
              outcome: result === false ? 'no-op' : 'completed',
            });
          else if (durationMs >= 1000)
            log.warn('Slow storage operation', { driver, operation, durationMs });
          return result;
        } catch (error) {
          log.error('Storage operation failed', {
            driver,
            operation,
            durationMs: Math.round(performance.now() - started),
            error,
          });
          throw error;
        }
      };
      methods.set(property, { original: value, observed });
      return observed;
    },
  });
}
