import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UploadsBanner, UploadsProvider, useUploads } from './UploadsContext.jsx';

const mocks = vi.hoisted(() => ({ sendFile: vi.fn() }));
vi.mock('../api/sendFile.js', () => ({ sendFile: (...args) => mocks.sendFile(...args) }));
vi.mock('../api/client.js', () => ({ api: { get: vi.fn(async () => ({})) } }));

// The upload's request, held open until the test lets it finish.
let progress;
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
  mocks.sendFile.mockImplementation((_path, _files, _kind, onProgress) => new Promise((resolve) => {
    progress = onProgress;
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
function renderApp() {
  render(
    <MemoryRouter initialEntries={['/upload']}>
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
});
