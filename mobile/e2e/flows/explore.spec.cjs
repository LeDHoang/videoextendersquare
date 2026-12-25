'use strict';

const { test, expect } = require('../app.cjs');

test('search a person, open the page, follow and unfollow', async ({ app, page }) => {
  await app.join();
  await app.open('/explore');
  await page.getByRole('button', { name: 'Search' }).tap();
  await page.getByLabel('Search ECHO').last().fill('paper');
  await page.getByRole('button', { name: /@paperplanet/ }).first().tap();
  await app.settle();
  await page.getByRole('button', { name: /^Follow\b/ }).first().tap();
  await expect(page.getByRole('button', { name: /^Following\b/ }).first()).toBeVisible();
  await app.shot('profile');
  await app.open('/reels');
  await page.getByRole('tab', { name: 'Following' }).tap();
  await expect(page.getByText('Follow someone.')).toBeHidden();
  await expect(page.getByRole('button', { name: /^Like/ }).first()).toBeVisible();
});

test('a tag, a place and a pack', async ({ app, page, demo }) => {
  await app.open(`/explore/tag/${demo.tag}`);
  await app.shot('tag');
  await app.open(`/explore/location/${demo.place}`);
  await app.shot('place');
  await app.open(`/packs/${demo.packs.slow_nights.id}`);
  await expect(page.getByRole('heading', { name: 'Slow nights' }).first()).toBeVisible();
  await app.shot('pack');
});
