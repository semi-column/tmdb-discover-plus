import { useLayoutEffect, useRef, useState } from 'react';
import { EMPTY_LOG_FILTERS } from '../filters.js';
import { fmtTime } from '../format.js';

export function LogFilters({ value, onApply }) {
  const [draft, setDraft] = useState(value);
  const update = (key) => (event) => {
    const next = event.target.value;
    setDraft((current) => ({ ...current, [key]: next }));
  };

  return (
    <form
      className="adm-log-filters"
      onSubmit={(event) => {
        event.preventDefault();
        const next = {
          level: draft.level,
          q: draft.q.trim(),
          context: draft.context.trim(),
          requestId: draft.requestId.trim(),
        };
        setDraft(next);
        onApply(next);
      }}
    >
      <label className="adm-log-filter adm-log-search">
        <span>Search logs</span>
        <input
          className="adm-input"
          placeholder="Message or context"
          maxLength={300}
          value={draft.q}
          onChange={update('q')}
        />
      </label>
      <label className="adm-log-filter">
        <span>Level</span>
        <select
          className="adm-input"
          value={draft.level}
          onChange={(event) => {
            const level = event.target.value;
            setDraft((current) => ({ ...current, level }));
            onApply({ ...value, level });
          }}
        >
          <option value="">All levels</option>
          <option value="debug">Debug</option>
          <option value="info">Info</option>
          <option value="warn">Warn</option>
          <option value="error">Error</option>
        </select>
      </label>
      <label className="adm-log-filter">
        <span>Context (exact)</span>
        <input
          className="adm-input"
          placeholder="e.g. storage"
          maxLength={64}
          value={draft.context}
          onChange={update('context')}
        />
      </label>
      <label className="adm-log-filter">
        <span>Request ID</span>
        <input
          className="adm-input"
          placeholder="Exact request ID"
          maxLength={128}
          value={draft.requestId}
          onChange={update('requestId')}
        />
      </label>
      <button type="submit" className="adm-btn">
        Search
      </button>
      <button
        type="button"
        className="adm-btn"
        onClick={() => {
          setDraft(EMPTY_LOG_FILTERS);
          onApply(EMPTY_LOG_FILTERS);
        }}
      >
        Clear
      </button>
    </form>
  );
}

export function LogTerminal({
  rows,
  onOpenTrace,
  empty,
  onLoadOlder,
  hasOlder = false,
  loadingOlder = false,
}) {
  const outputRef = useRef(null);
  const following = useRef(true);
  const anchor = useRef(null);
  const [height, setHeight] = useState(180);

  useLayoutEffect(() => {
    const output = outputRef.current;
    const resize = () =>
      setHeight(Math.max(180, window.innerHeight - output.getBoundingClientRect().top - 24));
    resize();
    window.addEventListener('resize', resize);
    const observer = new ResizeObserver(resize);
    observer.observe(output.parentElement);
    return () => {
      window.removeEventListener('resize', resize);
      observer.disconnect();
    };
  }, []);

  useLayoutEffect(() => {
    const output = outputRef.current;
    if (!rows.length) following.current = true;
    if (output && following.current) output.scrollTop = output.scrollHeight;
    else if (anchor.current && output.contains(anchor.current.element)) {
      output.scrollTop += anchor.current.element.getBoundingClientRect().top - anchor.current.top;
    }
    const element = output.querySelector('.adm-log-line');
    anchor.current = element ? { element, top: element.getBoundingClientRect().top } : null;
  }, [rows, height, hasOlder, loadingOlder]);

  return (
    <div
      ref={outputRef}
      className="adm-log-terminal"
      style={{ height }}
      role="region"
      aria-label="Log output"
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Allow keyboard scrolling.
      tabIndex={0}
      onScroll={(event) => {
        const output = event.currentTarget;
        following.current = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
        const element = output.querySelector('.adm-log-line');
        anchor.current = element ? { element, top: element.getBoundingClientRect().top } : null;
        if (output.scrollTop < 80 && hasOlder && !loadingOlder) onLoadOlder?.();
      }}
    >
      {(hasOlder || loadingOlder) && (
        <button
          type="button"
          className="adm-link adm-log-older"
          onClick={onLoadOlder}
          disabled={loadingOlder}
        >
          {loadingOlder ? <span role="status">Loading older logs…</span> : 'Load older logs'}
        </button>
      )}
      {rows.length ? (
        [...rows].reverse().map((row) => {
          const requestId = row.request_id || row.requestId;
          return (
            <div className="adm-log-line" key={row.id || JSON.stringify(row)}>
              <span className="adm-log-meta">[{fmtTime(row.ts)}]</span>{' '}
              <span className={`adm-log-level-${row.level}`}>[{row.level.toUpperCase()}]</span>{' '}
              <span className="adm-log-context">[{row.context}]</span>{' '}
              {requestId && onOpenTrace ? (
                <button
                  type="button"
                  className="adm-link"
                  title="Open request trace"
                  onClick={() => onOpenTrace(requestId)}
                >
                  {row.message}
                </button>
              ) : (
                row.message
              )}
              {row.route && <span className="adm-log-meta"> route={row.route}</span>}
              {row.instance && <span className="adm-log-meta"> instance={row.instance}</span>}
              {requestId && <span className="adm-log-meta"> request={requestId}</span>}
              {row.data && <span className="adm-log-data"> {JSON.stringify(row.data)}</span>}
            </div>
          );
        })
      ) : (
        <span className="adm-log-meta">{empty}</span>
      )}
    </div>
  );
}
