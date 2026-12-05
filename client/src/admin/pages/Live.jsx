import { useEffect, useMemo, useRef, useState } from 'react';
import { openLiveStream } from '../api.js';
import { Badge, Panel } from '../components/ui.jsx';
import { fmtMs, fmtTime, logLevelTone, statusTone } from '../format.js';

const MAX_ROWS = 500;

function mergeRows(items, current) {
  return [...new Map([...items, ...current].map((row) => [JSON.stringify(row), row])).values()]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, MAX_ROWS);
}

export function Live({ onOpenTrace, meta }) {
  const [rows, setRows] = useState([]);
  const [logs, setLogs] = useState([]);
  const [gap, setGap] = useState('');
  const [view, setView] = useState('requests');
  const [paused, setPaused] = useState(false);
  const [status, setStatus] = useState('connecting');
  const [filter, setFilter] = useState({ text: '', errorsOnly: false, minMs: '' });
  const [queuedCount, setQueuedCount] = useState(0);
  const pausedRef = useRef(paused);
  const queueRef = useRef([]);
  const logQueueRef = useRef([]);

  useEffect(() => {
    pausedRef.current = paused;
    if (!paused && queueRef.current.length) {
      const queued = queueRef.current;
      queueRef.current = [];
      setQueuedCount(0);
      setRows((r) => mergeRows(queued, r));
    }
    if (!paused && logQueueRef.current.length) {
      const queued = logQueueRef.current;
      logQueueRef.current = [];
      setLogs((current) => mergeRows(queued, current));
      setQueuedCount(0);
    }
  }, [paused]);

  useEffect(() => {
    let retry;
    let close = () => {};
    const connect = () => {
      setStatus('connecting');
      close = openLiveStream({
        onBacklog: (items) => {
          setStatus('live');
          setRows((current) => mergeRows(items, current));
        },
        onRequests: (items) => {
          const newest = [...items].reverse();
          if (pausedRef.current) {
            queueRef.current = [...newest, ...queueRef.current].slice(0, MAX_ROWS);
            setQueuedCount(queueRef.current.length + logQueueRef.current.length);
          } else {
            setRows((r) => mergeRows(newest, r));
          }
        },
        onLogBacklog: (items) => setLogs((current) => mergeRows(items, current)),
        onLogs: (items) => {
          if (pausedRef.current) {
            if (logQueueRef.current.length + items.length > MAX_ROWS)
              setGap('Paused log buffer filled. Check application-log history for earlier events.');
            logQueueRef.current = mergeRows(items, logQueueRef.current);
            setQueuedCount(queueRef.current.length + logQueueRef.current.length);
          } else setLogs((current) => mergeRows(items, current));
        },
        onGap: setGap,
        onError: () => {
          setStatus('reconnecting');
          setGap(
            'Connection interrupted. Reconnect backfills only the latest 500 logs; check history for gaps.'
          );
          retry = setTimeout(connect, 5000);
        },
      });
    };
    connect();
    return () => {
      clearTimeout(retry);
      close();
    };
  }, []);

  const visible = useMemo(() => {
    const text = filter.text.toLowerCase();
    const minMs = Number(filter.minMs) || 0;
    return rows.filter(
      (r) =>
        (!filter.errorsOnly || r.status >= 500 || r.errorFp) &&
        r.durationMs >= minMs &&
        (!text ||
          `${r.path} ${r.route} ${r.client} ${r.country} ${r.status} ${r.source}`
            .toLowerCase()
            .includes(text))
    );
  }, [rows, filter]);
  return (
    <Panel
      title={
        <>
          {view === 'requests' ? 'Live requests' : 'Live application logs'}{' '}
          <Badge tone={status === 'live' ? 'good' : 'warn'}>{status}</Badge>
        </>
      }
      actions={
        <>
          <div className="adm-tabs" role="tablist" aria-label="Live stream type">
            {['requests', 'logs'].map((tab) => (
              <button
                type="button"
                role="tab"
                aria-selected={view === tab}
                className={view === tab ? 'active' : ''}
                key={tab}
                onClick={() => setView(tab)}
              >
                {tab === 'requests' ? 'Requests' : 'Logs'}
              </button>
            ))}
          </div>
          <button type="button" className="adm-btn" onClick={() => setPaused((p) => !p)}>
            {paused ? `Resume (${queuedCount})` : 'Pause'}
          </button>
          {view === 'requests' && (
            <>
              <input
                className="adm-input"
                placeholder="Filter path, client, status…"
                value={filter.text}
                onChange={(e) => setFilter((f) => ({ ...f, text: e.target.value }))}
              />
              <input
                className="adm-input adm-input-sm"
                type="number"
                placeholder="min ms"
                value={filter.minMs}
                onChange={(e) => setFilter((f) => ({ ...f, minMs: e.target.value }))}
              />
              <label className="adm-filter-check">
                <input
                  type="checkbox"
                  checked={filter.errorsOnly}
                  onChange={(e) => setFilter((f) => ({ ...f, errorsOnly: e.target.checked }))}
                />
                <span>Errors</span>
              </label>
            </>
          )}
        </>
      }
    >
      <p className="adm-muted">
        {view === 'requests' ? 'Requests' : 'Application logs'}{' '}
        {meta?.capabilities?.sharedLive ? 'from all instances' : 'on this instance'}· streamed in
        batches every ~5s · last 500 events
      </p>
      {gap && (
        <p role="status" className="adm-muted">
          {gap}
        </p>
      )}
      {view === 'logs' ? (
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Level</th>
                <th>Context</th>
                <th>Message</th>
                <th>Instance</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((row, index) => (
                <tr key={`${row.ts}-${index}`}>
                  <td className="nowrap">{fmtTime(row.ts)}</td>
                  <td>
                    <Badge tone={logLevelTone(row.level)}>{row.level}</Badge>
                  </td>
                  <td className="mono">{row.context}</td>
                  <td>
                    {row.requestId ? (
                      <button
                        type="button"
                        className="adm-link"
                        onClick={() => onOpenTrace(row.requestId)}
                      >
                        {row.message}
                      </button>
                    ) : (
                      row.message
                    )}
                  </td>
                  <td className="mono">{row.instance}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {logs.length === 0 && <div className="adm-empty">No log events received yet.</div>}
        </div>
      ) : (
        <div className="adm-table-wrap">
          <table className="adm-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Status</th>
                <th>Method</th>
                <th>Path</th>
                <th className="num">Duration</th>
                <th>Client</th>
                <th>Country</th>
                <th>Instance</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((r) => (
                <tr
                  key={`${r.requestId}-${r.ts}`}
                  className="adm-clickable"
                  onClick={() => onOpenTrace(r.requestId)}
                >
                  <td className="nowrap">{new Date(r.ts).toLocaleTimeString()}</td>
                  <td>
                    <Badge tone={statusTone(r.status)}>{r.status}</Badge>
                    {r.errorFp && <Badge tone="bad">err</Badge>}
                  </td>
                  <td>{r.method}</td>
                  <td className="mono adm-ellipsis" title={r.path}>
                    {r.path}
                  </td>
                  <td className="num">{fmtMs(r.durationMs)}</td>
                  <td className="nowrap">{r.client}</td>
                  <td>{r.country}</td>
                  <td className="mono">{r.instance}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}
