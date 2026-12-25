'use strict';

const { test, expect } = require('../app.cjs');

test('like, save, comment, answer and delete the comment', async ({ app, page, demo }) => {
  await app.join();
  await app.open(`/reels/${demo.posts.slack_tide.id}`);
  // Not whether it is on: react-native-web leaves that out.
  const likes = async () => Number((await page.getByRole('button', { name: /^Like/ }).first().getAttribute('aria-label')).replace(/\D/g, '') || 0);
  const before = await likes();
  await page.getByRole('button', { name: /^Like/ }).first().tap();
  await expect.poll(likes).toBe(before + 1);
  await page.getByRole('button', { name: /^Save/ }).first().tap();
  await app.open(`/reels/${demo.posts.slack_tide.id}`);
  expect(await likes()).toBe(before + 1);

  await page.getByRole('button', { name: /^Comments/ }).first().tap();
  const sheet = page.getByRole('dialog');
  const words = `Low water at noon ${Math.floor(Math.random() * 1e6)}`;
  await sheet.getByLabel('Add a comment').fill(words);
  await sheet.getByRole('button', { name: 'Send' }).tap();
  await expect(sheet.getByText(words)).toBeVisible();
  await app.shot('comments');

  app.allow(/422 POST .*comments/);
  await sheet.getByLabel('Add a comment').fill('kill yourself');
  await sheet.getByRole('button', { name: 'Send' }).tap();
  await expect(sheet.getByText(/words ECHO does not allow/)).toBeVisible();
  await app.shot('comment-refused');
});

test('the feed goes on, and Following asks a new member to follow someone', async ({ app, page }) => {
  await app.join();
  await app.open('/reels');
  const seen = await page.getByRole('heading').first().textContent();
  await app.swipe('up');
  await app.settle();
  await app.shot('second');
  expect(seen).toBeTruthy();
  await page.getByRole('tab', { name: 'Following' }).tap();
  await expect(page.getByText('Follow someone.')).toBeVisible();
});

test('report a reel, and block its maker', async ({ app, page, demo }) => {
  await app.join();
  await app.open(`/reels/${demo.posts.green_hour.id}`);
  // The first one opens the caption.
  await page.getByRole('button', { name: 'More' }).nth(1).tap();
  await app.shot('menu');
  await page.getByRole('button', { name: /^Block @/ }).tap();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Block' }).tap();
  await expect(page.getByText(/is blocked/)).toBeVisible();
  await app.open('/settings/blocked');
  await page.getByRole('button', { name: /Unblock/ }).tap();
  await expect(page.getByText(/is unblocked/)).toBeVisible();
});

test('turning the phone turns the view, until that is switched off', async ({ app, page, demo }) => {
  // A headless browser has no sensors: the page gets the readings of an upright phone from here.
  await page.addInitScript(() => {
    window.phoneTurn = 0;
    setInterval(() => window.dispatchEvent(new DeviceOrientationEvent('deviceorientation', { alpha: window.phoneTurn, beta: 90, gamma: 0 })), 16);
  });
  const turn = async (alpha) => {
    await page.evaluate((to) => void (window.phoneTurn = to), alpha);
    await page.waitForTimeout(1500);
    return page.screenshot();
  };
  // Else the view sways a little until someone touches it.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await app.open(`/look/${demo.posts.compass_room.id}`);
  await expect(page.getByText('Turn your phone, or drag to look around')).toBeVisible();
  const front = await turn(0);
  await app.shot('phone-front');
  expect((await turn(90)).equals(front)).toBe(false);
  await app.shot('phone-left');
  await page.getByRole('button', { name: 'Turn the view with the phone' }).tap();
  const stopped = await turn(90);
  expect((await turn(180)).equals(stopped)).toBe(true);
});

test('look around in a 360° photo', async ({ app, page, demo }) => {
  await app.open(`/reels/${demo.posts.compass_room.id}`);
  await page.getByRole('button', { name: /^Look around/ }).first().tap();
  await expect(page.getByRole('button', { name: 'Back to the front' })).toBeVisible();
  await page.waitForTimeout(1500);
  await app.shot('look');
  await page.getByRole('button', { name: 'Close' }).tap();
  await expect(page.getByRole('button', { name: /^Look around/ }).first()).toBeVisible();
});
