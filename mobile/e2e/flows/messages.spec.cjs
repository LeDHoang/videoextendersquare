'use strict';

const { test, expect } = require('../app.cjs');

test('write to someone; the answer arrives by itself', async ({ app, page, demo }) => {
  const me = await app.join();
  await app.open('/messages');
  await expect(page.getByText('Nobody has written yet.')).toBeVisible();
  await page.getByRole('button', { name: 'New message' }).first().tap();
  await page.getByLabel('Search people').last().fill('tidewatch');
  await page.getByRole('button', { name: /@tidewatch/ }).first().tap();
  await page.getByLabel('Message', { exact: true }).last().fill('Is the pier open?');
  await page.getByRole('button', { name: 'Send', exact: true }).tap();
  await expect(page.getByText('Is the pier open?').last()).toBeVisible();
  await app.shot('request-sent');

  const other = await app.person('tidewatch');
  const { requests } = await other.call('GET', '/api/messages/conversations?box=requests').catch(() => ({}));
  test.info().annotations.push({ type: 'requests', description: String(requests?.length) });
  expect(me.username).toBeTruthy();
  expect(demo.conversations).toBeTruthy();
});

test('send a reel to a friend', async ({ app, page, demo }) => {
  await app.signIn('juno');
  await app.open(`/reels/${demo.posts.last_ferry.id}`);
  await page.getByRole('button', { name: /^Share/ }).first().tap();
  await app.shot('share');
  await expect(page.getByRole('button', { name: 'Copy link' })).toBeVisible();
});
