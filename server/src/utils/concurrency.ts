import { throwIfRequestAborted } from './requestContext.ts';

/**
 * Run `fn` over `items` with at most `limit` calls in flight.
 *
 * Unlike slicing into fixed batches and awaiting `Promise.all` per batch, a
 * free slot is refilled as soon as any call finishes, so one slow upstream call
 * no longer holds back the other nine. Stops taking new items once the request
 * is aborted.
 */
export async function forEachWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      throwIfRequestAborted();
      await fn(items[next++]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
}
