import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { api } from '@/api/client';
import { queryClient } from '@/api/query';
import { PostEditSheet } from './PostEditSheet';

const post = {
  id: 'p1', post_id: 'p1', title: 'Harbour', caption: '', tags: [], location: {}, visibility: 'public', comments_enabled: true,
  projection: 'flat', stereo_layout: 'mono', width: 4000, height: 2000, images: [], viewer_state: {},
};
const FOR_YOU = ['/api/reels/feed', { surface: 'for_you' }];

const reel = () => queryClient.getQueryData<any>(FOR_YOU).pages[0].items[0];

const open = async (more = {}) => {
  const patch = jest.spyOn(api, 'patch').mockImplementation(async (_path, change) => ({ post: { ...post, ...more, ...(change as object) } }));
  jest.spyOn(api, 'get').mockResolvedValue({ post: { ...post, ...more } });
  const onClose = jest.fn();
  await render(
    <QueryClientProvider client={queryClient}>
      <PostEditSheet postId="p1" open onClose={onClose} />
    </QueryClientProvider>,
  );
  await screen.findByLabelText('Title');
  const save = async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    return patch.mock.lastCall?.[1];
  };
  return { save };
};

beforeEach(() => {
  queryClient.setQueryData(FOR_YOU, { pages: [{ items: [{ post_id: 'p1', viewer_state: {}, comments_enabled: true, projection: 'flat', url: '/copy.mp4', display_url: '/h264.mp4' }] }] });
});
afterEach(() => queryClient.clear());

test('comments off reaches the reel in the feed, which stays', async () => {
  const { save } = await open();
  await fireEvent.press(screen.getByRole('switch', { name: 'Comments' }));
  expect(await save()).toEqual({ comments_enabled: false });
  expect(reel()).toMatchObject({ comments_enabled: false, projection: 'flat' });
});

test('another view sends only what changed, and shows at once in the feed that is open', async () => {
  const { save } = await open();
  await fireEvent.press(screen.getByRole('button', { name: 'Change' }));
  await fireEvent.press(screen.getByText('360°'));
  expect(await save()).toEqual({ projection: 'equirect360' });
  expect(reel()).toMatchObject({ projection: 'equirect360', url: '/copy.mp4', display_url: '/h264.mp4' });
});

test('another layout also takes its new files, not the copy of the old one', async () => {
  const { save } = await open({ url: '/whole.mp4', stereo_crop: true, aspect: 1 });
  await fireEvent.press(screen.getByRole('button', { name: 'Change' }));
  await fireEvent.press(screen.getByText('3D, side by side'));
  expect(await save()).toEqual({ stereo_layout: 'sbs' });
  expect(reel()).toMatchObject({ stereo_layout: 'sbs', stereo_crop: true, aspect: 1, url: '/whole.mp4', display_url: null });
});

test('a layout that would make an eye too small is not offered', async () => {
  await open({ width: 100, height: 400 });
  await fireEvent.press(screen.getByRole('button', { name: 'Change' }));
  expect(screen.queryByText('3D, side by side')).toBeNull();
  expect(screen.getByText('3D, top and bottom')).toBeOnTheScreen();
});
