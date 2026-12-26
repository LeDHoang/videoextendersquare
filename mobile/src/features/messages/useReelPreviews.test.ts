import type { ThreadItem } from './display';
import { createReelPreviews } from './useReelPreviews';

const reel = (key: string, post: object = {}) => ({ item: { key, message: { kind: 'reel', post: { media_type: 'video', stereo_crop: false, url: '/whole.mp4', preview_url: '/clip.mp4', ...post } } } as unknown as ThreadItem });
const text = (key: string) => ({ item: { key, message: { kind: 'text', post: null } } as unknown as ThreadItem });

it('plays the newest reels on screen, as many as may play at once', () => {
  const { playing, setLimit, onViewableItemsChanged } = createReelPreviews();
  onViewableItemsChanged({ viewableItems: [text('5'), reel('4'), reel('3'), reel('2')] });
  expect([...playing.get()]).toEqual([]);
  setLimit(2);
  expect([...playing.get()]).toEqual(['4', '3']);
  onViewableItemsChanged({ viewableItems: [reel('2'), text('1')] });
  expect([...playing.get()]).toEqual(['2']);
  setLimit(0);
  expect([...playing.get()]).toEqual([]);
});

it('leaves photos, and videos without a short clip, standing still', () => {
  const { playing, setLimit, onViewableItemsChanged } = createReelPreviews();
  setLimit(2);
  onViewableItemsChanged({ viewableItems: [reel('4', { media_type: 'image' }), reel('3', { preview_url: '/whole.mp4' }), reel('2', { stereo_crop: true })] });
  expect([...playing.get()]).toEqual([]);
});
