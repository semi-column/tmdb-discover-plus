import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Live } from './Live.jsx';
import { openLiveStream } from '../api.js';

vi.mock('../api.js', () => ({ openLiveStream: vi.fn(() => vi.fn()) }));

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
