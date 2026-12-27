/// <reference types="node" />
import { readFileSync } from 'fs';

import { terms } from './text';

const { build, OUT } = jest.requireActual('../../../scripts/build-legal.cjs') as { build: () => string; OUT: string };

it('shows the words of the site as they are now', () => {
  // Fails after a change to a legal page on the site. Run: node scripts/build-legal.cjs
  expect(readFileSync(OUT, 'utf8')).toBe(build());
});

it('names no price of credits and no payment company in the Terms', () => {
  expect(JSON.stringify(terms)).not.toMatch(/US\$[\d.]+ (for|of)|Stripe|price shown/);
});
