import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { Live } from './Live.jsx';
import { openLiveStream } from '../api.js';
import { LogTerminal } from '../components/LogTerminal.jsx';

vi.mock('../api.js', () => ({ openLiveStream: vi.fn(() => vi.fn()) }));

beforeEach(() => vi.clearAllMocks());

it('uses streamed log events, preserves paused logs, links traces and warns about reconnect gaps', () => {
  const onOpenTrace = vi.fn();
  const { unmount } = render(
    <Live onOpenTrace={onOpenTrace} meta={{ capabilities: { sharedLive: true } }} />
  );
  const callbacks = openLiveStream.mock.calls[0][0];
  const initial = {
    ts: Date.now(),
    level: 'info',
    context: 'storage',
    message: 'Initial event',
    requestId: 'linked-request',
    instance: 'pod-1',
  };
  act(() => {
    callbacks.onBacklog([]);
    callbacks.onLogBacklog([initial]);
  });
  fireEvent.click(screen.getByRole('tab', { name: 'Logs' }));
  fireEvent.click(screen.getByRole('button', { name: 'Initial event' }));
  expect(onOpenTrace).toHaveBeenCalledWith('linked-request');
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
  act(() => callbacks.onLogs([{ ...initial, ts: initial.ts + 1, message: 'Queued event' }]));
  expect(screen.queryByText('Queued event')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Resume/ }));
  expect(screen.getByText('Queued event')).toBeInTheDocument();
  act(() => callbacks.onError(new Error('Connection lost')));
  expect(screen.getByRole('status')).toHaveTextContent('Connection interrupted');
  unmount();
  expect(openLiveStream.mock.results[0].value).toHaveBeenCalledOnce();
});

it('filters live terminal logs and preserves the filters across tabs', () => {
  render(<Live onOpenTrace={vi.fn()} />);
  const callbacks = openLiveStream.mock.calls[0][0];
  const ts = Date.now();
  act(() =>
    callbacks.onLogBacklog([
      { ts: ts + 2, level: 'warn', context: 'catalog', message: 'Cache missed' },
      {
        ts: ts + 1,
        level: 'error',
        context: 'storage',
        message: 'Request failed',
        requestId: 'request-1',
        data: { reason: 'timeout' },
      },
      { ts, level: 'info', context: 'storage', message: 'Saved' },
    ])
  );
  fireEvent.click(screen.getByRole('tab', { name: 'Logs' }));
  const terminal = screen.getByRole('region', { name: 'Log output' });
  expect(within(terminal).queryByRole('table')).not.toBeInTheDocument();
  expect(terminal.children[0]).toHaveTextContent('Saved');
  expect(terminal.children[2]).toHaveTextContent('Cache missed');
  expect(terminal).toHaveTextContent('{"reason":"timeout"}');
  fireEvent.change(screen.getByLabelText('Level'), { target: { value: 'error' } });
  fireEvent.change(screen.getByLabelText('Search logs'), { target: { value: 'REQUEST' } });
  fireEvent.change(screen.getByLabelText('Context (exact)'), { target: { value: 'storage' } });
  fireEvent.change(screen.getByLabelText('Request ID'), { target: { value: 'request-1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Search' }));
  expect(terminal).toHaveTextContent('Request failed');
  expect(terminal).not.toHaveTextContent('Saved');
  expect(terminal).not.toHaveTextContent('Cache missed');

  fireEvent.click(screen.getByRole('tab', { name: 'Requests' }));
  fireEvent.click(screen.getByRole('tab', { name: 'Logs' }));
  expect(screen.getByLabelText('Request ID')).toHaveValue('request-1');
  expect(screen.getByRole('region', { name: 'Log output' })).not.toHaveTextContent('Saved');
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
  expect(screen.getByRole('region', { name: 'Log output' })).toHaveTextContent('Saved');
});

it('follows new log lines only while scrolled to the bottom', () => {
  const row = { ts: 1, level: 'info', context: 'test', message: 'First' };
  const { rerender } = render(<LogTerminal rows={[row]} empty="No logs" />);
  const terminal = screen.getByRole('region', { name: 'Log output' });
  Object.defineProperties(terminal, {
    scrollHeight: { configurable: true, value: 1000 },
    clientHeight: { configurable: true, value: 100 },
  });
  terminal.scrollTop = 900;
  fireEvent.scroll(terminal);
  rerender(<LogTerminal rows={[{ ...row, ts: 2, message: 'Second' }, row]} empty="No logs" />);
  expect(terminal.scrollTop).toBe(1000);
  terminal.scrollTop = 100;
  fireEvent.scroll(terminal);
  rerender(<LogTerminal rows={[{ ...row, ts: 3, message: 'Third' }, row]} empty="No logs" />);
  expect(terminal.scrollTop).toBe(100);
});
