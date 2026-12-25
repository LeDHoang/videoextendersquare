import { locationKey, placeName, slug } from '@/features/explore/locationKey';

import fixture from '../../../../tests/fixtures/location_keys.json';

test.each(fixture.cases)('$label has the key that the server accepts', ({ city, country, slug, ...more }) => {
  expect(locationKey({ city, country })).toBe('client_slug' in more ? more.client_slug : slug);
});

test('a place without a country or without a city', () => {
  expect(locationKey({ city: 'Hanoi' })).toBe('hanoi');
  expect(locationKey({ country: 'Vietnam' })).toBe('');
  expect(placeName({ country: 'Vietnam' })).toBe('Vietnam');
});

test('a tag with signs an address cannot hold', () => {
  expect(['24/7', '#Night City', 'Đà Lạt'].map((tag) => slug(tag))).toEqual(['24-7', 'night-city', 'đà-lạt']);
});
