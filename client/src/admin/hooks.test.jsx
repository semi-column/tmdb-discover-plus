import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAsync, useLogHistory } from './hooks.js';
import { adminApi } from './api.js';

vi.mock('./api.js', () => ({ adminApi: { logs: vi.fn() } }));
beforeEach(() => vi.clearAllMocks());

afterEach(() => vi.useRealTimers());

it('does not pile up polling queries while the previous query is still running', async () => {
  vi.useFakeTimers();
  let resolve;
  const loader = vi.fn(
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  const { result, unmount } = renderHook(() => useAsync(loader, [], { pollMs: 1000 }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(loader).toHaveBeenCalledTimes(1);
  await act(async () => {
    resolve({ ok: true });
  });
  expect(result.current.data).toEqual({ ok: true });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(loader).toHaveBeenCalledTimes(2);
  unmount();
});

const log = (id) => ({
  id: String(id),
  ts: 1000,
  level: 'info',
  context: 'test',
  message: `log-${id}`,
});
const filters = { level: '', q: '', context: '', requestId: '' };

it('preserves MongoDB cursor ordering for logs with equal timestamps', async () => {
  const rows = [log('000000000000000000000a00'), log('0000000000000000000009ff')];
  adminApi.logs.mockResolvedValue({
    rows,
    nextCursor: null,
    range: { from: 0, to: 2000 },
  });
  const { result } = renderHook(() => useLogHistory({ range: '24h' }, filters));
  await waitFor(() => expect(result.current.rows).toEqual(rows));
});

it('retains paged logs, freezes the range and ignores an old filter response', async () => {
  const oldPage = Promise.withResolvers();
  adminApi.logs
    .mockResolvedValueOnce({
      rows: [log(3), log(2)],
      nextCursor: '1970-01-01T00:00:01.000Z|2',
      range: { from: 0, to: 2000 },
    })
    .mockReturnValueOnce(oldPage.promise)
    .mockResolvedValue({ rows: [log(9)], nextCursor: null, range: { from: 0, to: 2000 } });
  const { result, rerender } = renderHook(
    ({ q }) => useLogHistory({ range: '24h' }, { ...filters, q }),
    { initialProps: { q: '' } }
  );
  await waitFor(() => expect(result.current.rows).toHaveLength(2));
  act(() => {
    void result.current.loadOlder();
    void result.current.loadOlder();
  });
  expect(adminApi.logs).toHaveBeenCalledTimes(2);
  expect(adminApi.logs).toHaveBeenLastCalledWith({
    range: 'custom',
    from: 0,
    to: 2000,
    cursor: '1970-01-01T00:00:01.000Z|2',
    limit: 500,
  });
  rerender({ q: 'new filter' });
  await waitFor(() => expect(result.current.rows).toEqual([log(9)]));
  await act(async () => oldPage.resolve({ rows: [log(1)], nextCursor: null }));
  expect(result.current.rows).toEqual([log(9)]);
});

it('keeps older pages and reads every forward page, including late writes, during a burst', async () => {
  vi.useFakeTimers();
  adminApi.logs
    .mockResolvedValueOnce({
      rows: [log(2)],
      nextCursor: '1970-01-01T00:00:01.000Z|2',
      range: { from: 0, to: 2000 },
    })
    .mockResolvedValueOnce({ rows: [log(1)], nextCursor: null })
    .mockResolvedValueOnce({
      rows: Array.from({ length: 500 }, (_, i) => log(i + 3)),
      nextCursor: '1970-01-01T00:00:01.000Z|502',
      range: { from: 0, to: 3000 },
    })
    .mockResolvedValueOnce({
      rows: [log(503), { ...log(504), ts: 950, message: 'Late write' }],
      nextCursor: null,
      range: { from: 0, to: 3000 },
    });
  const { result } = renderHook(() => useLogHistory({ range: '24h' }, filters));
  await act(async () => {});
  await act(async () => result.current.loadOlder());
  expect(result.current.rows.map((row) => row.id)).toEqual(['2', '1']);
  await act(async () => vi.advanceTimersByTimeAsync(10_000));
  expect(result.current.rows).toHaveLength(504);
  expect(result.current.rows[0].id).toBe('503');
  expect(result.current.rows[502].id).toBe('1');
  expect(result.current.rows[503].message).toBe('Late write');
  expect(adminApi.logs.mock.calls[2][0]).toMatchObject({
    range: 'custom',
    from: 0,
    direction: 'newer',
    cursor: undefined,
  });
  expect(adminApi.logs).toHaveBeenLastCalledWith({
    range: 'custom',
    from: 0,
    to: 3000,
    cursor: '1970-01-01T00:00:01.000Z|502',
    direction: 'newer',
    limit: 500,
  });
});
