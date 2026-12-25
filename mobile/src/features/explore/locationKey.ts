import type { Location } from '@/api/types';

/** Mirrors location_key() in server/social/geo.py. NFC folds a decomposed "ã" into the one the server keeps. */
export function locationKey({ city, country }: Pick<Location, 'city' | 'country'>): string {
  const place = slug(city);
  return place && [place, slug(country)].filter(Boolean).join('--');
}

/** Also mirrors tag_slug(), the address of a tag. */
export function slug(value = ''): string {
  return value
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

/** "Hanoi, Vietnam", or what there is of it. */
export function placeName({ city, country }: Pick<Location, 'city' | 'country'>): string {
  return [city, country].filter(Boolean).join(', ');
}
