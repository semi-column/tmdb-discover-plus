import { useState } from 'react';
import { useLogHistory } from '../hooks.js';
import { EMPTY_LOG_FILTERS } from '../filters.js';
import { ErrorNote, Loading, Panel } from '../components/ui.jsx';
import { LogFilters, LogTerminal } from '../components/LogTerminal.jsx';

export function Logs({ rangeParams = { range: '24h' }, onOpenTrace }) {
  const [filters, setFilters] = useState(EMPTY_LOG_FILTERS);
  const history = useLogHistory(rangeParams, filters);

  return (
    <div className="adm-stack">
      <Panel title="Application logs">
        <ErrorNote error={history.error} />
        <p className="adm-muted">
          Logs are redacted before storage. Warning/error groups remain on Errors; this view also
          shows individual events including debug logs, which are always collected. Scroll up to
          load older logs in this range; new logs are followed while you are at the bottom.
        </p>
        <LogFilters value={filters} onApply={setFilters} />
        {history.loading ? (
          <Loading />
        ) : (
          <LogTerminal
            key={JSON.stringify({ ...rangeParams, ...filters })}
            rows={history.rows}
            onLoadOlder={history.loadOlder}
            hasOlder={history.hasOlder}
            loadingOlder={history.loadingOlder}
            onOpenTrace={onOpenTrace}
            empty={
              history.error
                ? 'Log history could not be loaded.'
                : Object.values(filters).some(Boolean)
                  ? 'No logs match these filters.'
                  : 'No logs in this range.'
            }
          />
        )}
      </Panel>
    </div>
  );
}
