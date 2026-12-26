import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLarge } from '../components/landing/VideoWall.jsx';
import WATCH from '../content/watch.json';
import WatchPage from './WatchPage.jsx';

const get = vi.hoisted(() => vi.fn());
vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../api/client.js', () => ({ api: { get } }));
const reel = (id, more) => ({ post_id: id, path: id, title: `Reel ${id}`, poster_url: `/${id}.jpg`, projection: 'equirect360', ...more });
// One mock answers both calls: the list, and the check that a stage's reel exists.
const list = () => get.mock.calls.filter(([, query]) => !query.post);
const answer = (...pages) => get.mockImplementation(async (url, query) => (query.post ? { videos: [{ post_id: query.post }] } : pages.shift()()));
const page = (videos, next_cursor = null) => () => ({ videos, next_cursor });
const show = (path) => render(<MemoryRouter><WatchPage path={path} /></MemoryRouter>);

beforeEach(() => { get.mockReset(); });
afterEach(cleanup);

describe('WatchPage', () => {
  it.each(Object.entries(WATCH))('%s: lists the videos of its format under the crawler copy', async (path, copy) => {
    answer(() => ({ videos: [reel('a', { stereo_layout: 'tb', duration_ms: 29000 })], next_cursor: null }));
    show(path);
    expect(screen.getByRole('heading', { level: 1, name: copy.heading })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: copy.wall })).toBeInTheDocument();
    for (const [title, paragraphs] of copy.sections) {
      expect(screen.getByRole('heading', { level: 2, name: title })).toBeInTheDocument();
      for (const text of paragraphs) expect(screen.getByText(text)).toBeInTheDocument();
    }
    const link = await screen.findByRole('link', { name: /Reel a/ });
    expect(link).toHaveAttribute('href', '/reels/a');
    expect(link).toHaveTextContent('3D0:29');
    expect(list()).toEqual([['/api/reels', { codec: 'all', media: copy.media, limit: 48 }]]);
  });

  it('adds the next page', async () => {
    answer(page([reel('a')], 'c2'), page([reel('b')]));
    show('/360-videos');
    fireEvent.click(await screen.findByRole('button', { name: 'More videos' }));
    expect(await screen.findByRole('link', { name: /Reel b/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Reel a/ })).toBeInTheDocument();
    expect(list().at(-1)).toEqual(['/api/reels', { codec: 'all', media: '360', limit: 48, cursor: 'c2' }]);
  });

  it('offers another try when the list fails', async () => {
    answer(() => { throw new Error('down'); }, page([reel('a')]));
    show('/vr180-videos');
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: /Reel a/ })).toBeInTheDocument();
  });

  it('narrows the list to one topic', async () => {
    answer(page([reel('a')]), page([reel('b')]));
    show('/360-videos');
    await screen.findByRole('link', { name: /Reel a/ });
    fireEvent.click(screen.getByRole('button', { name: 'Space' }));
    expect(await screen.findByRole('link', { name: /Reel b/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Reel a/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Space' })).toHaveAttribute('aria-pressed', 'true');
    expect(list().at(-1)).toEqual(['/api/reels', { codec: 'all', media: '360', limit: 48, tag: 'space' }]);
  });

  it('changes the place to look around in, and links to its video', async () => {
    answer(page([]));
    show('/360-videos');
    const [first, second] = WATCH['/360-videos'].scenes;
    expect(await screen.findByRole('link', { name: 'Play this video' })).toHaveAttribute('href', `/reels/${first.reel}`);
    fireEvent.click(screen.getByRole('button', { name: second.name }));
    expect(screen.getByRole('img', { name: second.alt })).toHaveAttribute('src', `/assets/landing/watch-${second.id}-view.webp`);
    await waitFor(() => expect(screen.getByRole('link', { name: 'Play this video' })).toHaveAttribute('href', `/reels/${second.reel}`));
  });

  it('offers no video of a place when the server does not have it', async () => {
    get.mockImplementation(async (url, query) => { if (query.post) throw new Error('404'); return { videos: [reel('a')], next_cursor: null }; });
    show('/vr180-videos');
    await screen.findByRole('link', { name: /Reel a/ });
    expect(screen.queryByRole('link', { name: 'Play this video' })).toBeNull();
  });
});

describe('isLarge', () => {
  const large = (count, more) => Array.from({ length: count }, (_, index) => index).filter((index) => isLarge(index, count, more));
  it('makes a tile large only where four small ones fill the space next to it', () => {
    expect(large(4)).toEqual([]);
    expect(large(12)).toEqual([0, 7]);
    expect(large(48, true)).toEqual([0, 7, 10, 17, 20, 27, 30, 37, 40, 47]);
  });
});
