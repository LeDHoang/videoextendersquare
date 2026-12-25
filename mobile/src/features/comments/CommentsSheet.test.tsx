import { QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { ApiError, api } from '@/api/client';
import { queryClient } from '@/api/query';
import type { Comment } from '@/api/types';
import { aReel } from '@/features/reels/testing';
import { CommentsSheet } from './CommentsSheet';

jest.mock('@/session', () => ({ useSession: () => ({ status: 'signedIn', user: { id: 'me', username: 'juno', display_name: 'Juno', avatar_url: null, avatar_color: '#c2250e' } }) }));

const aComment = (id: string, more: Partial<Comment> = {}): Comment => ({
  id, post_id: 'p', parent_id: null, video_path: null, timestamp: null, text: `Text ${id}`, author_id: 'u1', author_name: 'mina', author_display_name: 'Mina',
  author_avatar: '', author_avatar_url: null, avatar_color: '#c2250e', likes: 0, liked_by_me: false, can_delete: false, created_at: '2026-12-01T10:00:00Z', ...more,
});
const post = jest.spyOn(api, 'post');
const wait = () => act(async () => void (await jest.advanceTimersByTimeAsync(600)));
const onJump = jest.fn();

async function open(comments: Comment[], answer = {}) {
  jest.spyOn(api, 'get').mockResolvedValue({ post_id: 'p', comments_enabled: true, comments, next_cursor: null, ...answer });
  const nothing = () => {};
  await render(
    <GestureHandlerRootView>
      <QueryClientProvider client={queryClient}>
        <CommentsSheet open reel={aReel('p', { comments_count: comments.length, comments })} moment={4.2} onClose={nothing} onClosed={nothing} onJump={onJump} onPerson={nothing} onSignIn={nothing} onReport={nothing} onBlock={nothing} />
      </QueryClientProvider>
    </GestureHandlerRootView>,
  );
  await wait();
}
const input = () => screen.getByPlaceholderText('Add a comment');
const cached = () => queryClient.getQueryData<{ pages: { comments: Comment[] }[] }>(['/api/posts/p/comments'])!.pages[0].comments.map(({ text }) => text);

beforeEach(() => {
  jest.useFakeTimers();
  queryClient.clear();
  post.mockReset();
});
afterEach(() => jest.useRealTimers());

test('a comment shows at once, with the moment it is about, and then as the server has it', async () => {
  let answer: (comment: Comment) => void = () => {};
  post.mockReturnValue(new Promise((resolve) => (answer = resolve as typeof answer)));
  await open([aComment('a')]);
  await fireEvent.changeText(input(), '  Look at that  ');
  await fireEvent.press(screen.getByRole('button', { name: 'Send' }));
  await wait();
  expect(cached()).toEqual(['Text a', 'Look at that']);
  expect(input().props.value).toBe('');
  expect(post.mock.calls[0]).toMatchObject(['/api/posts/p/comments', { text: 'Look at that', timestamp: 4.2, parent_id: null }, { headers: { 'X-Recommendation-Impression-Id': 'imp-p' } }]);
  await act(async () => answer(aComment('b', { text: 'Look at that' })));
  expect(cached()).toEqual(['Text a', 'Look at that']);
});

test('a refused comment goes, its words come back, and the reason stands beside them', async () => {
  post.mockRejectedValue(new ApiError('This text breaks the rules.', 422, 'CONTENT_NOT_ALLOWED'));
  await open([aComment('a')]);
  await fireEvent.changeText(input(), 'Bad words');
  await fireEvent.press(screen.getByRole('button', { name: 'Send' }));
  await wait();
  expect(cached()).toEqual(['Text a']);
  expect(input().props.value).toBe('Bad words');
  expect(screen.getByRole('alert')).toHaveTextContent('This text breaks the rules.');
  await fireEvent.changeText(input(), 'Good words');
  expect(screen.queryByRole('alert')).toBeNull();
});

test('a post whose creator turned comments off says so, and has no field to write in', async () => {
  await open([aComment('a')], { comments_enabled: false, comments: [] });
  expect(screen.getByText('Comments are off.')).toBeTruthy();
  expect(screen.queryByPlaceholderText('Add a comment')).toBeNull();
  expect(screen.queryByText('Text a')).toBeNull();
});

test('a comment that could not be deleted stays', async () => {
  const remove = jest.spyOn(api, 'delete').mockRejectedValueOnce(new ApiError('', 0)).mockResolvedValueOnce({});
  await open([aComment('a', { can_delete: true })]);
  await fireEvent.press(screen.getByRole('button', { name: 'More' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Delete comment' }));
  await wait();
  expect(cached()).toEqual(['Text a']);
  expect(screen.getByRole('alert')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Delete comment' }));
  await wait();
  expect(remove).toHaveBeenCalledTimes(2);
  expect(cached()).toEqual([]);
});

test('the time on a comment leads to its moment', async () => {
  await open([aComment('a', { timestamp: 7 })]);
  await fireEvent.press(screen.getByRole('button', { name: 'At 0:07' }));
  expect(onJump).toHaveBeenCalledWith(7);
});
