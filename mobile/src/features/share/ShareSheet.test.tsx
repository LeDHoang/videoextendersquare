import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Platform } from 'react-native';

import { api } from '@/api/client';
import { queryClient } from '@/api/query';
import { profileUrl } from '@/lib/links';
import { ToastProvider } from '@/ui';

import { ShareSheet, type ShareTarget } from '.';

const mockMessaging = { outbox: { add: jest.fn() }, changed: jest.fn() };
const mockPeople = ['ana', 'ben'].map((username) => ({ username, display_name: '' }));
jest.mock('@/session', () => ({ useSession: () => ({ user: { username: 'me' }, status: 'signedIn' }) }));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('@/features/messages/MessagesProvider', () => ({ useMessaging: () => ({ messaging: mockMessaging }) }));
jest.mock('@/features/messages/people', () => ({ nameOf: ({ username }: { username: string }) => `@${username}`, usePeople: () => ({ people: mockPeople, isSearching: false, error: null }) }));

beforeEach(() => {
  jest.useFakeTimers();
  // On iOS the system says when a window is gone, which the mock does not.
  jest.replaceProperty(Platform, 'OS', 'android');
});
afterEach(() => {
  jest.clearAllMocks();
  jest.restoreAllMocks();
  queryClient.clear();
  jest.useRealTimers();
});

const onClose = jest.fn();
const settle = () => act(async () => void (await jest.advanceTimersByTimeAsync(500)));

async function sendToBoth(target: ShareTarget) {
  await render(<ToastProvider><ShareSheet open onClose={onClose} target={target} /></ToastProvider>, {
    wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
  });
  for (const { username } of mockPeople) await fireEvent.press(screen.getAllByText(`@${username}`)[0]!);
  await fireEvent.press(screen.getByRole('button', { name: 'Send to 2 people' }));
  await settle();
}

test('who did not get the reel stays chosen, and the next try cannot send it twice', async () => {
  const post = jest.spyOn(api, 'post').mockResolvedValueOnce({ results: [{ username: 'ana', ok: true, conversation_id: 'c1' }, { username: 'ben', ok: false, message: 'Try later.' }] });
  await sendToBoth({ kind: 'reel', id: 'p1', title: 'Ferry' });
  expect(mockMessaging.changed).toHaveBeenCalledWith('c1');
  expect(screen.getByText('Not sent to @ben. Try later.')).toBeTruthy();
  expect(onClose).not.toHaveBeenCalled();

  post.mockResolvedValueOnce({ results: [{ username: 'ben', ok: true, conversation_id: 'c2' }] });
  await fireEvent.press(screen.getByRole('button', { name: 'Send to @ben' }));
  await settle();
  const [first, second] = post.mock.calls.map(([, body]) => body as Record<string, unknown>);
  expect(first).toMatchObject({ kind: 'reel', target_id: 'p1', usernames: ['ana', 'ben'] });
  expect(second).toMatchObject({ usernames: ['ben'], client_id: first!.client_id });
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('a profile goes to everyone as a link in a message', async () => {
  await sendToBoth({ kind: 'profile', id: 'juno', title: 'Juno' });
  expect(mockMessaging.outbox.add.mock.calls).toEqual(['ana', 'ben'].map((name) => [`user:${name}`, { kind: 'text', text: profileUrl('juno') }]));
  expect(onClose).toHaveBeenCalledTimes(1);
});
