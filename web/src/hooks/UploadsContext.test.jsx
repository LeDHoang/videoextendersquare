import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_CHECK_MS, UploadsBanner, UploadsProvider, useUploads } from './UploadsContext.jsx';

const mocks = vi.hoisted(() => ({ sendFile: vi.fn(), uploadResult: vi.fn(), get: vi.fn() }));
vi.mock('../api/sendFile.js', () => ({
  sendFile: (...args) => mocks.sendFile(...args),
  uploadResult: (...args) => mocks.uploadResult(...args),
}));
vi.mock('../api/client.js', () => ({ api: { get: (...args) => mocks.get(...args) } }));
vi.mock('./AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 1 } }) }));

// GET /api/uploads/mine: nothing running unless a test says so.
const mine = (over = {}) => ({ items: [], stages: [], processing: [], ...over });
const working = (jobId, filename) => ({ job_id: jobId, kind: 'video', role: 'square', source_stage_id: jobId, filename, status: 'working', created_at: '2026-12-21T00:00:00Z', updated_at: '2026-12-21T00:00:00Z' });

// The upload's request, held open until the test lets it finish.
let progress;
let kept;
let finish;
// Node's own `localStorage` shadows jsdom's, so the tests bring one.
function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
  };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', memoryStorage());
  URL.createObjectURL = vi.fn(() => 'blob:x');
  mocks.get.mockResolvedValue(mine());
  mocks.sendFile.mockImplementation((_path, _files, _kind, onProgress, onKept) => new Promise((resolve) => {
    progress = onProgress;
    kept = onKept;
    finish = () => resolve({ stage_id: 'st1', width: 640, height: 360 });
  }));
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

let navigate;
function Picker() {
  const { addFiles } = useUploads();
  navigate = useNavigate();
  return <button type="button" onClick={() => addFiles([new File(['x'], 'clip.mp4', { type: 'video/mp4' })], {})}>pick</button>;
}
function Library() {
  const { library } = useUploads();
  return <ul>{library.items.map((item) => <li key={item.id}>{item.name}</li>)}</ul>;
}
function renderApp(at = '/upload') {
  render(
    <MemoryRouter initialEntries={[at]}>
      <UploadsProvider>
        <UploadsBanner />
        <Routes>
          <Route path="/upload" element={<Picker />} />
          <Route path="/reels" element={<Library />} />
        </Routes>
      </UploadsProvider>
    </MemoryRouter>,
  );
}

describe('uploads above the pages', () => {
  it('keeps uploading after the Upload page is left, and adds the file when done', async () => {
    renderApp();
    act(() => screen.getByText('pick').click());
    await act(async () => {});
    act(() => navigate('/reels'));
    act(() => progress(0.4));
    expect(screen.getByRole('status').textContent).toContain('Uploading 1 file');
    expect(screen.getByRole('progressbar', { name: 'Uploading 1 file' }).getAttribute('aria-valuenow')).toBe('40');
    expect(screen.getByRole('link', { name: 'View uploads' }).getAttribute('href')).toBe('/upload');
    await act(async () => finish());
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('clip.mp4')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('sx.upload.items')).map((item) => item.id)).toEqual(['st1']);
  });

  it('shows no banner on the Upload page itself', async () => {
    renderApp();
    act(() => screen.getByText('pick').click());
    await act(async () => {});
    expect(screen.queryByRole('status')).toBeNull();
    await act(async () => finish());
  });

  it('asks before the page is left while a file is on its way', async () => {
    renderApp();
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    act(() => screen.getByText('pick').click());
    await act(async () => {});
    expect(leave()).toBe(true);
    await act(async () => finish());
    expect(leave()).toBe(false);
  });

  it('picks up, after a reload, an upload the server is still reading', async () => {
    let done;
    mocks.get.mockResolvedValue(mine({ processing: [{ stage_id: 'st9', filename: 'rooftop.mp4', done: false }] }));
    mocks.uploadResult.mockImplementation(() => new Promise((resolve) => { done = () => resolve({ stage_id: 'st9', filename: 'rooftop.mp4', width: 640, height: 360 }); }));
    renderApp('/reels');
    await act(async () => {});
    expect(mocks.uploadResult).toHaveBeenCalledWith('/api/video/upload', 'st9');
    expect(screen.getByRole('status').textContent).toContain('Processing 1 file');
    expect(screen.getByRole('status').textContent).toContain('rooftop.mp4');
    await act(async () => done());
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByText('rooftop.mp4')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem('sx.upload.items'))[0]).toMatchObject({ id: 'st9', name: 'rooftop.mp4' });
  });

  it('does not add again an upload this device already has', async () => {
    localStorage.setItem('sx.upload.items', JSON.stringify([{ id: 'st9', kind: 'video', name: 'rooftop.mp4', addedAt: 1 }]));
    mocks.get.mockResolvedValue(mine({ processing: [{ stage_id: 'st9', filename: 'rooftop.mp4', done: true }], stages: [{ stage_id: 'st9', kind: 'video', staged_at: '2026-12-21T00:00:00Z' }] }));
    renderApp('/reels');
    await act(async () => {});
    expect(mocks.uploadResult).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows running jobs on other pages until the server says they ended', async () => {
    vi.useFakeTimers();
    try {
      mocks.get.mockResolvedValue(mine({ items: [working('j1', 'beach.mp4')] }));
      renderApp('/reels');
      await act(async () => {});
      expect(screen.getByRole('status').textContent).toContain('Making 1 file');
      expect(screen.getByRole('status').textContent).toContain('beach.mp4');
      mocks.get.mockResolvedValue(mine({ items: [{ ...working('j1', 'beach.mp4'), status: 'ready' }] }));
      await act(async () => { vi.advanceTimersByTime(JOB_CHECK_MS); });
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops asking before a reload once the server keeps the work, not when the bytes are sent', async () => {
    renderApp();
    const leave = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    act(() => screen.getByText('pick').click());
    await act(async () => {});
    act(() => progress(1));
    act(() => navigate('/reels'));
    expect(leave()).toBe(true);
    expect(screen.getByRole('status').textContent).toContain('Keep this tab open');
    act(() => kept());
    expect(leave()).toBe(false);
    expect(screen.getByRole('status').textContent).toContain('It keeps going if you browse or reload.');
    await act(async () => finish());
  });

  it('shows each stage on its own line when files are at different stages', async () => {
    let done;
    mocks.get.mockResolvedValue(mine({
      processing: [{ stage_id: 'st9', filename: 'rooftop.mp4', done: false }],
      items: [working('j1', 'beach.mp4')],
    }));
    mocks.uploadResult.mockImplementation(() => new Promise((resolve) => { done = () => resolve({ stage_id: 'st9', width: 640, height: 360 }); }));
    renderApp();
    await act(async () => {});
    act(() => screen.getByText('pick').click());
    await act(async () => {});
    act(() => navigate('/reels'));
    act(() => progress(0.25));
    const bars = screen.getAllByRole('progressbar');
    expect(bars.map((bar) => bar.getAttribute('aria-label'))).toEqual(['Uploading 1 file', 'Processing 1 file…', 'Making 1 file…']);
    expect(bars.map((bar) => bar.getAttribute('aria-valuenow'))).toEqual(['25', null, null]);
    expect(bars.map((bar) => bar.parentElement.textContent)).toEqual(['Uploading 1 fileclip.mp425%', 'Processing 1 file…rooftop.mp4', 'Making 1 file…beach.mp4']);
    // One file still sending: the tab must stay open.
    expect(screen.getByRole('status').textContent).toContain('Keep this tab open');
    await act(async () => done());
    expect(screen.getAllByRole('progressbar')).toHaveLength(2);
    await act(async () => finish());
  });
});
