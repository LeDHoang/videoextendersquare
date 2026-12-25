'use strict';

const { test, expect } = require('../app.cjs');

test('edit the profile and make a pack', async ({ app, page }) => {
  await app.join();
  await app.open('/settings/profile');
  await page.getByLabel('Name', { exact: true }).fill('Low Tide');
  await page.getByLabel('About you').fill('Walks along the water.');
  await page.getByRole('button', { name: 'Save', exact: true }).first().tap();
  await expect(page.getByText('Profile saved.')).toBeVisible();
  await app.open('/me');
  await expect(page.getByRole('heading', { name: 'Low Tide' }).first()).toBeVisible();

  await app.open('/packs/new');
  await page.getByRole('tab', { name: 'Details' }).tap();
  await page.getByLabel('Title').fill('Three quiet ones');
  await page.getByRole('tab', { name: /^Reels/ }).tap();
  await page.getByRole('button', { name: 'Add reels' }).first().tap();
  const sheet = page.getByRole('dialog');
  // A new member has none of their own.
  await sheet.getByRole('button', { name: 'Look through ECHO' }).tap();
  const reels = sheet.getByRole('checkbox');
  await expect(reels.nth(2)).toBeVisible();
  for (const index of [0, 1, 2]) await reels.nth(index).tap();
  await app.shot('pick-reels');
  await sheet.getByRole('button', { name: /Done|Close|Add/ }).first().tap();
  await page.getByRole('button', { name: 'Publish' }).first().tap();
  await app.shot('pack-published');
  await expect(page.getByText('Published.')).toBeVisible();
});

test('ask support, and read the request back', async ({ app, page }) => {
  await app.join();
  await app.open('/support');
  await app.shot('support');
  await page.getByRole('button', { name: 'Something does not work' }).tap();
  await page.getByLabel('Your message').fill('The sound stops after a call.');
  await page.getByRole('button', { name: 'Send', exact: true }).tap();
  await expect(page.getByRole('button', { name: 'Done' })).toBeVisible();
  await app.shot('support-sent');
  await app.open('/support');
  await expect(page.getByRole('button', { name: /Something does not work/ }).last()).toBeVisible();
});
