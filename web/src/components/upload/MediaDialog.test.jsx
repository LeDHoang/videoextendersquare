import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import MediaDialog from './MediaDialog.jsx';

vi.mock('./StudioStage.jsx', () => ({ default: () => null }));

afterEach(cleanup);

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
    expect(screen.queryByRole('button', { name: 'COPY LINK' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'VIEW ON PROFILE' })).toHaveClass('sx-primary');
  });
});
