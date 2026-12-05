import { useState } from 'react';
import { adminApi } from '../api.js';
import { useAsync } from '../hooks.js';
import { Badge, ErrorNote, Loading, Panel } from '../components/ui.jsx';
import { fmtTime, logLevelTone } from '../format.js';

const LEVELS = ['all', 'debug', 'info', 'warn', 'error'];

export function Logs({ rangeParams = { range: '24h' }, onOpenTrace, meta }) {
  const [level, setLevel] = useState('all');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [toggleError, setToggleError] = useState(null);
  const { data, error, loading } = useAsync(
    () =>
      adminApi.logs({
        ...rangeParams,
        ...(level === 'all' ? {} : { level }),
        ...(search ? { q: search } : {}),
        limit: 500,
      }),
    [rangeParams.from, rangeParams.to, rangeParams.range, level, search],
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
          hour. Results are limited to the newest 500 matching events.
        </p>
        <form
          className="adm-filters"
          onSubmit={(event) => {
            event.preventDefault();
            setSearch(query.trim());
          }}
        >
          <label className="adm-inline-select">
            <span>Level</span>
            <select value={level} onChange={(event) => setLevel(event.target.value)}>
              {LEVELS.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
          </label>
          <input
            className="adm-input"
            aria-label="Search logs"
            placeholder="Search message or context"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="submit" className="adm-btn">
            Search
          </button>
          <button
            type="button"
            className="adm-btn"
            onClick={() => {
              setQuery('');
              setSearch('');
              setLevel('all');
            }}
          >
            Clear
          </button>
        </form>
        {loading && !data ? (
          <Loading />
        ) : (
          <div className="adm-table-wrap">
            <table className="adm-table adm-table-stack">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Level</th>
                  <th>Context</th>
                  <th>Message</th>
                  <th>Route</th>
                  <th>Instance</th>
                </tr>
              </thead>
              <tbody>
                {(data?.rows || []).map((row, index) => (
                  <tr key={`${row.ts}-${index}`}>
                    <td data-label="Time" className="nowrap">
                      {fmtTime(row.ts)}
                    </td>
                    <td data-label="Level">
                      <Badge tone={logLevelTone(row.level)}>{row.level}</Badge>
                    </td>
                    <td data-label="Context" className="mono">
                      {row.context}
                    </td>
                    <td data-label="Message">
                      {row.request_id && onOpenTrace ? (
                        <button
                          type="button"
                          className="adm-link"
                          onClick={() => onOpenTrace(row.request_id)}
                        >
                          {row.message}
                        </button>
                      ) : (
                        row.message
                      )}
                      {row.data && (
                        <details>
                          <summary>Details</summary>
                          <pre className="adm-pre">{JSON.stringify(row.data, null, 2)}</pre>
                        </details>
                      )}
                    </td>
                    <td data-label="Route" className="mono">
                      {row.route}
                    </td>
                    <td data-label="Instance" className="mono">
                      {row.instance}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {data?.rows?.length === 0 && <div className="adm-empty">No logs in this range.</div>}
          </div>
        )}
      </Panel>
    </div>
  );
}
