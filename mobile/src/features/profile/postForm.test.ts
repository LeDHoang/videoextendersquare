import type { PostCard } from '@/api/types';
import { formOf, postChange } from '@/features/profile/postForm';

const post = {
  title: 'Slack tide',
  caption: '',
  tags: ['sea', 'Night Market'],
  location: { city: 'Lisbon', country: 'Portugal', lat: 38.7, lon: -9.1 },
  visibility: 'public',
} as PostCard;
const change = (fields: Partial<ReturnType<typeof formOf>>) => postChange({ ...formOf(post), ...fields }, post);

test('an untouched form sends nothing, whatever order the tags are in', () => {
  expect(change({})).toEqual({});
  expect(change({ title: ' Slack tide ', tags: '#night market, sea' })).toEqual({});
});

test('only what changed is sent, so the coordinates of a place survive', () => {
  expect(change({ title: 'Ebb', isPrivate: true })).toEqual({ title: 'Ebb', visibility: 'private' });
  expect(change({ tags: 'sea, sea, ' })).toEqual({ tags: ['sea'] });
  expect(change({ city: 'Porto' })).toEqual({ location: { city: 'Porto', country: 'Portugal' } });
  expect(change({ city: '', country: '' })).toEqual({ location: {} });
});
