'use strict';

const path = require('node:path');
const { test, expect } = require('../app.cjs');

const PHOTO = path.resolve(__dirname, '../../assets/icon.png');

async function choose(page) {
  const picker = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choose from files' }).tap();
  // Not awaited: the picker removes its input as soon as it has the file, and then this never ends.
  void (await picker).setFiles(PHOTO).catch(() => {});
  await page.getByText('ECHO has the original.').waitFor();
}

test('post a photo', async ({ app, page }) => {
  await app.join();
  await app.open('/upload');
  await choose(page);
  const title = `Two arcs ${Math.floor(Math.random() * 1e6)}`;
  await page.getByRole('textbox', { name: 'Title' }).fill(title);
  await app.shot('form');
  await page.getByRole('button', { name: 'Post', exact: true }).tap();
  await expect(page.getByRole('button', { name: 'See it' }).first()).toBeVisible({ timeout: 30_000 });
  await app.shot('posted');
  await page.getByRole('button', { name: 'See it' }).first().tap();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  await app.shot('live');
  await app.open('/me');
  await expect(page.getByRole('button', { name: new RegExp(title) }).first()).toBeVisible();
});

test('a caption that is not allowed says so at its field', async ({ app, page }) => {
  await app.join();
  app.allow(/422 POST .*publish/);
  await app.open('/upload');
  await choose(page);
  await page.getByRole('textbox', { name: 'Title' }).fill('A photo');
  await page.getByRole('textbox', { name: 'Caption' }).fill('kill yourself');
  await page.getByRole('button', { name: 'Post', exact: true }).tap();
  await expect(page.getByRole('alert').filter({ hasText: /caption has a word that is not allowed on ECHO/ })).toBeVisible({ timeout: 30_000 });
  await app.shot('refused');
});
