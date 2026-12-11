import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import MediaDialog from './MediaDialog.jsx';

const mocks = vi.hoisted(() => ({ get: vi.fn(), openShare: vi.fn() }));
vi.mock('./StudioStage.jsx', () => ({ default: () => null }));
vi.mock('../../api/client.js', () => ({ api: { get: (...args) => mocks.get(...args) } }));
vi.mock('../../hooks/MessagingContext.jsx', () => ({ useMessaging: () => ({ openShare: mocks.openShare }) }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  mocks.get.mockReset();
  mocks.openShare.mockReset();
});

const cfg = { mode: 'original', engine: '', engines: [], upscaleOnly: false, noUpscale: true, shapeFor: () => '1:1', asIsShapeFor: () => '1:1', trimFor: () => null };
const meta = { width: 640, height: 640, orientation: 'SQUARE' };

function renderPosted(posted, count = 1) {
  const items = Array.from({ length: count }, (_, i) => ({ id: `st-${i}`, name: `img-${i}.png`, kind: 'image', live: true, meta, thumb: `/t${i}.jpg`, posted }));
  render(
    <MemoryRouter>
      <MediaDialog
        items={items} view={items[0].id} onView={() => {}} onMove={() => {}} onRemove={() => {}} onClose={() => {}}
        makeMode={false} progress={{}} cfg={cfg} draft={{ title: '', caption: '', tags: [], visibility: 'public' }}
        onDraft={() => {}} onStereo={() => {}} user={{ username: 'maker' }}
      />
    </MemoryRouter>,
  );
  return screen.getByRole('article', { name: 'Your post' });
}

describe('MediaDialog — posted receipt', () => {
  it('shows a group post as one post of several images', () => {
    const card = renderPosted({ post_id: 'p1', rel_path: 'uploads/a.png', meta: { title: 'trip', media_type: 'image', creator: { username: 'maker' } } }, 3);
    expect(within(card).getByText('@maker · 3 IMAGES, ONE POST')).toBeInTheDocument();
    expect(within(card).getByText('1/3')).toBeInTheDocument();
  });

  it('marks a 3D post and leads with the profile when there is no reel to play', () => {
    const card = renderPosted({ meta: { title: 'pair', media_type: 'image', stereo_layout: 'sbs' } });
    expect(within(card).getByText('@maker · PHOTO · 3D SIDE-BY-SIDE')).toBeInTheDocument();
    expect(within(card).getByText('3D')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '▶ PLAY IN REELS' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'SHARE' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'VIEW ON PROFILE' })).toHaveClass('sx-primary');
  });

  it('opens the share dialog for a live post', () => {
    renderPosted({ post_id: 'p1', meta: { title: 'trip', media_type: 'image' } });
    fireEvent.click(screen.getByRole('button', { name: 'SHARE' }));
    expect(mocks.openShare).toHaveBeenCalledWith({ kind: 'reel', id: 'p1', post_id: 'p1', title: 'trip' });
  });

  it('holds SHARE while the video gets ready and turns LIVE once it is published', async () => {
    vi.useFakeTimers();
    mocks.get.mockResolvedValueOnce({ post: { status: 'processing', processing: true } })
      .mockResolvedValueOnce({ post: { id: 'v1' } });
    renderPosted({ post_id: 'v1', processing: true, meta: { title: 'clip', media_type: 'video' } });
    const share = screen.getByRole('button', { name: 'SHARE' });
    expect(share).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByText('GETTING READY')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(mocks.get).toHaveBeenCalledWith('/api/posts/v1');
    expect(screen.getByText('GETTING READY')).toBeInTheDocument();
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(screen.getByText('LIVE')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'SHARE' })).not.toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: '▶ PLAY IN REELS' })).toBeInTheDocument();
  });
});
