import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import GUIDES from '../content/guides.json';
import { routeTitle } from './useDocumentTitle.js';

describe('routeTitle', () => {
  it('names known pages', () => {
    expect(routeTitle('/explore')).toBe('Explore');
    expect(routeTitle('/profile/ana')).toBe('@ana');
    expect(routeTitle('/reels/d5252f6b-5632')).toBe('Reels');
  });

  it('names every guide', () => {
    for (const guide of GUIDES) expect(routeTitle(`/guides/${guide.slug}`)).toBe(guide.heading);
  });

  it('keeps the bare brand for the root redirect', () => {
    expect(routeTitle('/')).toBe('');
  });

  it('calls an unknown address "Page not found", as the 404 page does', () => {
    expect(routeTitle('/no-such-page')).toBe('Page not found');
    expect(routeTitle('/explore/tag')).toBe('Page not found');
    // Only the exact route depth is a page; anything deeper is the 404 page.
    for (const path of ['/profile/ana/x', '/packs/p1/x', '/packs/p1/edit/x', '/explore/tag/a/b', '/explore/location/k/x', '/messages/c1/x']) {
      expect(routeTitle(path)).toBe('Page not found');
    }
    expect(routeTitle('/packs/p1')).toBe('Reel pack');
    expect(routeTitle('/packs/p1/edit')).toBe('Edit reel pack');
    expect(routeTitle('/messages/c1')).toBe('Messages');
    expect(routeTitle('/explore/location/k')).toBe('Location');
    expect(routeTitle('/explore/tag/a')).toBe('#a');
  });
});

describe('useDocumentTitle and the server title', () => {
  // The server writes each public page's real title (server/seo). Search engines run the
  // app, so on the first load the app keeps that title instead of a generic route name.
  const load = async ({ canonical, title = 'Rain in Tokyo by @alice · ECHO' }) => {
    vi.resetModules();
    document.head.innerHTML = canonical ? '<link rel="canonical" href="https://echo.test/reels/p1">' : '';
    document.title = title;
    return import('./useDocumentTitle.js');
  };

  afterEach(() => { cleanup(); document.head.innerHTML = ''; });

  it('keeps the server title on the first load', async () => {
    const { useDocumentTitle } = await load({ canonical: true });
    renderHook(() => useDocumentTitle('Reels', { keepServerTitle: true }));
    expect(document.title).toBe('Rain in Tokyo by @alice · ECHO');
  });

  it('uses the route title once the visitor has navigated', async () => {
    const { useDocumentTitle, leaveServerTitle } = await load({ canonical: true });
    const { rerender } = renderHook(({ t }) => useDocumentTitle(t, { keepServerTitle: true }), { initialProps: { t: 'Reels' } });
    leaveServerTitle();
    rerender({ t: 'Explore' });
    expect(document.title).toBe('Explore · ECHO');
  });

  it('uses the route title when the server title is only the brand', async () => {
    // server/seo writes a bare "ECHO" with a canonical link for noindex pages such as /login.
    const { useDocumentTitle } = await load({ canonical: true, title: 'ECHO' });
    renderHook(() => useDocumentTitle('Sign in', { keepServerTitle: true }));
    expect(document.title).toBe('Sign in · ECHO');
  });

  it('uses the route title when the server sent no page head', async () => {
    const { useDocumentTitle } = await load({ canonical: false });
    renderHook(() => useDocumentTitle('Reels', { keepServerTitle: true }));
    expect(document.title).toBe('Reels · ECHO');
  });
});
