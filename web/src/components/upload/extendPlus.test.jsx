import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { UploadsProvider } from '../../hooks/UploadsContext.jsx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import UploadPage from '../../pages/UploadPage.jsx';
import JobWatcher from './JobWatcher.jsx';
import { CancelJobButton } from '../ui/JobRunner.jsx';
import { stereoCandidate } from '../../utils/mediaFormat.js';

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  form: vi.fn(),
  post: vi.fn(),
  get: vi.fn(),
  quote: vi.fn(),
  estimate: vi.fn(),
  refresh: vi.fn(),
  features: {},
  wallet: null,
  job: null,
}));

vi.mock('../../api/client.js', () => ({
  api: {
    upload: (...args) => mocks.upload(...args),
    // A video's upload goes as a form (it asks for its reply at once, sendFile.js): the upload mock answers it.
    form: (path, fd, method, options) => (path === '/api/video/upload' ? mocks.upload(path, fd.get('file'), 'file', options) : mocks.form(path, fd, method, options)),
    post: (...args) => mocks.post(...args),
    get: (...args) => mocks.get(...args),
  },
}));
vi.mock('../../hooks/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 'u1', username: 'maker' } }) }));
vi.mock('../../hooks/WalletContext.jsx', () => ({ useWallet: () => mocks.wallet }));
vi.mock('../../hooks/HealthContext.jsx', () => ({ useHealthContext: () => ({ probes: { ffmpeg: { ok: true }, ffprobe: { ok: true }, encoder: { ok: true }, cas: { ok: true } } }) }));
vi.mock('../../hooks/ConfigContext.jsx', () => ({ useConfigContext: () => ({ config: { models: {}, features: mocks.features } }) }));

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    clear: () => { data.clear(); },
  };
}

const meta = (name, width, height, extra = {}) => ({
  stage_id: `st-${name}`,
  filename: name,
  width,
  height,
  orientation: width > height ? 'LANDSCAPE' : 'PORTRAIT',
  size_bytes: 1024 * 1024,
  padding: { top: 0, bottom: 0, left: 0, right: 0 },
  stereo: { candidate: stereoCandidate(width, height) || null, detected: false, method: null, score: null },
  duration: 12.5,
  ...extra,
});
const META = {
  'clip.mp4': meta('clip.mp4', 1080, 1350),
  'wide.mp4': meta('wide.mp4', 1280, 720),
  'pano.mp4': meta('pano.mp4', 2048, 1024, { projection: { projection: 'equirect360', method: 'metadata' } }),
  'sbs.mp4': meta('sbs.mp4', 3840, 1920, { stereo: { candidate: 'sbs', detected: true, method: 'content', score: 0.91 } }),
};

const MODE_NAME = 'Extend+ 4K 180°';
const fileOf = (name) => new File(['x'], name, { type: 'video/mp4' });
let view;
function renderPage() {
  view = render(
    <MemoryRouter initialEntries={['/upload']}>
      <UploadsProvider>
        <UploadPage />
      </UploadsProvider>
    </MemoryRouter>,
  );
}
const pick = (names) => fireEvent.change(view.container.querySelector('.sx-media-add input'), { target: { files: names.map(fileOf) } });
const modeRadio = () => screen.queryByRole('radio', { name: MODE_NAME });
const makeButton = () => screen.getByRole('button', { name: /^(Make|Retry quote & make) 4K 180°/ });
const PATH = '/api/extend-plus/jobs/ep-1';

beforeEach(() => {
  mocks.features = { extend_plus: true };
  mocks.wallet = {
    wallet: { available_credits: 1000 },
    catalog: { credits_enabled: true },
    catalogStatus: 'ready',
    falKey: { configured: false },
    refresh: mocks.refresh,
    quote: mocks.quote,
    estimate: mocks.estimate,
  };
  mocks.job = { job_id: 'ep-1', status: 'queued', phase: null, progress: 0, queue_position: 2, eta_s: 900, error_code: null, message: null };
  mocks.upload.mockImplementation(async (_path, file) => ({ ...META[file.name] }));
  mocks.quote.mockImplementation(async (_kind, stageId) => ({ stage_id: stageId, quote_id: `q-${stageId}`, credits: 100, provider_cost_usd: 0.74 }));
  mocks.get.mockImplementation(async (path) => {
    if (path === PATH) return mocks.job;
    return path === '/api/uploads/mine' ? { items: [], stages: [], retention: { stage_seconds: 21600, result_seconds: 2592000 } } : { inputs: [] };
  });
  mocks.refresh.mockResolvedValue(undefined);
  vi.stubGlobal('localStorage', memoryStorage());
  globalThis.URL.createObjectURL = vi.fn((file) => `blob:${file.name}`);
  globalThis.URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('Extend+ on the Upload page', () => {
  it('hides_extend_plus_without_flag', async () => {
    mocks.features = {};
    renderPage();
    pick(['clip.mp4']);
    await screen.findByRole('radiogroup', { name: 'Video Pipeline Mode' });
    expect(modeRadio()).toBeNull();
  });

  it('hides_extend_plus_for_spherical', async () => {
    renderPage();
    pick(['pano.mp4']);
    await screen.findByRole('radiogroup', { name: 'Video Pipeline Mode' });
    expect(modeRadio()).toBeNull();
    cleanup();
    renderPage();
    pick(['sbs.mp4']);
    await screen.findByRole('radiogroup', { name: 'Video Pipeline Mode' });
    expect(modeRadio()).toBeNull();
  });

  it('quotes_with_kind_extend_plus', async () => {
    renderPage();
    pick(['clip.mp4']);
    await waitFor(() => expect(modeRadio()).not.toBeNull());
    fireEvent.click(modeRadio());
    await waitFor(() => expect(mocks.quote).toHaveBeenCalledWith('extend_plus', 'st-clip.mp4', { trim_start: 0, trim_duration: 12.5 }, expect.anything()));
    expect(await screen.findByText(/about 8–12 min once it starts/)).toBeInTheDocument();
    // Credits only: no BYOK choice.
    expect(screen.queryByRole('radiogroup', { name: 'Cloud payment source' })).toBeNull();
  });

  it('submit_posts_extend_plus_jobs', async () => {
    mocks.post.mockResolvedValue({ job_id: 'ep-1' });
    renderPage();
    pick(['clip.mp4']);
    await waitFor(() => expect(modeRadio()).not.toBeNull());
    fireEvent.click(modeRadio());
    await waitFor(() => expect(mocks.quote).toHaveBeenCalled());
    await waitFor(() => expect(makeButton()).not.toBeDisabled());
    fireEvent.click(makeButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post).toHaveBeenCalledWith('/api/extend-plus/jobs', {
      stage_id: 'st-clip.mp4', quote_id: 'q-st-clip.mp4', trim_start: 0, trim_duration: 12.5,
    });
    expect(mocks.form).not.toHaveBeenCalled();
    // shows_queue_position_text: the polled job is drawn in the dialog.
    await waitFor(() => expect(document.body.textContent).toContain('In queue · #2 · about 15 min'));
    expect(screen.getByRole('button', { name: /CANCEL JOB/ })).toBeInTheDocument();
    mocks.job = { ...mocks.job, status: 'finalizing', queue_position: null };
    await waitFor(() => expect(document.body.textContent).toContain('Saving 4K'), { timeout: 7000 });
    expect(screen.queryByRole('button', { name: /CANCEL JOB/ })).toBeNull();
  }, 15000);

  it('submits a clip already in a target shape', async () => {
    // A 16:9 clip "already matches" a Fill shape; Extend+ still has work to do.
    mocks.post.mockResolvedValue({ job_id: 'ep-1' });
    renderPage();
    pick(['wide.mp4']);
    await waitFor(() => expect(modeRadio()).not.toBeNull());
    fireEvent.click(modeRadio());
    await waitFor(() => expect(mocks.quote).toHaveBeenCalled());
    await waitFor(() => expect(makeButton()).not.toBeDisabled());
    fireEvent.click(makeButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/extend-plus/jobs', expect.objectContaining({ stage_id: 'st-wide.mp4' })));
  });

  it('keeps Extend+ after the dialog closes and makes the clip from the page', async () => {
    // Regression: closing the dialog put the mode back to Extend, and a 16:9 clip went
    // back to the ready shelf, so the page made or priced it as a Fill.
    mocks.post.mockResolvedValue({ job_id: 'ep-1' });
    renderPage();
    pick(['wide.mp4']);
    await waitFor(() => expect(modeRadio()).not.toBeNull());
    fireEvent.click(modeRadio());
    await waitFor(() => expect(mocks.quote).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(makeButton()).not.toBeDisabled());
    expect(screen.getByRole('button', { name: 'Open wide.mp4' }).closest('li')).toHaveClass('sx-needs');
    fireEvent.click(makeButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/extend-plus/jobs', expect.objectContaining({ stage_id: 'st-wide.mp4' })));
    expect(mocks.form).not.toHaveBeenCalled();
  });

  it('maps_busy_error', async () => {
    mocks.post.mockRejectedValue(Object.assign(new Error('busy'), { status: 429, code: 'EXTEND_PLUS_BUSY' }));
    renderPage();
    pick(['clip.mp4']);
    await waitFor(() => expect(modeRadio()).not.toBeNull());
    fireEvent.click(modeRadio());
    await waitFor(() => expect(makeButton()).not.toBeDisabled());
    fireEvent.click(makeButton());
    expect(await screen.findByText('Extend+ is busy. Try again in a few minutes.')).toBeInTheDocument();
  });
});

describe('A clip already in a fill shape', () => {
  it('shows a submit error in the file dialog', async () => {
    mocks.post.mockRejectedValue(Object.assign(new Error('cap'), { status: 429, code: 'DAILY_SPEND_CAP' }));
    renderPage();
    pick(['wide.mp4']);
    await waitFor(() => expect(modeRadio()).not.toBeNull());
    fireEvent.click(screen.getByRole('radio', { name: 'Extend' }));
    fireEvent.click(modeRadio());
    await waitFor(() => expect(makeButton()).not.toBeDisabled());
    fireEvent.click(makeButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("You reached today's ECHO Credits limit. Try again tomorrow or use My Fal Key.")).toBeInTheDocument();
  });

  it('a ready Extend+ result plays its 4K master, downloads as 4K and is redone from the flat clip', async () => {
    const hevc6 = vi.spyOn(HTMLMediaElement.prototype, 'canPlayType').mockImplementation((type) => (type.includes('L180') ? 'probably' : ''));
    const ext = {
      job_id: 'ep-1', kind: 'video', role: 'ext180', source_stage_id: 'st-wide.mp4', source_job_id: null, filename: 'wide.mp4',
      status: 'ready', kept: true, post_id: null, stereo_layout: null, projection: 'equirect180',
      created_at: new Date().toISOString(), updated_at: new Date().toISOString(), expires_at: null,
      download_url: '/api/video/jobs/ep-1/download', media_url: 'https://media.test/ep-1/preview.mp4',
      thumb_url: 'https://media.test/ep-1/poster.jpg', master_url: 'https://media.test/ep-1/master.mp4',
    };
    let rows = [];
    mocks.get.mockImplementation(async (path) => {
      if (path === PATH) return mocks.job;
      if (path === '/api/uploads/mine') {
        return { items: rows, stages: [{ stage_id: 'st-wide.mp4', kind: 'video', filename: 'wide.mp4', staged_at: new Date().toISOString() }], retention: { stage_seconds: 21600, result_seconds: 2592000 } };
      }
      return { inputs: [] };
    });
    mocks.post.mockResolvedValue({ job_id: 'ep-1' });
    renderPage();
    pick(['wide.mp4']);
    await waitFor(() => expect(modeRadio()).not.toBeNull());
    fireEvent.click(modeRadio());
    await waitFor(() => expect(makeButton()).not.toBeDisabled());
    fireEvent.click(makeButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    rows = [ext];
    mocks.job = { ...mocks.job, status: 'complete', progress: 1, queue_position: null };
    const download = await screen.findByRole('link', { name: 'Download the 4K file' }, { timeout: 7000 });
    expect(download.getAttribute('href')).toBe('/api/video/jobs/ep-1/download');
    expect((await screen.findByLabelText('Rendered video for wide.mp4')).getAttribute('src')).toBe('https://media.test/ep-1/master.mp4');
    // Make again works on the flat upload: every mode is offered, not Original alone.
    fireEvent.click(screen.getByRole('button', { name: 'Make again' }));
    await waitFor(() => expect(modeRadio()).not.toBeNull());
    expect(screen.getByRole('radio', { name: 'Extend' })).toBeInTheDocument();
    hevc6.mockRestore();
  }, 15000);
});

describe('Extend+ job controls', () => {
  it('cancels on the Extend+ route', async () => {
    mocks.post.mockResolvedValue({});
    render(<CancelJobButton jobId="ep-1" kind="extend_plus" />);
    fireEvent.click(screen.getByRole('button', { name: /CANCEL JOB/ }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/extend-plus/jobs/ep-1/cancel'));
  });

  it('shows the failed copy on the page when the job fails', async () => {
    mocks.post.mockResolvedValue({ job_id: 'ep-1' });
    renderPage();
    pick(['clip.mp4']);
    await waitFor(() => expect(modeRadio()).not.toBeNull());
    fireEvent.click(modeRadio());
    await waitFor(() => expect(makeButton()).not.toBeDisabled());
    fireEvent.click(makeButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    mocks.job = { ...mocks.job, status: 'failed', error_code: 'GPU_OOM' };
    expect((await screen.findAllByText('Extend+ could not finish this clip. Your credits were returned.', {}, { timeout: 7000 })).length).toBeGreaterThan(0);
  }, 15000);
});

describe('JobWatcher for Extend+', () => {
  const setup = () => {
    const calls = { progress: [], done: [], settled: [] };
    render(
      <JobWatcher
        jobId="ep-1"
        kind="extend_plus"
        onProgress={(job) => calls.progress.push(job)}
        onDone={(result) => calls.done.push(result)}
        onSettled={(job) => calls.settled.push(job)}
      />,
    );
    return calls;
  };

  it('watcher_polls_and_settles', async () => {
    vi.useFakeTimers();
    const calls = setup();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(mocks.get).toHaveBeenCalledWith(PATH);
    expect(calls.settled).toHaveLength(0);
    mocks.job = { ...mocks.job, status: 'running', queue_position: null };
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(calls.progress.at(-1).phase).toBe('Generating 180°');
    mocks.job = { ...mocks.job, status: 'complete', progress: 1 };
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(calls.done).toHaveLength(1);
    expect(calls.settled.map((job) => job.status)).toEqual(['complete']);
    const polls = mocks.get.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
    expect(mocks.get.mock.calls.length).toBe(polls);
  });

  it('settles a failed job once, with plain copy and no result', async () => {
    vi.useFakeTimers();
    mocks.job = { ...mocks.job, status: 'failed', error_code: 'GPU_OOM' };
    const calls = setup();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(calls.done).toHaveLength(0);
    expect(calls.settled.map((job) => job.status)).toEqual(['failed']);
    expect(calls.settled[0].message).toBe('Extend+ could not finish this clip. Your credits were returned.');
  });

  it('settles a job the server no longer knows (404 three times) as lost, and stops polling', async () => {
    vi.useFakeTimers();
    const gone = Object.assign(new Error('Not found'), { status: 404 });
    mocks.get.mockImplementation(async (path) => { if (path === PATH) throw gone; return {}; });
    const calls = setup();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(calls.settled).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(calls.settled).toHaveLength(1);
    expect(calls.settled[0]).toMatchObject({ status: 'failed', lost: true, message: 'ECHO lost track of this job. Make it again.' });
    const polls = mocks.get.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
    expect(mocks.get.mock.calls.length).toBe(polls);
  });

  it('keeps polling through server errors: only a 404 means lost', async () => {
    vi.useFakeTimers();
    mocks.get.mockImplementation(async (path) => {
      if (path === PATH) throw Object.assign(new Error('Bad Gateway'), { status: 502 });
      return {};
    });
    const calls = setup();
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(calls.settled).toHaveLength(0);
  });

  it('shows_queue_position_text', async () => {
    vi.useFakeTimers();
    const calls = setup();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(calls.progress.at(-1).phase).toBe('In queue · #2 · about 15 min');
    for (const [status, text] of [['preparing', 'Starting GPU'], ['submitting', 'Starting GPU'], ['submitted', 'Starting GPU'], ['running', 'Generating 180°'], ['finalizing', 'Saving 4K']]) {
      mocks.job = { ...mocks.job, status };
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(calls.progress.at(-1).phase).toBe(text);
    }
  });

  it('shows_the_running_workers_stage_and_progress', async () => {
    vi.useFakeTimers();
    const calls = setup();
    for (const [phase, text, progress] of [['starting', 'Starting GPU', 0], ['downloading', 'Getting your clip', 0.02], ['generating', 'Generating 180°', 0.43], ['encoding', 'Encoding 4K', 0.95], ['uploading', 'Saving 4K', 0.98]]) {
      mocks.job = { ...mocks.job, status: 'running', phase, progress };
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(calls.progress.at(-1).phase).toBe(text);
      expect(calls.progress.at(-1).progress).toBe(progress);
    }
  });
});
