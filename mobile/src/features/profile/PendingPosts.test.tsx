import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { api } from '@/api/client';
import { PendingPosts } from '@/features/profile/PendingPosts';

jest.mock('expo-router', () => ({ useIsFocused: () => true }));

test('a failed post says so and can be deleted', async () => {
  const pending = [{ id: 'p1', title: 'Harbour', processing: false }];
  jest.spyOn(api, 'get').mockImplementation(async () => ({ items: [], next_cursor: null, pending: [...pending] }));
  const remove = jest.spyOn(api, 'delete').mockImplementation(async () => {
    pending.pop();
  });
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false, queryFn: ({ queryKey }) => api.get(queryKey[0] as string) } } });
  await render(
    <QueryClientProvider client={client}>
      <PendingPosts username="alice" />
    </QueryClientProvider>,
  );
  await screen.findByText(/Upload it again/);
  await fireEvent.press(screen.getByRole('button', { name: 'Delete Harbour' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith('/api/posts/p1'));
  await waitFor(() => expect(screen.queryByText('Harbour')).toBeNull());
  client.clear();
});
