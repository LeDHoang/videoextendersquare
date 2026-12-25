'use strict';

const { test, expect } = require('../app.cjs');

const password = 'demo-only-password-1';

test('sign up, open the link, sign out and in again, delete the account', async ({ app, page }) => {
  const name = `guest_${Math.random().toString(36).slice(2, 10)}`;
  app.allow(/40[0134] /);  // Signed out, a wrong password, an account that is gone.
  // The server allows five sign-ups an hour from one address.
  await page.route(/\/api\/auth\/register$/, (route) => route.continue({ headers: { ...route.request().headers(), 'x-forwarded-for': `10.41.${Math.ceil(Math.random() * 250)}.${Math.ceil(Math.random() * 250)}` } }));
  await app.open('/signup');
  await page.getByLabel('Month').fill('06');
  await page.getByLabel('Year').fill('1990');
  await app.shot('birthday');
  await page.getByRole('button', { name: 'Continue' }).tap();
  await page.getByLabel('Email').fill(`${name}@example.com`);
  await page.getByLabel('Username').fill(name);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('checkbox').tap();
  await app.shot('sign-up');
  await page.getByRole('button', { name: 'Create account' }).tap();
  await page.getByRole('button', { name: 'Open the link' }).tap();
  await expect(page.getByRole('tab', { name: 'Me', exact: true })).toBeVisible();

  await app.open('/settings');
  await page.getByRole('button', { name: 'Sign out' }).tap();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out' }).tap();
  await expect(page.getByText('You are signed out.')).toBeVisible();

  await app.open('/login');
  await page.getByLabel('Email or username').fill(name);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).tap();
  await expect(page.getByRole('tab', { name: 'Me', exact: true })).toBeVisible();

  await app.open('/settings/delete-account');
  await app.shot('delete');
  await page.getByLabel('Password', { exact: true }).fill('not-the-password-1');
  await page.getByRole('button', { name: 'Delete my account' }).tap();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete for good' }).tap();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await app.shot('delete-refused');
  const cancel = page.getByRole('alertdialog').getByRole('button', { name: /Cancel|Keep/ });
  if (await cancel.isVisible()) await cancel.tap();
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Delete my account' }).tap();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete for good' }).tap();
  await expect(page.getByText('Your account is deleted.')).toBeVisible();
  await app.open(`/profile/${name}`);
  await expect(page.getByText('Profile not found.')).toBeVisible();
});

test('a person under age is refused, and stays refused', async ({ app, page }) => {
  await app.open('/signup');
  await page.getByLabel('Month').fill('06');
  await page.getByLabel('Year').fill(String(new Date().getFullYear() - 10));
  await page.getByRole('button', { name: 'Continue' }).tap();
  await expect(page.getByText('You can’t create an account.')).toBeVisible();
  // Another year does not help for a day.
  await app.open('/signup');
  await page.getByLabel('Month').fill('06');
  await page.getByLabel('Year').fill('1990');
  await page.getByRole('button', { name: 'Continue' }).tap();
  await expect(page.getByText('You can’t create an account.')).toBeVisible();
  await app.shot('under-age');
});
