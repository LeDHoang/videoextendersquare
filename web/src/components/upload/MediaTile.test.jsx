import { render, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import MediaTile from './MediaTile.jsx';
import { mergeServerRenders } from './mediaItems.js';

const ROW = {
  job_id: '75cef635bbf4', kind: 'video', role: 'square', source_stage_id: '2006876381', source_job_id: null,
  filename: 'clip.mp4', status: 'ready', kept: false, post_id: null,
  created_at: '2026-11-15T16:19:38Z', updated_at: '2026-11-15T16:20:10Z', expires_at: '2026-11-15T22:19:38Z',
  download_url: '/api/video/jobs/75cef635bbf4/download', media_url: '/api/video/jobs/75cef635bbf4/download?kind=preview', thumb_url: null,
};
const RETENTION = { stage_seconds: 21600, result_seconds: 21600 };

function tileFor(row) {
  const [item] = mergeServerRenders([], [row], []);
  const noop = () => {};
  return render(<ul><MediaTile item={item} now={Date.parse('2026-11-15T17:00:00Z')} retention={RETENTION} onOpen={noop} /></ul>);
}

describe('MediaTile picture after a reload', () => {
  it('plays the result preview when a video result has no thumbnail', () => {
    const { container } = tileFor(ROW);
    expect(container.querySelector('video').getAttribute('src')).toBe(ROW.media_url);
  });

  it('shows the result when an image result has no thumbnail', () => {
    const { container } = tileFor({ ...ROW, kind: 'image', media_url: '/api/image/jobs/75cef635bbf4/download' });
    expect(container.querySelector('img').getAttribute('src')).toBe('/api/image/jobs/75cef635bbf4/download');
  });

  it('prefers the saved thumbnail', () => {
    const { container } = tileFor({ ...ROW, thumb_url: '/thumb.jpg' });
    expect(container.querySelector('img').getAttribute('src')).toBe('/thumb.jpg');
    expect(container.querySelector('video')).toBeNull();
  });
});

describe('MediaTile of a file no longer on the server', () => {
  const gone = { id: 'g1', kind: 'image', name: 'sbs.png', live: false, meta: { stage_id: 'g1', width: 1280, height: 360 }, render: { status: 'failed' } };
  const tileOf = (item) => within(render(<ul><MediaTile item={item} now={0} retention={RETENTION} onOpen={() => {}} /></ul>).container);

  it('says to add it again, not that it needs to be made or failed', () => {
    const { getByRole, queryByRole } = tileOf(gone);
    expect(getByRole('img', { name: 'No longer on the server. Add it again.' })).toBeInTheDocument();
    expect(queryByRole('img', { name: 'Needs to be made' })).toBeNull();
    expect(queryByRole('img', { name: 'Could not be made. Try again.' })).toBeNull();
  });

  it('keeps the usual marks while the upload or a result is still there', () => {
    const { getByRole, queryByRole } = tileOf({ ...gone, live: true });
    expect(getByRole('img', { name: 'Could not be made. Try again.' })).toBeInTheDocument();
    expect(queryByRole('img', { name: 'No longer on the server. Add it again.' })).toBeNull();
  });
});
