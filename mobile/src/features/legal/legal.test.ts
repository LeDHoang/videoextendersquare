/// <reference types="node" />
import { readFileSync } from 'fs';

const { build, OUT } = jest.requireActual('../../../scripts/build-legal.cjs') as { build: () => string; OUT: string };

it('shows the words of the site as they are now', () => {
  // Fails after a change to a legal page on the site. Run: node scripts/build-legal.cjs
  expect(readFileSync(OUT, 'utf8')).toBe(build());
});
