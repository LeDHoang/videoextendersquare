import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AppState, Platform } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { api } from '@/api/client';
import { queryClient } from '@/api/query';
import { ToastProvider } from '@/ui';
import type { PostedReel, useReelFeed } from './feed';
import { Pager } from './Pager';
import { aReel } from './testing';

class FakePlayer {
  static alive = new Set<FakePlayer>();
  static made = 0;
  playing = false;
  muted = false;
  currentTime = 0;
  duration = 8;
  status = 'readyToPlay';
  bufferOptions = {};
  timeUpdateEventInterval = 0;
  private listeners = new Map<string, Set<(event: object) => void>>();

  constructor(public uri: string) {
    FakePlayer.alive.add(this);
    FakePlayer.made++;
  }
  addListener(name: string, listener: (event: object) => void) {
    const list = this.listeners.get(name) ?? new Set();
    this.listeners.set(name, list.add(listener));
    return { remove: () => list.delete(listener) };
  }
  emit = (name: string, event = {}) => this.listeners.get(name)?.forEach((listener) => listener(event));
  play() {
    this.playing = true;
    this.emit('playingChange', { isPlaying: true });
  }
  pause() {
    this.playing = false;
    this.emit('playingChange', { isPlaying: false });
  }
  replay = jest.fn();
}

const mockPlayer = (uri: string) => {
  const player = new FakePlayer(uri);
  return { player, release: () => FakePlayer.alive.delete(player) };
};
jest.mock('expo-video', () => {
  const { createElement, useEffect, useState } = jest.requireActual('react');
  const { View } = jest.requireActual('react-native');
  return {
    VideoView: () => createElement(View, { testID: 'video' }),
    useVideoPlayer: ({ uri }: { uri: string }, setup: (player: object) => void) => {
      const [{ player, release }] = useState(() => {
        const made = mockPlayer(uri);
        setup(made.player);
        return made;
      });
      useEffect(() => () => void release(), [release]);
      return player;
    },
  };
});
let mockFocused = true;
jest.mock('expo-router', () => ({ useIsFocused: () => mockFocused, useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/session', () => ({ useSession: () => ({ status: 'signedOut', user: null }) }));
jest.mock('@/features/share', () => ({ ShareSheet: () => null }));

const ROOM = { width: 390, height: 700 };
const fetchNextPage = jest.fn(async () => {});

function Page({ reels, hasNextPage = false }: { reels: PostedReel[]; hasNextPage?: boolean }) {
  const feed = { reels, restart: { isPending: false, mutate: jest.fn() }, query: { hasNextPage, isFetching: false, fetchNextPage } } as unknown as ReturnType<typeof useReelFeed>;
  return (
    <GestureHandlerRootView>
      <QueryClientProvider client={queryClient}>
        <ToastProvider>
          <Pager feed={feed} room={ROOM} place={PLACE} bottomInset={0} end={null} />
        </ToastProvider>
      </QueryClientProvider>
    </GestureHandlerRootView>
  );
}
const PLACE = { get: () => null, set: () => {} };
const many = (count: number) => Array.from({ length: count }, (_, n) => aReel(`r${n}`));

const list = () => screen.container.queryAll((node) => typeof node.props.onViewableItemsChanged === 'function')[0];
const wait = (ms = 300) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));
const uris = (players: FakePlayer[]) => players.map(({ uri }) => /media\/(r\d+)/.exec(uri)?.[1]);
const playing = () => uris([...FakePlayer.alive].filter((player) => player.playing));
const loaded = () => uris([...FakePlayer.alive]).sort();

/** The list only makes the rows near the one on screen, and learns where that is from these events. */
async function measure(reels: PostedReel[]) {
  await fireEvent(list(), 'layout', { nativeEvent: { layout: { x: 0, y: 0, ...ROOM } } });
  await fireEvent(list(), 'contentSizeChange', ROOM.width, (reels.length + 1) * ROOM.height);
  await wait();
}

async function scrollTo(index: number, reels: PostedReel[]) {
  const y = index * ROOM.height;
  await fireEvent.scroll(list(), { nativeEvent: { contentOffset: { x: 0, y }, layoutMeasurement: ROOM, contentSize: { width: ROOM.width, height: (reels.length + 1) * ROOM.height } } });
  await act(async () => list().props.onViewableItemsChanged({ viewableItems: [{ index, item: { reel: reels[index] ?? null } }] }));
  await wait();
}

beforeEach(() => {
  jest.useFakeTimers();
  mockFocused = true;
  FakePlayer.alive.clear();
  FakePlayer.made = 0;
  fetchNextPage.mockClear();
  jest.spyOn(api, 'post').mockResolvedValue({});
});
afterEach(() => jest.useRealTimers());

test('thirty reels down and up: one plays, at most three players exist, and none is left behind', async () => {
  const reels = many(30);
  const { unmount } = await render(<Page reels={reels} />);
  await measure(reels);
  expect(playing()).toEqual(['r0']);
  for (const index of [...Array(29).keys()].map((n) => n + 1).concat([...Array(29).keys()].reverse())) {
    await scrollTo(index, reels);
    expect(playing()).toEqual([`r${index}`]);
    expect(FakePlayer.alive.size).toBeLessThanOrEqual(3);
  }
  await unmount();
  expect(FakePlayer.alive.size).toBe(0);
});

test('a covered screen and the background stop the reel; it goes on after', async () => {
  const reels = many(3);
  const change = jest.spyOn(AppState, 'addEventListener');
  const { rerender } = await render(<Page reels={reels} />);
  await measure(reels);
  expect(loaded()).toEqual(['r0']);
  await wait(1500);
  expect(loaded()).toEqual(['r0', 'r1']);
  mockFocused = false;
  await rerender(<Page reels={[...reels]} />);
  expect(playing()).toEqual([]);
  expect(loaded()).toEqual(['r0']);
  mockFocused = true;
  await rerender(<Page reels={[...reels]} />);
  expect(playing()).toEqual(['r0']);

  const go = async (state: 'background' | 'active') => {
    Object.assign(AppState, { currentState: state });
    await act(async () => change.mock.calls.forEach(([, listener]) => listener(state)));
  };
  await go('background');
  expect(playing()).toEqual([]);
  await go('active');
  expect(playing()).toEqual(['r0']);
});

test('the reel on screen leaves the list: the next one plays', async () => {
  const reels = many(4);
  const { rerender } = await render(<Page reels={reels} />);
  await measure(reels);
  await scrollTo(1, reels);
  await rerender(<Page reels={reels.filter((reel) => reel.post_id !== 'r1')} />);
  await wait();
  expect(playing()).toEqual(['r2']);
});

test('a file that fails gives way to the original, then to a message', async () => {
  await render(<Page reels={many(1)} />);
  await wait();
  const [mono] = FakePlayer.alive;
  await act(async () => mono.emit('statusChange', { status: 'error' }));
  const [original] = FakePlayer.alive;
  expect(FakePlayer.alive.size).toBe(1);
  expect([mono.uri, original.uri].map((uri) => uri.split('/').pop())).toEqual(['r0-mono.mp4', 'r0.mp4']);
  await act(async () => original.emit('statusChange', { status: 'error' }));
  expect(screen.getByRole('alert')).toHaveTextContent('This reel did not play.');
  expect(FakePlayer.alive.size).toBe(0);
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(playing()).toEqual(['r0']);
});

test('a call stops the reel until the viewer plays it; a stall does not', async () => {
  await render(<Page reels={many(1)} />);
  await wait();
  const [player] = FakePlayer.alive;
  const stop = (status: string) =>
    act(async () => {
      Object.assign(player, { status, playing: false });
      player.emit('playingChange', { isPlaying: false });
      await jest.advanceTimersByTimeAsync(500);
    });
  const picture = () => screen.getByLabelText('Reel r0, video by Mina');
  await stop('loading');
  expect(picture().props.accessibilityHint).toBe('Pauses');
  await stop('readyToPlay');
  expect(picture().props.accessibilityHint).toBe('Plays');
});

test('on Android the poster lies over the video until that moves', async () => {
  const os = jest.replaceProperty(Platform, 'OS', 'android');
  await render(<Page reels={[aReel('r0', { poster_url: '/media/r0.jpg' })]} />);
  await wait();
  const [player] = FakePlayer.alive;
  /** What lies over the video. */
  const over = () => {
    const video = screen.getByTestId('video');
    const beside = video.parent!.children;
    return beside.length - 1 - beside.indexOf(video);
  };
  expect(over()).toBe(1);
  await act(async () => player.emit('timeUpdate', { currentTime: 0 }));
  expect(over()).toBe(1);
  await act(async () => player.emit('timeUpdate', { currentTime: 0.2 }));
  expect(over()).toBe(0);
  os.restore();
});

test('the next page is asked for before the last reels', async () => {
  const reels = many(12);
  await render(<Page reels={reels} hasNextPage />);
  await scrollTo(5, reels);
  expect(fetchNextPage).not.toHaveBeenCalled();
  await scrollTo(7, reels);
  expect(fetchNextPage).toHaveBeenCalled();
});
