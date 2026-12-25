import { trending } from '@/features/explore/trending';

test('counts tags and cities whatever their case, most frequent first, and leaves out a post without a city', () => {
  const reels = [
    { tags: ['Night', 'sea'], location: { city: 'Osaka', country: 'Japan' } },
    { tags: ['night'], location: { country: 'Japan' } },
    { tags: ['night'], location: { city: 'Osaka', country: 'Japan' } },
  ];
  expect(trending(reels)).toEqual([
    { kind: 'tag', key: 'night', label: 'night', count: 3 },
    { kind: 'tag', key: 'sea', label: 'sea', count: 1 },
    { kind: 'place', key: 'osaka--japan', label: 'Osaka', count: 2 },
  ]);
});
