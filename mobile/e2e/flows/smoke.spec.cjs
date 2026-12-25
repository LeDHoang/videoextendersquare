'use strict';

const { test } = require('../app.cjs');

const TABS = { reels: '/reels', explore: '/explore', upload: '/upload', messages: '/messages', me: '/me' };

for (const who of ['signed-out', 'signed-in']) {
  test(`the five tabs open ${who}`, async ({ app }) => {
    if (who === 'signed-in') await app.signIn();
    for (const [name, route] of Object.entries(TABS)) {
      await app.open(route);
      await app.shot(`${who}-${name}`);
    }
  });
}

test('every other route opens', async ({ app, demo }) => {
  test.skip(test.info().project.name !== 'iphone-light', 'once is enough');
  test.setTimeout(240_000);
  await app.signIn();
  const { posts, packs, conversations, tag, place } = demo;
  const routes = {
    'reel': `/reels/${posts.last_ferry.id}`, 'look-around': `/look/${posts.compass_room.id}`,
    'pack': `/packs/${packs.slow_nights.id}`, 'pack-edit': `/packs/${packs.slow_nights.id}/edit`, 'pack-new': '/packs/new',
    'profile': '/profile/paperplanet', 'followers': '/profile/paperplanet/followers', 'following': '/profile/paperplanet/following',
    'tag': `/explore/tag/${tag}`, 'place': `/explore/location/${place}`, 'conversation': `/messages/${conversations.paperplanet}`,
    'settings': '/settings', 'settings-profile': '/settings/profile', 'settings-password': '/settings/password',
    'settings-blocked': '/settings/blocked', 'settings-notifications': '/settings/notifications', 'settings-delete-account': '/settings/delete-account',
    'notices': '/notices', 'support': '/support', 'rules': '/rules', 'terms': '/terms', 'privacy': '/privacy', 'about': '/about',
    'login': '/login', 'signup': '/signup', 'verify-email': '/verify-email', 'forgot-password': '/forgot-password',
    'reset-password': '/reset-password', 'not-found': '/no-such-page',
  };
  for (const [name, route] of Object.entries(routes)) {
    await test.step(route, async () => {
      await app.open(route);
      await app.shot(`route-${name}`);
    });
  }
});
