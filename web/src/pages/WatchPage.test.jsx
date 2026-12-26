import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WATCH from '../content/watch.json';
import WatchPage from './WatchPage.jsx';

const get = vi.hoisted(() => vi.fn());
vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => ({ user: null }) }));
vi.mock('../api/client.js', () => ({ api: { get } }));
const reel = (id, more) => ({ post_id: id, path: id, title: `Reel ${id}`, poster_url: `/${id}.jpg`, projection: 'equirect360', ...more });
const show = (path) => render(<MemoryRouter><WatchPage path={path} /></MemoryRouter>);

beforeEach(() => get.mockReset());
afterEach(cleanup);

describe('WatchPage', () => {
  it.each(Object.entries(WATCH))('%s: lists the videos of its format under the crawler copy', async (path, page) => {
    get.mockResolvedValue({ videos: [reel('a', { stereo_layout: 'tb' })], next_cursor: null });
    show(path);
    expect(screen.getByRole('heading', { level: 1, name: page.heading })).toBeInTheDocument();
    for (const [title, paragraphs] of page.sections) {
      expect(screen.getByRole('heading', { level: 2, name: title })).toBeInTheDocument();
      for (const text of paragraphs) expect(screen.getByText(text)).toBeInTheDocument();
    }
    const link = await screen.findByRole('link', { name: /Reel a/ });
    expect(link).toHaveAttribute('href', '/reels/a');
    expect(link).toHaveTextContent('360° 3D');
    expect(get).toHaveBeenCalledWith('/api/reels', { codec: 'all', media: page.media, limit: 48 });
  });

  it('adds the next page', async () => {
    get.mockResolvedValueOnce({ videos: [reel('a')], next_cursor: 'c2' }).mockResolvedValueOnce({ videos: [reel('b')], next_cursor: null });
    show('/360-videos');
    fireEvent.click(await screen.findByRole('button', { name: 'More videos' }));
    expect(await screen.findByRole('link', { name: /Reel b/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Reel a/ })).toBeInTheDocument();
    expect(get).toHaveBeenLastCalledWith('/api/reels', { codec: 'all', media: '360', limit: 48, cursor: 'c2' });
  });

  it('offers another try when the list fails', async () => {
    get.mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce({ videos: [reel('a')], next_cursor: null });
    show('/vr180-videos');
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: /Reel a/ })).toBeInTheDocument();
  });
});
