import { act, render, screen } from '@testing-library/react-native';
import { QueryClientProvider } from '@tanstack/react-query';
import * as Network from 'expo-network';
import { AppState, Text, type AppStateStatus } from 'react-native';

import { api } from '@/api/client';
import { queryClient } from '@/api/query';

import { readEventStream } from './live/stream';
import { MessagesProvider, useMessaging, useUnreadTotal } from './MessagesProvider';

let mockUser: { id: string } | null = null;
jest.mock('@/session', () => ({ useSession: () => ({ user: mockUser }) }));
jest.mock('./live/stream', () => ({ readEventStream: jest.fn() }));
jest.mock('expo-network', () => ({ addNetworkStateListener: jest.fn(() => ({ remove: () => {} })) }));

const streams = new Set<AbortSignal>();
let opened = 0;
const appListeners = new Set<(state: AppStateStatus) => void>();

const pass = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
const appState = async (state: AppStateStatus) => {
  AppState.currentState = state;
  await act(async () => appListeners.forEach((listener) => listener(state)));
  await pass(100);
};

function Status() {
  const { ready, offline } = useMessaging();
  return <Text>{`${ready ? 'ready' : 'waiting'} ${offline ? 'offline' : 'online'} ${useUnreadTotal()}`}</Text>;
}
const app = () => <QueryClientProvider client={queryClient}><MessagesProvider><Status /></MessagesProvider></QueryClientProvider>;

beforeEach(() => {
  jest.useFakeTimers();
  AppState.currentState = 'active';
  mockUser = null;
  opened = 0;
  streams.clear();
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((_type: string, listener: (state: AppStateStatus) => void) => {
    appListeners.add(listener);
    return { remove: () => appListeners.delete(listener) };
  }) as never);
  jest.spyOn(api, 'get').mockImplementation(async () => ({ inbox: 2, requests: 1, total: 3, event_cursor: 7 }) as never);
  jest.mocked(readEventStream).mockImplementation((_path, { onOpen, signal }) => new Promise((resolve) => {
    opened += 1;
    streams.add(signal);
    signal.addEventListener('abort', () => { streams.delete(signal); resolve(); });
    onOpen();
  }));
});
afterEach(() => { queryClient.clear(); jest.useRealTimers(); jest.restoreAllMocks(); });

test('one live connection, only while signed in and in the foreground', async () => {
  const { rerender, unmount } = await render(app());
  await pass(100);
  expect(opened).toBe(0);
  expect(screen.getByText('waiting online 0')).toBeTruthy();

  mockUser = { id: 'me' };
  await rerender(app());
  await pass(100);
  expect(readEventStream).toHaveBeenLastCalledWith('/api/messages/events?after=7', expect.anything());
  expect(screen.getByText('ready online 3')).toBeTruthy();
  expect(streams.size).toBe(1);

  await appState('inactive');
  expect(opened).toBe(1);
  await appState('background');
  expect(streams.size).toBe(0);
  await appState('active');
  expect([streams.size, opened]).toEqual([1, 2]);

  mockUser = null;
  await rerender(app());
  await pass(100);
  expect(streams.size).toBe(0);
  expect(screen.getByText(/^waiting/)).toBeTruthy();
  await unmount();
});

test('says when the connection has been gone for a while, and connects at once on a new network', async () => {
  mockUser = { id: 'me' };
  jest.mocked(readEventStream).mockRejectedValue(new Error('no network'));
  const { unmount } = await render(app());
  await pass(1_000);
  expect(screen.getByText('ready online 3')).toBeTruthy();
  await pass(60_000);
  expect(screen.getByText('ready offline 3')).toBeTruthy();

  jest.mocked(readEventStream).mockImplementation((_path, { onOpen }) => new Promise(() => onOpen()));
  const changed = jest.mocked(Network.addNetworkStateListener).mock.lastCall![0];
  await act(async () => changed({ type: 'WIFI', isConnected: true } as never));
  await pass(10);
  expect(screen.getByText('ready online 3')).toBeTruthy();
  await unmount();
});
