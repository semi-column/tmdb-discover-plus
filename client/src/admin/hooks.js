import { useEffect, useRef, useState } from 'react';
import { adminApi } from './api.js';

const newestLogs = (rows) =>
  [...new Map(rows.map((row) => [row.id, row])).values()].sort(
    (a, b) =>
      new Date(b.ts) - new Date(a.ts) || b.id.length - a.id.length || b.id.localeCompare(a.id)
  );
const EMPTY_LOG_HISTORY = {
  rows: [],
  loading: true,
  loadingOlder: false,
  hasOlder: false,
  error: null,
};

/** Cursor pages retain older lines; polling reads forward so bursts cannot skip a page. */
export function useLogHistory(rangeParams, filters, { enabled = true, paused = false } = {}) {
  const [state, setState] = useState({ ...EMPTY_LOG_HISTORY, query: null });
  const loadOlderRef = useRef(() => {});
  const pausedRef = useRef(paused);
  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);
  const query = JSON.stringify({
    ...rangeParams,
    ...Object.fromEntries(Object.entries(filters).filter(([, value]) => value)),
    limit: 500,
  });

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let polling = false;
    let paging = false;
    let olderCursor;
    let snapshot;
    let pollTo;
    const params = JSON.parse(query);
    const append = (rows) =>
      setState((current) => ({ ...current, rows: newestLogs([...rows, ...current.rows]) }));
    const fail = (error) => {
      if (!cancelled)
        setState((current) => ({
          ...(current.query === query ? current : EMPTY_LOG_HISTORY),
          query,
          error,
          loading: false,
        }));
    };
    const initial = async () => {
      polling = true;
      try {
        const data = await adminApi.logs(params);
        if (cancelled) return;
        olderCursor = data.nextCursor;
        snapshot = data.range;
        pollTo = data.range.to;
        setState({
          query,
          rows: newestLogs(data.rows),
          loading: false,
          loadingOlder: false,
          hasOlder: !!olderCursor,
          error: null,
        });
      } catch (error) {
        fail(error);
      } finally {
        polling = false;
      }
    };
    const poll = async () => {
      if (polling || pausedRef.current || document.visibilityState !== 'visible') return;
      if (!snapshot) return initial();
      polling = true;
      try {
        // Collectors flush independently across pods; overlap recent time to include late writes.
        let range = {
          ...params,
          range: 'custom',
          from: Math.max(snapshot.from, pollTo - 60_000),
          to: params.to ?? Date.now(),
        };
        let cursor;
        do {
          const data = await adminApi.logs({ ...range, cursor, direction: 'newer' });
          if (cancelled || pausedRef.current) return;
          append(data.rows);
          cursor = data.nextCursor;
          range = { ...range, from: data.range.from, to: data.range.to };
        } while (cursor);
        pollTo = range.to;
        if (!cancelled) setState((current) => ({ ...current, error: null }));
      } catch (error) {
        fail(error);
      } finally {
        polling = false;
      }
    };
    loadOlderRef.current = async () => {
      if (!olderCursor || paging) return;
      paging = true;
      setState((current) => ({ ...current, loadingOlder: true, error: null }));
      try {
        const data = await adminApi.logs({
          ...params,
          range: 'custom',
          from: snapshot.from,
          to: snapshot.to,
          cursor: olderCursor,
        });
        if (cancelled) return;
        olderCursor = data.nextCursor;
        append(data.rows);
        setState((current) => ({ ...current, hasOlder: !!olderCursor }));
      } catch (error) {
        fail(error);
      } finally {
        paging = false;
        if (!cancelled) setState((current) => ({ ...current, loadingOlder: false }));
      }
    };
    void initial();
    const timer = setInterval(() => void poll(), 10_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
      loadOlderRef.current = () => {};
    };
  }, [query, enabled]);

  return {
    ...(state.query === query ? state : EMPTY_LOG_HISTORY),
    loadOlder: () => loadOlderRef.current(),
  };
}

/** Loads data via `loader` whenever `deps` change; optional polling. Stale responses are dropped. */
export function useAsync(loader, deps, { pollMs } = {}) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let inFlight = false;
    const run = async (silent) => {
      if (inFlight) return;
      inFlight = true;
      if (!silent) setState((s) => ({ ...s, loading: true }));
      try {
        const data = await loader();
        if (!cancelled) setState({ data, error: null, loading: false });
      } catch (error) {
        if (!cancelled) setState((s) => ({ ...s, error, loading: false }));
      } finally {
        inFlight = false;
      }
    };
    run(false);
    const timer = pollMs
      ? setInterval(() => document.visibilityState === 'visible' && run(true), pollMs)
      : null;
    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, pollMs, tick]);

  return { ...state, reload: () => setTick((t) => t + 1) };
}

export function useHashRoute() {
  const read = () => {
    const [path, query = ''] = window.location.hash.replace(/^#\/?/, '').split('?');
    return { page: path || 'overview', params: Object.fromEntries(new URLSearchParams(query)) };
  };
  const [route, setRoute] = useState(read);
  useEffect(() => {
    const onChange = () => setRoute(read());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return route;
}

export function navigate(page, params = {}) {
  const currentQuery = new URLSearchParams(window.location.hash.split('?')[1] || '');
  const nextParams = { ...params };
  if (nextParams.range && nextParams.range !== 'custom') {
    delete nextParams.from;
    delete nextParams.to;
  } else if (currentQuery.get('range') === 'custom') {
    nextParams.range ??= 'custom';
    nextParams.from ??= currentQuery.get('from');
    nextParams.to ??= currentQuery.get('to');
  }
  const query = new URLSearchParams(
    Object.entries(nextParams).filter(([, v]) => v !== undefined && v !== null && v !== '')
  ).toString();
  window.location.hash = `/${page}${query ? `?${query}` : ''}`;
}
