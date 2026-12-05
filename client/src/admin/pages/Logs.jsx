import { useState } from 'react';
import { adminApi } from '../api.js';
import { useAsync } from '../hooks.js';
import { EMPTY_LOG_FILTERS } from '../filters.js';
import { ErrorNote, Loading, Panel } from '../components/ui.jsx';
import { LogFilters, LogTerminal } from '../components/LogTerminal.jsx';

export function Logs({ rangeParams = { range: '24h' }, onOpenTrace, meta }) {
  const [filters, setFilters] = useState(EMPTY_LOG_FILTERS);
  const [toggleError, setToggleError] = useState(null);
  const { data, error, loading } = useAsync(
    () =>
      adminApi.logs({
        ...rangeParams,
        ...Object.fromEntries(Object.entries(filters).filter(([, value]) => value)),
        limit: 500,
      }),
    [
      rangeParams.from,
      rangeParams.to,
      rangeParams.range,
      filters.level,
      filters.q,
      filters.context,
      filters.requestId,
    ],
    { pollMs: 10_000 }
  );
  const logging = useAsync(() => adminApi.logging(), [], { pollMs: 10_000 });

  const toggleDebug = async () => {
    setToggleError(null);
    try {
      await adminApi.setDebugLogging(!logging.data?.debugEnabled);
      logging.reload();
    } catch (err) {
      setToggleError(err);
    }
  };

  return (
    <div className="adm-stack">
      <ErrorNote error={error} />
      <ErrorNote error={logging.error} />
      <ErrorNote error={toggleError} />
      <Panel
        title="Application logs"
        actions={
          <label className="adm-filter-check">
            <input
              type="checkbox"
              checked={!!logging.data?.debugEnabled}
              disabled={logging.loading && !logging.data}
              onChange={toggleDebug}
            />
            <span>
              Debug logging for {meta?.capabilities?.sharedLive ? 'all instances' : 'this instance'}{' '}
              · 1h
            </span>
          </label>
        }
      >
        <p className="adm-muted">
          Logs are redacted before storage. Warning/error groups remain on Errors; this view also
          shows individual events and info/debug output. Debug mode expires automatically after one
          hour. Results are limited to the newest 500 matching events. Scroll up to stop following
          new logs.
        </p>
        <LogFilters value={filters} onApply={setFilters} />
        {loading && data && (
          <p className="adm-muted" role="status">
            Updating logs...
          </p>
        )}
        {loading && !data ? (
          <Loading />
        ) : data ? (
          <LogTerminal
            rows={data.rows || []}
            onOpenTrace={onOpenTrace}
            empty={
              Object.values(filters).some(Boolean)
                ? 'No logs match these filters.'
                : 'No logs in this range.'
            }
          />
        ) : null}
      </Panel>
    </div>
  );
}
