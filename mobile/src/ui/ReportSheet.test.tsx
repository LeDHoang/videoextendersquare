import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { useState } from 'react';
import { Platform } from 'react-native';
import { api } from '@/api/client';
import { queryClient } from '@/api/query';
import { ReportSheet } from './ReportSheet';

jest.mock('@/session', () => ({ useSession: () => ({ status: 'signedIn' }) }));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));

beforeEach(() => {
  jest.useFakeTimers();
  // On iOS the system says when a window is gone, which the mock does not.
  jest.replaceProperty(Platform, 'OS', 'android');
});
afterEach(() => {
  queryClient.clear();
  jest.restoreAllMocks();
  jest.useRealTimers();
});
const settle = () => act(async () => void (await jest.advanceTimersByTimeAsync(1000)));

function Example() {
  const [open, setOpen] = useState(true);
  return <ReportSheet open={open} onClose={() => setOpen(false)} subject="this reel" target={{ target_type: 'post', target_id: 'p1' }} path="/reels/p1" />;
}

it('sends the report, thanks, and hides the reel only once the sheet has closed', async () => {
  const LIST = ['/api/reels', {}];
  const left = () => queryClient.getQueryData<{ videos: { post_id: string }[] }>(LIST)!.videos.map((reel) => reel.post_id);
  queryClient.setQueryData(LIST, { videos: ['p1', 'p2'].map((post_id) => ({ post_id, viewer_state: {} })) });
  const post = jest.spyOn(api, 'post').mockResolvedValue({});
  await render(<Example />, { wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> });

  await fireEvent.press(screen.getByText('Spam or scam'));
  await fireEvent.press(screen.getByRole('button', { name: 'Send report' }));
  await settle();
  expect(post).toHaveBeenCalledWith('/api/reports', expect.objectContaining({ target_type: 'post', target_id: 'p1', reason: 'spam' }));
  expect(screen.getByText('Thanks.')).toBeTruthy();
  expect(left()).toEqual(['p1', 'p2']);

  await fireEvent.press(screen.getByRole('button', { name: 'Done' }));
  await settle();
  expect(left()).toEqual(['p2']);
});
