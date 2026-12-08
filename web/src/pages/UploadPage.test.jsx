import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import UploadPage from './UploadPage.jsx';
import { stereoCandidate } from '../utils/mediaFormat.js';
import { appendProcessingParameters, imageBillingParameters, videoBillingParameters } from '../utils/cloudBilling.js';
import { IMG_PROMPT_DEFAULT, VID_NEG_DEFAULT, VID_PROMPT_DEFAULT } from '../components/upload/useExtendConfig.js';

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  form: vi.fn(),
  post: vi.fn(),
  get: vi.fn(),
  quote: vi.fn(),
  estimate: vi.fn(),
  refresh: vi.fn(),
  probes: {},
  models: {},
  features: {},
  wallet: null,
}));

vi.mock('../api/client.js', () => ({
  api: {
    upload: (...args) => mocks.upload(...args),
    form: (...args) => mocks.form(...args),
    post: (...args) => mocks.post(...args),
    get: (...args) => mocks.get(...args),
  },
}));
vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 'u1', username: 'maker' } }) }));
vi.mock('../hooks/WalletContext.jsx', () => ({ useWallet: () => mocks.wallet }));
vi.mock('../hooks/HealthContext.jsx', () => ({ useHealthContext: () => ({ probes: mocks.probes }) }));
vi.mock('../hooks/ConfigContext.jsx', () => ({ useConfigContext: () => ({ config: { models: mocks.models, features: mocks.features } }) }));
// The job watcher is replaced by a button that completes the job. MAKE 3D
// jobs (job-3d…) finish with a side-by-side result, as the server's do.
vi.mock('../components/ui/JobRunner.jsx', () => ({ default: () => null, CancelJobButton: () => null }));
vi.mock('../components/upload/JobWatcher.jsx', () => ({
  default: ({ jobId, onDone, onSettled }) => (
    <button
      type="button"
      onClick={() => {
        if (jobId.includes('-fail')) {
          onSettled?.({ status: 'failed' });
          return;
        }
        onDone?.({
          download_url: `/api/jobs/${jobId}/download`,
          preview_url: null,
          ...(jobId.startsWith('job-3d') ? { stereo_layout: 'sbs' } : {}),
          // An upscale of a 3D upload keeps its layout (job-up-tb…).
          ...(jobId.startsWith('job-up-tb') ? { stereo_layout: 'tb', upscaled: true } : {}),
        });
        onSettled?.({ status: 'complete' });
      }}
    >
      FINISH {jobId}
    </button>
  ),
}));

// Node's own `localStorage` shadows jsdom's and is unusable without a flag, so give tests a real one.
function memoryStorage() {
  const data = new Map();
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
    clear: () => { data.clear(); },
  };
}

const OK = { ok: true };
const ALL_PROBES = { ffmpeg: OK, ffprobe: OK, encoder: OK, cas: OK, vapoursynth: OK, ffms2: OK, znedi3: OK };

const MODELS = {
  outpaint_vid: 'fal-ai/ltx-2.3-quality/outpaint',
  upscale_vid: 'fal-ai/bytedance-upscaler/upscale/video',
  outpaint_img: 'fal-ai/image-apps-v2/outpaint',
  upscale_img: 'fal-ai/clarity-upscaler',
  video_outpaint_catalog: [
    { label: 'LTX 2.3 Quality', model: 'fal-ai/ltx-2.3-quality/outpaint', is_custom: false, credit_enabled: true },
    { label: 'LTX 2.3 Quality + LoRA', model: 'fal-ai/ltx-2.3-quality/outpaint/lora', is_custom: false, credit_enabled: true },
    { label: 'Luma Ray 3.2 Reframe', model: 'luma/agent/ray/v3.2/reframe', is_custom: false, credit_enabled: true, max_source_seconds: 10 },
    { label: 'MiniMax H3 Max Reframe', model: 'minimax/h3-max/reframe-video', is_custom: false, credit_enabled: true, credit_max_seconds: 10, resolution_rates: { '480p': '0.05', '768p': '0.08', '1080p': '0.16' } },
    { label: 'LTX 2.5 Reframe', model: 'lightricks/ltx-2.5/reframe', is_custom: false, credit_enabled: true, resolution_rates: { '720p': '0.10', '1080p': '0.20' } },
  ],
  video_upscale_catalog: [
    { label: 'Bytedance Upscaler', model: 'fal-ai/bytedance-upscaler/upscale/video', is_custom: false, credit_enabled: true },
    { label: 'SeedVR2 Video', model: 'fal-ai/seedvr/upscale/video', is_custom: false, credit_enabled: true },
  ],
  image_upscale_catalog: [
    { label: 'Clarity Upscaler', model: 'fal-ai/clarity-upscaler', is_custom: false, credit_enabled: true },
    { label: 'CCSR', model: 'fal-ai/ccsr', is_custom: false, credit_enabled: false },
    { label: 'AuraSR', model: 'fal-ai/aura-sr', is_custom: false, credit_enabled: false },
    { label: 'ESRGAN', model: 'fal-ai/esrgan', is_custom: false, credit_enabled: false },
  ],
  image_outpaint_catalog: [
    { label: 'Image Apps Outpaint', model: 'fal-ai/image-apps-v2/outpaint', is_custom: false, credit_enabled: true },
  ],
};

const meta = (name, width, height, extra = {}) => {
  const diffX = Math.max(0, height - width);
  const diffY = Math.max(0, width - height);
  return {
    stage_id: `st-${name}`,
    filename: name,
    width,
    height,
    orientation: width > height ? 'LANDSCAPE' : height > width ? 'PORTRAIT' : 'SQUARE',
    size_bytes: 1024 * 1024,
    padding: { top: Math.floor(diffY / 2), bottom: diffY - Math.floor(diffY / 2), left: Math.floor(diffX / 2), right: diffX - Math.floor(diffX / 2) },
    // Stage responses always carry the detection block; the halves are only compared for a 2:1 / 1:2 frame.
    stereo: { candidate: stereoCandidate(width, height) || null, detected: false, method: null, score: null },
    ...extra,
  };
};

const META = {
  'portrait.mp4': meta('portrait.mp4', 1080, 1350, { duration: 12.5 }),
  'long.mp4': meta('long.mp4', 1080, 1350, { duration: 40 }),
  'square.mp4': meta('square.mp4', 480, 480, { duration: 2 }),
  'wide.png': meta('wide.png', 1500, 1200),
  'square.png': meta('square.png', 512, 512),
  'sbs.mp4': meta('sbs.mp4', 3840, 1920, { duration: 4, stereo: { candidate: 'sbs', detected: true, method: 'content', score: 0.91 } }),
  'tb.png': meta('tb.png', 1024, 2048, { stereo: { candidate: 'tb', detected: true, method: 'metadata', score: null } }),
  'half-sbs.mp4': meta('half-sbs.mp4', 1920, 1080, { duration: 4, stereo: { candidate: 'sbs', detected: true, method: 'metadata', score: null } }),
  'screen21.mp4': meta('screen21.mp4', 2160, 1080, { duration: 3, stereo: { candidate: 'sbs', detected: false, method: null, score: 0.12 } }),
  'eyes1.png': meta('eyes1.png', 800, 400, { stereo: { candidate: 'sbs', detected: true, method: 'content', score: 0.9 } }),
  'eyes2.png': meta('eyes2.png', 800, 400, { stereo: { candidate: 'sbs', detected: true, method: 'content', score: 0.88 } }),
  'a.png': meta('a.png', 400, 400),
  'b.png': meta('b.png', 400, 400),
  'c.png': meta('c.png', 400, 400),
  'hd.png': meta('hd.png', 1920, 1080),
  'pair.mpo': meta('pair.mpo', 2560, 960, { stereo: { candidate: 'sbs', detected: true, method: 'metadata', score: null }, preview_url: '/api/image/staged/st-pair.mpo' }),
  'cinema.png': meta('cinema.png', 2100, 1200),
  'phone.png': meta('phone.png', 1200, 2100),
  'pair.png': meta('pair.png', 2304, 2048),
  'tiny.png': meta('tiny.png', 100, 100),
  'tall.png': meta('tall.png', 1200, 1500),
  'pano.mp4': meta('pano.mp4', 2048, 1024, {
    duration: 4,
    stereo: { candidate: 'sbs', detected: false, method: null, score: 0.1 },
    projection: { projection: 'equirect360', method: 'metadata' },
  }),
  'pano-tb.mp4': meta('pano-tb.mp4', 4096, 4096, { duration: 4, projection: { projection: 'equirect360', method: 'metadata' } }),
  'pano-sbs.mp4': meta('pano-sbs.mp4', 4096, 1024, { duration: 4, projection: { projection: 'equirect360', method: 'metadata' } }),
  'portrait180.mp4': meta('portrait180.mp4', 1080, 1920, { duration: 4 }),
  'q360.mp4': meta('q360.mp4', 3840, 7680, { duration: 4, fisheye: true, stereo: { candidate: 'tb', detected: true, method: 'content', score: 0.9 } }),
  'circle.jpg': meta('circle.jpg', 3000, 2000, { fisheye: true }),
  // A Canon R5 dual-fisheye still (3:2, circles in tall halves) and a 3D 360° still without metadata.
  'canon.jpg': meta('canon.jpg', 8192, 5464, { fisheye: true, stereo: { candidate: 'sbs', detected: true, method: 'fisheye', score: 0.73 } }),
  'walrus.jpg': meta('walrus.jpg', 4096, 4096, { stereo: { candidate: 'tb', detected: true, method: 'content', score: 0.9 }, projection: { projection: 'equirect360', method: 'content' } }),
  'circle.mp4': meta('circle.mp4', 1920, 1080, { duration: 4, fisheye: true }),
  'b2b.jpg': meta('b2b.jpg', 6080, 3040, { fisheye360: true, stereo: { candidate: 'sbs', detected: false, method: null, score: 0.6 } }),
  'b2b.mp4': meta('b2b.mp4', 5760, 2880, { duration: 4, fisheye360: true, stereo: { candidate: 'sbs', detected: false, method: null, score: 0.6 } }),
  'rl.mp4': meta('rl.mp4', 3840, 1920, { duration: 4, stereo: { candidate: 'sbs', detected: true, method: 'metadata', score: null }, geometry: { eye_order: 'rl' } }),
};

const fileOf = (name) => new File(['x'], name, { type: name.endsWith('.mp4') ? 'video/mp4' : 'image/png' });
const formObject = (fd) => Object.fromEntries([...fd.entries()]);
const expectedForm = (stageId, parameters, extra = {}) => ({
  stage_id: stageId,
  ...formObject(appendProcessingParameters(new FormData(), parameters)),
  ...extra,
});

let view;
function renderPage() {
  view = render(
    <MemoryRouter initialEntries={['/upload']}>
      <UploadPage />
    </MemoryRouter>,
  );
  return view;
}

async function pick(names) {
  const input = view.container.querySelector('.sx-media-add input');
  fireEvent.change(input, { target: { files: names.map(fileOf) } });
}

const radio = (group, name) => within(screen.getByRole('radiogroup', { name: group })).getByRole('radio', { name });
// The VR view picker: a VIEW row and a 3D row. 'FLAT SBS' names one pick in each.
const viewOpt = (name) => radio('VIEW', name);
const layoutOpt = (name) => radio('3D', name);
const pickView = (both) => {
  const [view, layout] = both.split(' ');
  fireEvent.click(viewOpt(view));
  fireEvent.click(layoutOpt(layout));
};
const isView = (both) => {
  const [view, layout] = both.split(' ');
  expect(viewOpt(view)).toHaveAttribute('aria-checked', 'true');
  expect(layoutOpt(layout)).toHaveAttribute('aria-checked', 'true');
};
const renderButton = () => screen.getByRole('button', { name: /^(Fill|Retry quote & fill)|^(Upscale|Retry quote & upscale)/ });
const postButton = () => screen.getByRole('button', { name: 'POST' });
const button = (name) => screen.getByRole('button', { name });
// Quality starts on No upscale; these flows check the Fast output and its size.
async function pickFast(size) {
  await waitFor(() => radio('Upscale Engine', 'Fast'));
  fireEvent.click(radio('Upscale Engine', 'Fast'));
  return screen.findByText(size);
}
const MINE = { items: [], stages: [], retention: { stage_seconds: 6 * 3600, result_seconds: 30 * 86400 } };

beforeEach(() => {
  mocks.probes = { ...ALL_PROBES };
  mocks.models = MODELS;
  mocks.features = {};
  mocks.wallet = {
    wallet: { available_credits: 1000 },
    catalog: { credits_enabled: true },
    catalogStatus: 'ready',
    falKey: { configured: true, hint: '••••abcd' },
    refresh: mocks.refresh,
    quote: mocks.quote,
    estimate: mocks.estimate,
  };
  mocks.upload.mockImplementation(async (_path, file) => ({ ...META[file.name] }));
  mocks.quote.mockImplementation(async (_kind, stageId) => ({ stage_id: stageId, quote_id: `q-${stageId}`, credits: 3, provider_cost_usd: 0.03 }));
  mocks.estimate.mockImplementation(async (_kind, stageId) => ({ stage_id: stageId, quote_id: null, estimate: true, credits: 7, provider_cost_usd: 0.05 }));
  mocks.mine = MINE;
  mocks.get.mockImplementation(async (path) => (path === '/api/uploads/mine' ? mocks.mine : { inputs: [] }));
  vi.stubGlobal('localStorage', memoryStorage());
  mocks.refresh.mockResolvedValue(undefined);
  globalThis.URL.createObjectURL = vi.fn((file) => `blob:${file.name}`);
  globalThis.URL.revokeObjectURL = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('UploadPage — video extender parity', () => {
  it('maps a portrait clip onto the square stage with its outpaint bands', async () => {
    renderPage();
    await pick(['portrait.mp4']);
    expect(await pickFast('1080×1350 ➔ 2048×2048')).toBeInTheDocument();
    expect(screen.queryByText('PAD: 135px [L/R]')).toBeNull();
    expect(screen.getAllByText('+135px OUTPAINT')).toHaveLength(2);
    // The stage stays uncluttered: no zone names, telemetry box or spec grid.
    expect(screen.queryByText(/GENERATIVE ZONE/)).toBeNull();
    expect(screen.queryByText(/BOUNDARIES/)).toBeNull();
    expect(screen.queryByRole('region', { name: 'Media Specifications' })).toBeNull();
    // 12.5s fits LTX's 15s, so the whole clip is made.
    expect(screen.queryByRole('slider', { name: 'Trim range' })).toBeNull();
    expect(screen.getByRole('group', { name: 'Stage playback' })).toBeInTheDocument();
    expect(document.querySelectorAll('.sx-studio-zone')).toHaveLength(2);
  });

  it('shows a trim range on the timeline only when a cloud job takes a long clip', async () => {
    renderPage();
    await pick(['long.mp4']);
    const range = () => screen.queryByRole('slider', { name: 'Trim range' });
    expect(await screen.findByText('MAX 15s')).toBeInTheDocument();
    expect(range()).toHaveAttribute('aria-valuetext', '00:00.00 to 00:15.00');
    expect(screen.getByRole('checkbox', { name: 'SOUND' })).toBeChecked();
    // Ray 3.2 takes 10s at most.
    fireEvent.click(radio('Outpaint Model', /Luma Ray 3\.2/));
    expect(screen.getByText('MAX 10s')).toBeInTheDocument();
    expect(range()).toHaveAttribute('aria-valuetext', '00:00.00 to 00:10.00');
    // Original with no upscale or a local upscale makes the whole clip.
    fireEvent.click(radio('Video Pipeline Mode', 'Original'));
    expect(range()).toBeNull();
    fireEvent.click(radio('Upscale Engine', 'Fast'));
    expect(range()).toBeNull();
    fireEvent.click(radio('Upscale Engine', 'Cloud AI'));
    expect(screen.getByText('MAX 15s')).toBeInTheDocument();
  });

  it('sends the part of a long clip picked on the timeline', async () => {
    const play = vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pause = vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    mocks.form.mockResolvedValue({ job_id: 'job-long' });
    renderPage();
    await pick(['long.mp4']);
    const range = await screen.findByRole('slider', { name: 'Trim range' });
    for (let i = 0; i < 4; i += 1) fireEvent.keyDown(range, { key: 'ArrowRight' });
    const end = screen.getByRole('slider', { name: 'Trim end' });
    fireEvent.keyDown(end, { key: 'ArrowLeft' });
    fireEvent.keyDown(end, { key: 'ArrowLeft' });
    // Never longer than the max: the end stops 15s after the start.
    fireEvent.keyDown(end, { key: 'ArrowRight' });
    fireEvent.keyDown(end, { key: 'ArrowRight' });
    fireEvent.keyDown(end, { key: 'ArrowRight' });
    expect(range).toHaveAttribute('aria-valuetext', '00:02.00 to 00:17.00');
    fireEvent.keyDown(end, { key: 'ArrowLeft' });
    // Moving the range plays it from its start.
    expect(play).toHaveBeenCalled();
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    const sent = formObject(mocks.form.mock.calls[0][1]);
    expect([sent.trim_enabled, sent.trim_start, sent.trim_duration]).toEqual(['true', '2', '14.5']);
    play.mockRestore();
    pause.mockRestore();
  });

  it('sends every video setting exactly as the Video page would', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-v1' });
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');

    fireEvent.click(radio('Outpaint Model', /LTX 2\.3 Quality \+ LoRA/));
    const addLora = () => fireEvent.click(screen.getByRole('button', { name: '+ ADD LoRA' }));
    addLora();
    addLora();
    expect(screen.queryByRole('button', { name: '+ ADD LoRA' })).toBeNull();
    fireEvent.change(screen.getByLabelText('LoRA #1 URL'), { target: { value: ' https://x.test/a.safetensors ' } });
    fireEvent.change(screen.getByLabelText('LoRA #3 URL'), { target: { value: 'https://x.test/c.safetensors' } });
    fireEvent.click(screen.getByRole('button', { name: 'REMOVE LoRA #2' }));
    fireEvent.change(screen.getAllByLabelText('SCALE')[1], { target: { value: '0.75' } });
    fireEvent.change(screen.getAllByLabelText('TRANSFORMER')[1], { target: { value: 'low' } });

    fireEvent.change(screen.getByLabelText('OUTPAINT EXTENSION PROMPT'), { target: { value: 'neon city' } });
    fireEvent.change(screen.getByLabelText('NEGATIVE PROMPT FILTER'), { target: { value: 'blur' } });
    fireEvent.change(screen.getByLabelText('GUIDANCE SCALE (CFG)'), { target: { value: '3.5' } });
    fireEvent.change(screen.getByLabelText('OUTPUT RESOLUTION TIER'), { target: { value: '1080p' } });
    fireEvent.click(screen.getByLabelText('Preserve Audio Track'));
    fireEvent.click(screen.getByLabelText('Enable Prompt Expansion (LLM Enrich)'));

    fireEvent.click(radio('Upscale Engine', 'Cloud AI'));
    fireEvent.click(radio('FAL Upscale Model', /SeedVR2 Video/));
    fireEvent.change(screen.getByLabelText('UPSCALE FACTOR'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('TARGET RESOLUTION TIER'), { target: { value: '2160p' } });
    fireEvent.change(screen.getByLabelText('CAS Sharpening level'), { target: { value: '0.8' } });

    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    const [path, fd] = mocks.form.mock.calls[0];
    expect(path).toBe('/api/video/process');
    expect(formObject(fd)).toEqual(expectedForm('st-portrait.mp4', videoBillingParameters({
      targetAspect: '1:1',
      prompt: 'neon city',
      upscaleOnly: false,
      falPicked: true,
      studioPicked: false,
      sharpening: 0.8,
      outpaintModel: 'fal-ai/ltx-2.3-quality/outpaint/lora',
      upscaleModel: 'fal-ai/seedvr/upscale/video',
      ltxResolution: '1080p',
      ltxAudio: false,
      ltxGuidance: 3.5,
      ltxPromptExpansion: true,
      ltxNegativePrompt: 'blur',
      ltxLoras: [
        { path: 'https://x.test/a.safetensors', scale: 1, transformer: 'both' },
        { path: 'https://x.test/c.safetensors', scale: 0.75, transformer: 'low' },
      ],
      seedvrFactor: 3,
      seedvrTarget: '2160p',
      bytedanceTargetRes: '2k',
      bytedanceTargetFps: '30fps',
      bytedanceTier: 'fast',
      bytedancePreset: 'general',
      bytedanceFidelity: 'medium',
      trimEnabled: false,
      trimStart: 0,
      trimDuration: 15,
      customOutpaintArgs: {},
      customUpscaleArgs: {},
    }), { payment_source: 'credits', quote_id: 'q-st-portrait.mp4' }));
    expect(await screen.findByRole('button', { name: 'FINISH job-v1' })).toBeInTheDocument();
  });

  it('exposes the Bytedance settings and keeps the default LTX / FAST payload', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-v2' });
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    fireEvent.click(radio('Upscale Engine', 'Cloud AI'));
    const group = screen.getByRole('group', { name: 'Bytedance upscaler settings' });
    fireEvent.change(within(group).getByLabelText('TARGET RESOLUTION'), { target: { value: '2k' } });
    fireEvent.change(within(group).getByLabelText('TARGET FPS'), { target: { value: '60fps' } });
    fireEvent.change(within(group).getByLabelText('QUALITY TIER'), { target: { value: 'pro' } });
    fireEvent.change(within(group).getByLabelText('SCENARIO PRESET'), { target: { value: 'old_film' } });
    fireEvent.change(within(group).getByLabelText('FIDELITY INTENSITY'), { target: { value: 'high' } });
    expect(screen.queryByRole('group', { name: 'Custom LoRA stack' })).toBeNull();
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toEqual(expectedForm('st-portrait.mp4', videoBillingParameters({
      targetAspect: '1:1',
      prompt: VID_PROMPT_DEFAULT,
      upscaleOnly: false,
      falPicked: true,
      studioPicked: false,
      sharpening: 0.5,
      outpaintModel: 'fal-ai/ltx-2.3-quality/outpaint',
      upscaleModel: 'fal-ai/bytedance-upscaler/upscale/video',
      ltxResolution: '720p',
      ltxAudio: true,
      ltxGuidance: 1,
      ltxPromptExpansion: false,
      ltxNegativePrompt: VID_NEG_DEFAULT,
      ltxLoras: [],
      seedvrFactor: 2,
      seedvrTarget: '1080p',
      bytedanceTargetRes: '2k',
      bytedanceTargetFps: '60fps',
      bytedanceTier: 'pro',
      bytedancePreset: 'old_film',
      bytedanceFidelity: 'high',
      trimEnabled: false,
      trimStart: 0,
      trimDuration: 15,
      customOutpaintArgs: {},
      customUpscaleArgs: {},
    }), { payment_source: 'credits', quote_id: 'q-st-portrait.mp4' }));
  });

  it('gates STUDIO when VapourSynth is missing and hides CAS for it', async () => {
    mocks.probes = { ...ALL_PROBES, vapoursynth: { ok: false } };
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    expect(screen.getByLabelText('CAS Sharpening level')).toBeInTheDocument();
    fireEvent.click(radio('Upscale Engine', 'Studio'));
    expect(screen.getByText('STUDIO ENGINE UNAVAILABLE')).toBeInTheDocument();
    expect(screen.getByText('STUDIO ENGINE NOT INSTALLED — PLEASE SWITCH TO FAST OR FAL AI')).toBeInTheDocument();
    expect(screen.queryByLabelText('CAS Sharpening level')).toBeNull();
    // Blocked with a reason: still focusable, and the reason is its description.
    expect(renderButton()).toHaveAttribute('aria-disabled', 'true');
    expect(renderButton()).not.toBeDisabled();
    expect(renderButton()).toHaveAccessibleDescription('STUDIO ENGINE NOT INSTALLED — PLEASE SWITCH TO FAST OR FAL AI');
  });

  it('names a missing tool without detail when production sends status only', async () => {
    mocks.probes = { ...ALL_PROBES, ffmpeg: { id: 'ffmpeg', label: 'ffmpeg', ok: false, severity: 'error' } };
    renderPage();
    await pick(['portrait.mp4']);
    const banner = await screen.findByRole('alert');
    expect(banner).toHaveTextContent('ffmpeg is not available on this server.');
    expect(banner).not.toHaveTextContent('undefined');
  });

  it('gates STUDIO when the ffms2 source plugin does not load', async () => {
    mocks.probes = { ...ALL_PROBES, ffms2: { ok: false } };
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    fireEvent.click(radio('Upscale Engine', 'Studio'));
    expect(screen.getByText('STUDIO ENGINE UNAVAILABLE')).toBeInTheDocument();
    expect(renderButton()).toHaveAttribute('aria-disabled', 'true');
  });

  it('disables CAS with a reason when the filter probe fails', async () => {
    mocks.probes = { ...ALL_PROBES, cas: { ok: false } };
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    expect(screen.getByLabelText('CAS Sharpening level')).toBeDisabled();
    expect(screen.getByText('CAS FILTER UNAVAILABLE — SHARPENING WILL BE SKIPPED')).toBeInTheDocument();
  });

  it('preselects a sidebar CUSTOM upscale endpoint and forces MY FAL KEY for it', async () => {
    mocks.models = {
      ...MODELS,
      upscale_vid: 'me/my-upscaler',
      video_upscale_catalog: [
        ...MODELS.video_upscale_catalog,
        { label: 'CUSTOM (my-upscaler)', model: 'me/my-upscaler', is_custom: true, credit_enabled: false },
      ],
    };
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    fireEvent.click(radio('Upscale Engine', 'Cloud AI'));
    expect(radio('FAL Upscale Model', /CUSTOM \(my-upscaler\)/)).toHaveAttribute('aria-checked', 'true');
    await waitFor(() => expect(radio('Cloud payment source', 'MY FAL KEY')).toHaveAttribute('aria-checked', 'true'));
    expect(screen.getByText('THE SELECTED CUSTOM / NON-DETERMINISTIC MODEL REQUIRES MY FAL KEY')).toBeInTheDocument();
  });

  it('hides options fal withdrew and falls back to the first one still offered', async () => {
    const withdrawn = (catalog, model, patch) => catalog.map((e) => (e.model === model ? { ...e, ...patch } : e));
    mocks.models = {
      ...MODELS,
      video_outpaint_catalog: withdrawn(MODELS.video_outpaint_catalog, 'fal-ai/ltx-2.3-quality/outpaint', { resolutions: { '480p': 480, '1080p': 1080 } }),
      video_upscale_catalog: withdrawn(MODELS.video_upscale_catalog, 'fal-ai/bytedance-upscaler/upscale/video', { base_rates_usd: { '1080p': '0.01', '4k': '0.04' } }),
    };
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    const values = (select) => within(select).getAllByRole('option').map((node) => node.value);
    const ltx = screen.getByLabelText('OUTPUT RESOLUTION TIER');
    expect(values(ltx)).toEqual(['1080p', '480p']);
    expect(ltx).toHaveValue('1080p');
    fireEvent.click(radio('Upscale Engine', 'Cloud AI'));
    const target = within(screen.getByRole('group', { name: 'Bytedance upscaler settings' })).getByLabelText('TARGET RESOLUTION');
    expect(values(target)).toEqual(['4k', '1080p']);
    expect(target).toHaveValue('4k');
  });
});

describe('UploadPage — H3 Max and LTX 2.5 reframe settings', () => {
  const settingsOf = (overrides) => videoBillingParameters({
    targetAspect: '1:1',
    prompt: VID_PROMPT_DEFAULT,
    upscaleOnly: false,
    falPicked: false,
    studioPicked: false,
    sharpening: 0.5,
    upscaleModel: 'fal-ai/bytedance-upscaler/upscale/video',
    ltxResolution: '720p',
    ltxAudio: true,
    ltxGuidance: 1,
    ltxPromptExpansion: false,
    ltxNegativePrompt: VID_NEG_DEFAULT,
    ltxLoras: [],
    seedvrFactor: 2,
    seedvrTarget: '1080p',
    bytedanceTargetRes: '2k',
    bytedanceTargetFps: '30fps',
    bytedanceTier: 'fast',
    bytedancePreset: 'general',
    bytedanceFidelity: 'medium',
    trimEnabled: false,
    trimStart: 0,
    trimDuration: 15,
    customOutpaintArgs: {},
    customUpscaleArgs: {},
    ...overrides,
  });

  it('sends the H3 Max resolution, seed and prompt', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-h3' });
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    fireEvent.click(radio('Outpaint Model', /MiniMax H3 Max Reframe/));
    const group = screen.getByRole('group', { name: 'MiniMax H3 Max settings' });
    const values = (select) => within(select).getAllByRole('option').map((node) => node.value);
    expect(values(within(group).getByLabelText('OUTPUT RESOLUTION'))).toEqual(['480p', '768p', '1080p']);
    expect(within(group).getByLabelText('OUTPUT RESOLUTION')).toHaveValue('768p');
    fireEvent.change(within(group).getByLabelText('OUTPUT RESOLUTION'), { target: { value: '1080p' } });
    fireEvent.change(within(group).getByLabelText('SEED (EMPTY = RANDOM)'), { target: { value: '4x2' } });
    expect(within(group).getByLabelText('SEED (EMPTY = RANDOM)')).toHaveValue('42');
    expect(screen.queryByLabelText('NEGATIVE PROMPT FILTER')).toBeNull();
    expect(screen.getByLabelText('OUTPAINT EXTENSION PROMPT')).toBeInTheDocument();
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toEqual(expectedForm('st-portrait.mp4', settingsOf({
      outpaintModel: 'minimax/h3-max/reframe-video',
      minimaxResolution: '1080p',
      minimaxSeed: '42',
      // Credits cover 10s of MiniMax, so the 12.5s clip is cut to its first 10s.
      trimEnabled: true,
      trimDuration: 10,
    }), { payment_source: 'credits', quote_id: 'q-st-portrait.mp4' }));
  });

  it('shows LTX 2.5 its own settings, not the LTX 2.3 ones, and no prompt', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-ltx25' });
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    fireEvent.click(radio('Outpaint Model', /LTX 2\.5 Reframe/));
    expect(screen.queryByLabelText('NEGATIVE PROMPT FILTER')).toBeNull();
    expect(screen.queryByLabelText('OUTPUT RESOLUTION TIER')).toBeNull();
    expect(screen.queryByLabelText('OUTPAINT EXTENSION PROMPT')).toBeNull();
    const group = screen.getByRole('group', { name: 'LTX 2.5 Reframe settings' });
    expect(within(group).getByLabelText('OUTPUT RESOLUTION')).toHaveValue('1080p');
    fireEvent.change(within(group).getByLabelText('OUTPUT RESOLUTION'), { target: { value: '720p' } });
    fireEvent.change(within(group).getByLabelText('KEEP SOURCE AT'), { target: { value: 'top_left' } });
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toEqual(expectedForm('st-portrait.mp4', settingsOf({
      outpaintModel: 'lightricks/ltx-2.5/reframe',
      ltx25Resolution: '720p',
      ltx25Anchor: 'top_left',
    }), { payment_source: 'credits', quote_id: 'q-st-portrait.mp4' }));
  });
});

describe('UploadPage — image extender parity', () => {
  it('offers only the image engines and switches to MY FAL KEY for non-credit models, then back', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-i1' });
    renderPage();
    await pick(['wide.png']);
    expect(await pickFast('1500×1200 ➔ 2048×2048')).toBeInTheDocument();
    expect(screen.queryByText('PAD: 150px [T/B]')).toBeNull();
    const engines = within(screen.getByRole('radiogroup', { name: 'Upscale Engine' })).getAllByRole('radio').map((node) => node.textContent.trim());
    expect(engines).toEqual(['No upscale', 'Fast', 'Cloud AI']);
    fireEvent.click(radio('Upscale Engine', 'Cloud AI'));
    fireEvent.click(radio('FAL Model', /CCSR/));
    await waitFor(() => expect(radio('Cloud payment source', 'MY FAL KEY')).toHaveAttribute('aria-checked', 'true'));
    // A credit-supported model switches the payment back.
    fireEvent.click(radio('FAL Model', /Clarity Upscaler/));
    await waitFor(() => expect(radio('Cloud payment source', 'ECHO CREDITS')).toHaveAttribute('aria-checked', 'true'));
    fireEvent.click(radio('FAL Model', /CCSR/));
    await waitFor(() => expect(radio('Cloud payment source', 'MY FAL KEY')).toHaveAttribute('aria-checked', 'true'));

    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    const [path, fd] = mocks.form.mock.calls[0];
    expect(path).toBe('/api/image/process');
    expect(formObject(fd)).toEqual(expectedForm('st-wide.png', imageBillingParameters({
      targetAspect: '1:1',
      prompt: IMG_PROMPT_DEFAULT,
      upscaleOnly: false,
      sharpening: 0.5,
      falPicked: true,
      upscaleModel: 'fal-ai/ccsr',
      outpaintModel: 'fal-ai/image-apps-v2/outpaint',
      customOutpaintArgs: {},
      customUpscaleArgs: {},
    }), { payment_source: 'byok' }));

  });

  it('keeps KEEP SHAPE + FAST local and upscales the file in its own shape', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-i2' });
    renderPage();
    await pick(['wide.png']);
    await pickFast('1500×1200 ➔ 2048×2048');
    fireEvent.click(radio('Pipeline Mode', 'Original'));
    expect(screen.getByText('1500×1200 ➔ 2560×2048')).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'Shape' })).toBeNull();
    expect(screen.getByText('LOCAL PROCESSING · NO CREDITS REQUIRED')).toBeInTheDocument();
    expect(screen.queryByLabelText('OUTPAINT EXTENSION PROMPT')).toBeNull();
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toEqual(expectedForm('st-wide.png', imageBillingParameters({
      prompt: IMG_PROMPT_DEFAULT,
      upscaleOnly: true,
      sharpening: 0.5,
      falPicked: false,
      upscaleModel: 'fal-ai/clarity-upscaler',
      outpaintModel: 'fal-ai/image-apps-v2/outpaint',
      customOutpaintArgs: {},
      customUpscaleArgs: {},
    }), { target_aspect: '1:1' })); // Named shape: the server keeps the file's own shape.
  });

  it('shows the custom image outpaint panel when the sidebar sets one', async () => {
    mocks.models = { ...MODELS, outpaint_img: 'me/my-outpaint' };
    renderPage();
    await pick(['wide.png']);
    await pickFast('1500×1200 ➔ 2048×2048');
    expect(screen.getAllByText(/CUSTOM OUTPAINT \(my-outpaint\)|CUSTOM \(my-outpaint\)/).length).toBeGreaterThan(0);
    await waitFor(() => expect(radio('Cloud payment source', 'MY FAL KEY')).toHaveAttribute('aria-checked', 'true'));
  });

  it('prices the render with estimates while ECHO credits are disabled, and renders with MY FAL KEY', async () => {
    mocks.wallet = { ...mocks.wallet, catalog: { credits_enabled: false } };
    mocks.form.mockResolvedValue({ job_id: 'job-est' });
    renderPage();
    await pick(['wide.png']);
    await waitFor(() => expect(mocks.estimate).toHaveBeenCalledWith('image', 'st-wide.png', expect.any(Object), expect.anything()));
    expect(mocks.quote).not.toHaveBeenCalled();
    expect(await screen.findByText(/7 credits \(estimate only\)/)).toBeInTheDocument();
    expect(screen.getByText(/\$0\.0500 USD across 1 item\(s\)/)).toBeInTheDocument();
    expect(screen.getByText(/ECHO CREDITS ARE DISABLED/)).toBeInTheDocument();

    fireEvent.click(radio('Cloud payment source', 'MY FAL KEY'));
    expect(await screen.findByText(/\$0\.0500 USD across 1 item\(s\)/)).toBeInTheDocument();
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    const submitted = formObject(mocks.form.mock.calls[0][1]);
    expect(submitted.payment_source).toBe('byok');
    expect(submitted.quote_id).toBeUndefined();
  });

  it('keeps each kind\'s settings when another file is staged', async () => {
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    fireEvent.change(screen.getByLabelText('OUTPAINT EXTENSION PROMPT'), { target: { value: 'video prompt' } });
    fireEvent.click(radio('Upscale Engine', 'Studio'));
    await pick(['wide.png']);
    await waitFor(() => expect(screen.getByLabelText('OUTPAINT EXTENSION PROMPT')).toHaveValue(IMG_PROMPT_DEFAULT));
    expect(radio('Upscale Engine', 'No upscale')).toHaveAttribute('aria-checked', 'true');
    await pick(['portrait.mp4']);
    await screen.findByText('1080×1350 ➔ 2048×2048');
    expect(screen.getByLabelText('OUTPAINT EXTENSION PROMPT')).toHaveValue('video prompt');
    expect(radio('Upscale Engine', 'Studio')).toHaveAttribute('aria-checked', 'true');
  });
});

describe('UploadPage — posting', () => {
  it('posts an already-square image as it is', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'square' }, rel_path: 'uploads/square.png', media_url: '/media/uploads/square.png' });
    renderPage();
    await pick(['square.png']);
    expect(await screen.findByText('ALREADY 1:1')).toBeInTheDocument();
    // Nothing to make square: the dialog goes straight to the post form, as Original with no upscale.
    expect(radio('Pipeline Mode', 'Original')).toHaveAttribute('aria-checked', 'true');
    expect(radio('Upscale Engine', 'No upscale')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('TITLE')).toHaveValue('square');
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    const [path, body] = mocks.post.mock.calls[0];
    expect(path).toBe('/api/uploads/publish');
    expect(body).toMatchObject({ kind: 'image', title: 'square', stage_id: 'st-square.png' });
    expect(body.job_id).toBeUndefined();
    // The receipt: live and public, the post as it went out, and where to take it.
    expect(await screen.findByRole('heading', { name: /^Posted\s?\.$/ })).toBeInTheDocument();
    expect(screen.getByText('LIVE')).toBeInTheDocument();
    expect(screen.getByText('PUBLIC')).toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'Your post' })).getByRole('heading', { name: 'square' })).toBeInTheDocument();
    expect(button('▶ PLAY IN REELS')).toBeInTheDocument();
    expect(button('VIEW ON PROFILE')).toBeInTheDocument();
    expect(button('+ POST ANOTHER FILE')).toBeInTheDocument();
    // No post id came back, so there is no link to copy.
    expect(screen.queryByRole('button', { name: 'COPY LINK' })).not.toBeInTheDocument();
  });

  it('shows a private post with its tags and copies its link', async () => {
    const writeText = vi.fn().mockResolvedValue();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    mocks.post.mockResolvedValue({
      post_id: 'p42',
      meta: { title: 'square', caption: 'Morning light', tags: ['vr180', 'canon'], visibility: 'private', media_type: 'image', creator: { username: 'maker' } },
      rel_path: 'uploads/square.png',
    });
    renderPage();
    await pick(['square.png']);
    fireEvent.click(await screen.findByLabelText('PRIVATE POST'));
    fireEvent.click(postButton());
    const card = await screen.findByRole('article', { name: 'Your post' });
    expect(screen.getByText('PRIVATE')).toBeInTheDocument();
    expect(screen.getByText('Only you and anyone with the link can see it.', { selector: '.sx-posted p' })).toBeInTheDocument();
    expect(within(card).getByText('Morning light')).toBeInTheDocument();
    expect(within(card).getByText('#vr180')).toBeInTheDocument();
    expect(within(card).getByText('@maker · PHOTO')).toBeInTheDocument();
    fireEvent.click(button('COPY LINK'));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/reels?post=p42`));
  });

  it('needs a title to post', async () => {
    renderPage();
    await pick(['square.png']);
    fireEvent.change(await screen.findByLabelText('TITLE'), { target: { value: ' ' } });
    expect(postButton()).toHaveAttribute('aria-disabled', 'true');
    expect(postButton()).toHaveAccessibleDescription('A TITLE IS NEEDED TO POST');
  });

  it('offers a square video as the original or extended, upscaled or not, with the real output size', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-up' });
    renderPage();
    await pick(['square.mp4']);
    await screen.findByText('ALREADY 1:1');
    expect(radio('Video Pipeline Mode', 'Original')).toHaveAttribute('aria-checked', 'true');
    expect(radio('Upscale Engine', 'No upscale')).toHaveAttribute('aria-checked', 'true');
    // Kept as it is: no target size is promised.
    expect(screen.getByText('480×480')).toBeInTheDocument();
    // Extend with no upscale: a square file has nothing to fill until another shape is picked.
    fireEvent.click(radio('Video Pipeline Mode', 'Extend'));
    expect(radio('Upscale Engine', 'No upscale')).toHaveAttribute('aria-checked', 'true');
    expect(radio('Video Shape', '1:1')).toHaveAttribute('aria-checked', 'true');
    expect(renderButton()).toHaveAttribute('aria-disabled', 'true');
    expect(renderButton()).toHaveAccessibleDescription('PICK ANOTHER SHAPE OR AN UPSCALE');
    // Extend with an upscale makes it 2K at the same shape.
    fireEvent.click(radio('Upscale Engine', 'Fast'));
    expect(screen.getByText('480×480 ➔ 2048×2048')).toBeInTheDocument();
    expect(renderButton()).not.toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(radio('Upscale Engine', 'No upscale'));
    // Original goes back to the post form, with no upscale.
    fireEvent.click(radio('Video Pipeline Mode', 'Original'));
    expect(screen.getByLabelText('TITLE')).toHaveValue('square');
    expect(radio('Upscale Engine', 'No upscale')).toHaveAttribute('aria-checked', 'true');
    // Original with an upscale keeps the shape and makes it 2K.
    fireEvent.click(radio('Upscale Engine', 'Fast'));
    expect(screen.getByText('480×480 ➔ 2048×2048')).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'Video Shape' })).toBeNull();
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toMatchObject({ upscale_engine: 'fast', upscale_only: 'true' });
  });

  it('fills a clip with no upscale', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-none' });
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    fireEvent.click(radio('Upscale Engine', 'No upscale'));
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toMatchObject({ upscale_engine: 'none', upscale_only: 'false', target_aspect: '1:1' });
  });

  it('posts a clip as it is as the Original with no upscale', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'portrait' }, rel_path: 'uploads/p.mp4', media_url: '/m' });
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    fireEvent.click(radio('Upscale Engine', 'No upscale'));
    fireEvent.click(radio('Video Pipeline Mode', 'Original'));
    // Nothing is filled or upscaled: the file is ready and goes to the post form,
    // which still offers Extend to go back to the options.
    expect(await screen.findByRole('button', { name: 'POST' })).toBeInTheDocument();
    expect(radio('Video Pipeline Mode', 'Original')).toHaveAttribute('aria-checked', 'true');
    expect(radio('Upscale Engine', 'No upscale')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(radio('Video Pipeline Mode', 'Extend'));
    expect(renderButton()).toBeInTheDocument();
    expect(radio('Video Pipeline Mode', 'Extend')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(radio('Video Pipeline Mode', 'Original'));
    fireEvent.click(await screen.findByRole('button', { name: 'POST' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ kind: 'video', stage_id: 'st-portrait.mp4' });
    expect(mocks.post.mock.calls[0][1].job_id).toBeUndefined();
    expect(mocks.form).not.toHaveBeenCalled();
  });

  it('keeps the options of the other files when a square file goes back to Original', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-p' });
    renderPage();
    await pick(['square.mp4', 'portrait.mp4']);
    await screen.findByRole('button', { name: /^Fill/ });
    fireEvent.click(button('Open square.mp4'));
    fireEvent.click(radio('Video Pipeline Mode', 'Extend'));
    fireEvent.click(radio('Video Pipeline Mode', 'Original'));
    expect(screen.getByLabelText('TITLE')).toHaveValue('square');
    fireEvent.click(button('Close'));
    expect(button('Open portrait.mp4').closest('li')).toHaveClass('sx-needs');
    fireEvent.click(button('Options'));
    expect(radio('Video Pipeline Mode', 'Extend')).toHaveAttribute('aria-checked', 'true');
    expect(radio('Upscale Engine', 'No upscale')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(button('Close'));
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toMatchObject({ stage_id: 'st-portrait.mp4', upscale_engine: 'none', upscale_only: 'false' });
  });

  it('posts a 16:9 file as it is, and fills it to another shape once one is picked', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-hd' });
    renderPage();
    await pick(['hd.png']);
    expect(await screen.findByText('ALREADY 16:9')).toBeInTheDocument();
    expect(radio('Pipeline Mode', 'Original')).toHaveAttribute('aria-checked', 'true');
    expect(button('Open hd.png').closest('li')).toHaveClass('sx-ready');
    fireEvent.click(radio('Pipeline Mode', 'Extend'));
    expect(radio('Shape', '16:9')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(radio('Shape', '1:1'));
    await waitFor(() => expect(button('Open hd.png').closest('li')).toHaveClass('sx-needs'));
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toMatchObject({ stage_id: 'st-hd.png', upscale_only: 'false', upscale_engine: 'none', target_aspect: '1:1' });
  });

  it('sends files already in shape to To make once an upscale is picked', async () => {
    renderPage();
    await pick(['hd.png', 'square.png']);
    await screen.findByRole('button', { name: 'Open hd.png' });
    expect(button('Open hd.png').closest('li')).toHaveClass('sx-ready');
    expect(button('Open square.png').closest('li')).toHaveClass('sx-ready');
    fireEvent.click(button('Open hd.png'));
    fireEvent.click(await screen.findByRole('radio', { name: 'Fast' }));
    fireEvent.click(button('Close'));
    expect(button('Open hd.png').closest('li')).toHaveClass('sx-needs');
    expect(button('Open square.png').closest('li')).toHaveClass('sx-needs');
  });

  it('makes a square image square again, shows the result on the stage, then posts the result', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-sq' });
    mocks.post.mockResolvedValue({ meta: { title: 'square' }, rel_path: 'uploads/x.png', media_url: '/m' });
    renderPage();
    await pick(['square.png']);
    await screen.findByText('ALREADY 1:1');
    fireEvent.click(radio('Upscale Engine', 'Fast'));
    expect(screen.getByText('LOCAL PROCESSING · NO CREDITS REQUIRED')).toBeInTheDocument();
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1]).payment_source).toBeUndefined();
    expect(radio('Stage view', 'EXTENDED')).toBeDisabled();
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-sq' }));
    expect(await screen.findByAltText('Rendered result for square.png')).toHaveAttribute('src', '/api/jobs/job-sq/download');
    expect(radio('Stage view', 'EXTENDED')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(radio('Stage view', 'ORIGINAL'));
    expect(screen.getByAltText('square.png')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download the 2K file' })).toHaveAttribute('href', '/api/jobs/job-sq/download');
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ kind: 'image', job_id: 'job-sq' });
    expect(mocks.post.mock.calls[0][1].stage_id).toBeUndefined();
  });

  it('posts several images as one: reorder, remove, publish the remaining order', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'a' }, rel_path: 'uploads/c.png', media_url: '/m' });
    renderPage();
    await pick(['a.png', 'b.png', 'c.png']);
    // Several files stay on the shelf, checked.
    fireEvent.click(await screen.findByRole('button', { name: 'Post 3 as one' }));
    const strip = await screen.findByRole('list', { name: 'Images in post order' });
    expect(within(strip).getAllByRole('listitem')).toHaveLength(3);
    fireEvent.click(button('Move b.png later'));
    fireEvent.click(button('Remove a.png'));
    expect(within(strip).getAllByRole('img').map((node) => node.getAttribute('alt'))).toEqual(['c.png', 'b.png']);
    fireEvent.click(button('View b.png'));
    expect(button('View b.png')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ kind: 'image', stage_id: 'st-c.png', extra_stage_ids: ['st-b.png'] });
  });

  it('posts a made-square image together with a square upload', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-wide' });
    mocks.post.mockResolvedValue({ meta: { title: 'a' }, rel_path: 'uploads/a.png', media_url: '/m' });
    renderPage();
    await pick(['a.png', 'wide.png']);
    fireEvent.click(await screen.findByRole('button', { name: /^Fill/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-wide' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select wide.png' }));
    fireEvent.click(button('Post 2 as one'));
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    const body = mocks.post.mock.calls[0][1];
    expect(body).toMatchObject({ kind: 'image', stage_id: 'st-a.png', extra_items: [{ job_id: 'job-wide' }] });
    expect(body.extra_stage_ids).toBeUndefined();
  });

  it('shows a converted stereo photo from the server copy, in 3D', async () => {
    renderPage();
    await pick(['pair.mpo']);
    await waitFor(() => isView('FLAT SBS'));
    expect(screen.getByAltText('pair.mpo (left eye)')).toHaveAttribute('src', '/api/image/staged/st-pair.mpo');
  });

  it('refuses unsupported files, and says why a selection cannot be one post', async () => {
    renderPage();
    await pick(['notes.txt']);
    expect(await screen.findByText(/Unsupported file type: notes\.txt/)).toBeInTheDocument();
    expect(mocks.upload).not.toHaveBeenCalled();
    await pick(['a.png', 'square.mp4']);
    const mixed = await screen.findByRole('button', { name: 'Post 2 as one' });
    expect(mixed).toHaveAttribute('aria-disabled', 'true');
    expect(mixed).toHaveAccessibleDescription('Images and videos can’t be posted together.');
    await pick(['square.mp4', 'portrait.mp4']);
    fireEvent.click(await screen.findByRole('button', { name: 'Open portrait.mp4' }));
    fireEvent.click(radio('Video Pipeline Mode', 'Original'));
    fireEvent.click(button('Close'));
    expect(await screen.findByRole('button', { name: 'Post 2 as one' })).toHaveAccessibleDescription('A video can only be posted on its own.');
    await pick(Array.from({ length: 11 }, (_, i) => `img-${i}.png`).map((name) => {
      META[name] = meta(name, 400, 400);
      return name;
    }));
    expect(await screen.findByRole('button', { name: 'Post 11 as one' })).toHaveAccessibleDescription('A post holds at most 10 images (you picked 11).');
  });

  it('refuses Insta360 lens files with the export message and uploads none of them', async () => {
    renderPage();
    await pick(['VID_1_00_008.insv', 'VID_1_10_008.insv']);
    expect(await screen.findByText(
      'This is a raw camera file with one video per lens. Export it as a 360° MP4 from the camera\'s own app or editing software, then upload that file.',
    )).toBeInTheDocument();
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it('starts the eye order from the detected label and sends it with a 3D post', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'r' }, post_id: 'p-rl', rel_path: 'uploads/rl.mp4', media_url: null, processing: true });
    renderPage();
    await pick(['rl.mp4']);
    await waitFor(() => isView('FLAT SBS'));
    expect(radio('EYE ORDER', 'Right first')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(radio('EYE ORDER', 'Left first'));
    expect(radio('EYE ORDER', 'Left first')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ stage_id: 'st-rl.mp4', stereo_layout: 'sbs', eye_order: 'lr' });
  });

  it('shows no eye order for a 2D pick', async () => {
    renderPage();
    await pick(['rl.mp4']);
    await waitFor(() => isView('FLAT SBS'));
    fireEvent.click(layoutOpt('2D'));
    expect(screen.queryByRole('radiogroup', { name: 'EYE ORDER' })).toBeNull();
  });

  it('discards a file from the shelf without opening it', async () => {
    renderPage();
    await pick(['a.png', 'wide.png']);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard wide.png' }));
    expect(screen.queryByRole('button', { name: 'Open wide.png' })).toBeNull();
    expect(screen.queryByRole('heading', { name: /To make/ })).toBeNull();
    expect(button('Open a.png')).toBeInTheDocument();
  });
});

describe('UploadPage — several files at once', () => {
  it('makes every checked file square with its own settings, continues past a failed start, and the results can be posted', async () => {
    mocks.form
      .mockRejectedValueOnce(Object.assign(new Error('Stage expired for wide'), { status: 400 }))
      .mockResolvedValueOnce({ job_id: 'job-b2' });
    mocks.post.mockResolvedValue({ meta: { title: 'portrait' }, rel_path: 'uploads/p.mp4', media_url: '/m' });
    renderPage();
    await pick(['wide.png', 'portrait.mp4', 'square.mp4']);
    const make = await screen.findByRole('button', { name: /^Fill 2/ });
    // The square clip is already postable; it is not made square.
    expect(button('Open square.mp4').closest('li')).toHaveClass('sx-ready');
    await waitFor(() => expect(renderButton()).toHaveTextContent('Fill 2 · 6 credits'));
    fireEvent.click(make);
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(2));
    expect(mocks.form.mock.calls.map(([path]) => path)).toEqual(['/api/image/process', '/api/video/process']);
    expect(formObject(mocks.form.mock.calls[0][1])).toMatchObject({ stage_id: 'st-wide.png', payment_source: 'credits', quote_id: 'q-st-wide.png', target_aspect: '1:1' });
    expect(formObject(mocks.form.mock.calls[1][1])).toMatchObject({ stage_id: 'st-portrait.mp4', payment_source: 'credits', quote_id: 'q-st-portrait.mp4', target_aspect: '1:1' });
    expect(await screen.findByText('Stage expired for wide')).toBeInTheDocument();
    expect(button('Open wide.png').closest('li')).toHaveClass('sx-needs');
    expect(within(button('Open wide.png').closest('li')).getByRole('img', { name: 'Could not be made. Try again.' })).toBeInTheDocument();
    expect(button('Open portrait.mp4').closest('li')).toHaveClass('sx-working');

    fireEvent.click(button('FINISH job-b2'));
    await waitFor(() => expect(button('Open portrait.mp4').closest('li')).toHaveClass('sx-ready'));
    fireEvent.click(button('Open portrait.mp4'));
    fireEvent.click(await screen.findByRole('button', { name: 'POST' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ kind: 'video', job_id: 'job-b2' });
  });

  it('fills each file to its own nearest shape until one shape is picked', async () => {
    mocks.form.mockImplementation(async (_path, fd) => ({ job_id: `job-${fd.get('stage_id')}` }));
    renderPage();
    await pick(['cinema.png', 'phone.png', 'wide.png']);
    await screen.findByRole('button', { name: /^Fill 3/ });
    fireEvent.click(button('Options'));
    // The files would be made in different shapes, so no shape shows as picked.
    for (const shape of ['1:1', '16:9', '9:16']) expect(radio('Shape', shape)).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(button('Close'));
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(3));
    expect(mocks.form.mock.calls.map(([, fd]) => [fd.get('stage_id'), fd.get('target_aspect')])).toEqual([
      ['st-cinema.png', '16:9'],
      ['st-phone.png', '9:16'],
      ['st-wide.png', '1:1'],
    ]);
  });

  it('holds a shape pick for its own kind only', async () => {
    renderPage();
    await pick(['wide.png', 'portrait.mp4']);
    await screen.findByRole('button', { name: /^Fill 2/ });
    fireEvent.click(button('Options'));
    fireEvent.click(radio('Shape', '16:9'));
    fireEvent.click(radio('Options for', 'VIDEOS'));
    expect(radio('Video Shape', '1:1')).toHaveAttribute('aria-checked', 'true');
    expect(radio('Video Shape', '16:9')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(radio('Options for', 'IMAGES'));
    expect(radio('Shape', '16:9')).toHaveAttribute('aria-checked', 'true');
  });

  it('draws a 9:16 fill on a portrait stage', async () => {
    renderPage();
    await pick(['phone.png']);
    await screen.findByRole('button', { name: /^Fill/ });
    const stage = screen.getByRole('region', { name: 'Master stage' });
    expect(stage).toHaveClass('sx-portrait');
    const [w, h] = stage.style.aspectRatio.split('/').map(Number);
    expect(w / h).toBeCloseTo(9 / 16, 2);
  });

  it('waits when the server is busy and starts the rest by itself when a job ends', async () => {
    mocks.form
      .mockResolvedValueOnce({ job_id: 'job-q1' })
      .mockRejectedValueOnce(Object.assign(new Error('You already have 2 jobs running.'), { status: 429, code: 'QUEUE_FULL', retryAfter: 60 }))
      .mockResolvedValueOnce({ job_id: 'job-q2' })
      .mockResolvedValueOnce({ job_id: 'job-q3' });
    renderPage();
    await pick(['wide.png', 'tall.png', 'portrait.mp4']);
    fireEvent.click(await screen.findByRole('button', { name: /^Fill 3/ }));
    expect(await screen.findByText(/Waiting for a free slot/)).toBeInTheDocument();
    // The refused file and the one after it were not marked as failed, and stay checked.
    expect(mocks.form).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('img', { name: 'Could not be made. Try again.' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Select tall.png' })).toBeChecked();
    fireEvent.click(button('FINISH job-q1'));
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(4));
    expect(mocks.form.mock.calls.slice(2).map(([path, fd]) => [path, formObject(fd).stage_id])).toEqual([
      ['/api/image/process', 'st-tall.png'], ['/api/video/process', 'st-portrait.mp4'],
    ]);
    await waitFor(() => expect(screen.queryByText(/Waiting for a free slot/)).toBeNull());
  });

  it('acts on the checked files only, and offers both kinds in the options', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-one' });
    renderPage();
    await pick(['wide.png', 'tall.png', 'portrait.mp4']);
    await screen.findByRole('button', { name: /^Fill 3/ });
    fireEvent.click(button('Options'));
    expect(radio('Options for', 'IMAGES')).toHaveAttribute('aria-checked', 'true');
    expect(within(screen.getByRole('radiogroup', { name: 'Upscale Engine' })).getAllByRole('radio')).toHaveLength(3);
    fireEvent.click(radio('Options for', 'VIDEOS'));
    expect(within(screen.getByRole('radiogroup', { name: 'Upscale Engine' })).getAllByRole('radio')).toHaveLength(4);
    fireEvent.click(button('Close'));

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select tall.png' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select portrait.mp4' }));
    await waitFor(() => expect(renderButton()).toHaveTextContent('Fill · 3 credits'));
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1]).stage_id).toBe('st-wide.png');
    expect(button('Open tall.png').closest('li')).toHaveClass('sx-needs');
  });
});

describe('UploadPage — gallery and saved results', () => {
  const row = (jobId, extra = {}) => ({
    job_id: jobId, kind: 'image', role: 'square', source_stage_id: null, source_job_id: null, filename: 'beach.png',
    status: 'ready', kept: true, post_id: null, created_at: '2026-11-10T10:00:00+00:00', updated_at: '2026-11-10T10:05:00+00:00',
    expires_at: new Date(Date.now() + 27 * 86400 * 1000 + 3600 * 1000).toISOString(),
    download_url: `/api/image/jobs/${jobId}/download`, media_url: `https://media.test/${jobId}.png`, thumb_url: `https://media.test/${jobId}-poster.jpg`, ...extra,
  });

  it('lists a result made on another device as ready, saved to the cloud, with its time left, and posts it', async () => {
    mocks.mine = { ...MINE, items: [row('job-far')] };
    mocks.post.mockResolvedValue({ meta: { title: 'beach' }, rel_path: 'uploads/b.png', media_url: '/m' });
    renderPage();
    const open = await screen.findByRole('button', { name: 'Open beach.png' });
    const tile = open.closest('li');
    expect(tile).toHaveClass('sx-ready');
    expect(within(tile).getByRole('img', { name: 'Saved to the cloud' })).toBeInTheDocument();
    expect(within(tile).getByRole('img', { name: '27 days left' })).toBeInTheDocument();
    expect(tile.querySelector('img')).toHaveAttribute('src', 'https://media.test/job-far-poster.jpg');
    fireEvent.click(open);
    expect(await screen.findByAltText('Rendered result for beach.png')).toHaveAttribute('src', 'https://media.test/job-far.png');
    // No upload on this server to redo from.
    expect(screen.queryByRole('button', { name: 'Make again' })).toBeNull();
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ kind: 'image', title: 'beach', job_id: 'job-far' });
  });

  it('counts an upload down from 6 hours and marks a result that missed the cloud', async () => {
    mocks.mine = { ...MINE, items: [row('job-local', { kept: false, thumb_url: null, expires_at: new Date(Date.now() + 2 * 3600 * 1000 + 30000).toISOString() })] };
    renderPage();
    const unsaved = (await screen.findByRole('button', { name: 'Open beach.png' })).closest('li');
    expect(within(unsaved).getByRole('img', { name: 'Not saved to the cloud. Download it now.' })).toBeInTheDocument();
    expect(within(unsaved).getByRole('img', { name: '2 h 0 min left' })).toBeInTheDocument();
    await pick(['a.png', 'b.png']);
    const fresh = (await screen.findByRole('button', { name: 'Open a.png' })).closest('li');
    expect(within(fresh).getByRole('img', { name: /^5 h 59 min left|^6 h 0 min left/ })).toBeInTheDocument();
  });

  it('sorts the gallery by time added or by last action, and shows posted files without a countdown', async () => {
    mocks.mine = {
      ...MINE,
      items: [
        row('job-old', { filename: 'old.png', created_at: '2026-11-01T10:00:00+00:00', updated_at: '2026-11-12T10:00:00+00:00', post_id: 'post-1', kept: false }),
        row('job-new', { filename: 'new.png', created_at: '2026-11-05T10:00:00+00:00', updated_at: '2026-11-05T10:05:00+00:00' }),
      ],
    };
    renderPage();
    await screen.findByRole('button', { name: 'Open new.png' });
    fireEvent.click(screen.getByRole('tab', { name: 'Gallery' }));
    const names = () => within(screen.getByRole('list', { name: 'All media' })).getAllByRole('button', { name: /^Open / }).map((node) => node.getAttribute('aria-label'));
    expect(button('Sort by time added')).toHaveAttribute('aria-pressed', 'true');
    expect(names()).toEqual(['Open new.png', 'Open old.png']);
    fireEvent.click(button('Sort by last action'));
    expect(names()).toEqual(['Open old.png', 'Open new.png']);
    const posted = button('Open old.png').closest('li');
    expect(posted).toHaveClass('sx-posted');
    expect(within(posted).queryByRole('img', { name: /left$/ })).toBeNull();
    expect(within(posted).queryByRole('img', { name: /Not saved to the cloud/ })).toBeNull();
  });

  it('remembers an upload across a reload while the server still holds it, and drops it after', async () => {
    renderPage();
    await pick(['wide.png', 'tall.png']);
    await screen.findByRole('button', { name: 'Open wide.png' });
    cleanup();
    mocks.mine = { ...MINE, stages: [{ stage_id: 'st-wide.png', kind: 'image', filename: 'wide.png', staged_at: new Date().toISOString() }] };
    renderPage();
    expect(await screen.findByRole('button', { name: 'Open wide.png' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Open tall.png' })).toBeNull());
  });
});

describe('UploadPage — 3D stereo posts', () => {
  const checked = isView;
  const fisheyeBox = () => screen.queryByRole('checkbox', { name: /Raw dual-fisheye file/ });
  const circleBox = () => screen.queryByRole('checkbox', { name: /Raw fisheye circle/ });
  const b2bBox = () => screen.queryByRole('checkbox', { name: /Raw 360° camera file/ });

  it('shows a half-SBS 16:9 eye at the 16:9 shape its 2D view posts at', async () => {
    renderPage();
    await pick(['half-sbs.mp4']);
    expect(await screen.findByText('LEFT EYE · 2D VIEW (1920×1080)')).toBeInTheDocument();
    expect(screen.getByText('EYE: 960×1080 ×2')).toBeInTheDocument();
  });

  it('pre-selects a detected side-by-side video and posts it as it is, in 3D', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'sbs' }, rel_path: 'uploads/sbs.mp4', media_url: '/m' });
    renderPage();
    await pick(['sbs.mp4']);
    await waitFor(() => checked('FLAT SBS'));
    expect(layoutOpt('SBS')).toHaveTextContent('SUGGESTED');
    expect(screen.getByText('Detected: the two halves show the same scene from two eyes.')).toBeInTheDocument();
    // Left eye on the stage, no outpaint bands, no quote; an upscale is offered, none picked.
    expect(screen.getByText('LEFT EYE · 2D VIEW (1920×1920)')).toBeInTheDocument();
    expect(screen.getByText('EYE: 1920×1920 ×2')).toBeInTheDocument();
    expect(document.querySelectorAll('.sx-studio-zone')).toHaveLength(0);
    expect(radio('Upscale Engine', 'No upscale')).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('radio', { name: 'Extend' })).toBeNull();
    expect(fisheyeBox()).toBeNull();
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ kind: 'video', stage_id: 'st-sbs.mp4', stereo_layout: 'sbs' });
    expect(mocks.post.mock.calls[0][1].job_id).toBeUndefined();
    expect(mocks.post.mock.calls[0][1].fisheye).toBeUndefined();
    expect(mocks.quote).not.toHaveBeenCalled();
    expect(mocks.estimate).not.toHaveBeenCalled();
  });

  it('pre-selects a detected top-bottom image and sends its layout', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'tb' }, rel_path: 'uploads/tb.png', media_url: '/m' });
    renderPage();
    await pick(['tb.png']);
    await waitFor(() => checked('FLAT TB'));
    expect(screen.getByText("Detected from the file's stereo metadata.")).toBeInTheDocument();
    expect(screen.getByAltText('tb.png (left eye)')).toHaveClass('sx-stereo-tb');
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ kind: 'image', stereo_layout: 'tb' });
  });

  it('keeps an undetected 2:1 frame in 2D, waiting to be made square, until SBS is picked', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'screen21' }, rel_path: 'uploads/s.mp4', media_url: '/m' });
    renderPage();
    await pick(['screen21.mp4']);
    await waitFor(() => checked('FLAT 2D'));
    expect(screen.queryByText('SUGGESTED')).toBeNull();
    expect(screen.getByRole('radiogroup', { name: 'Upscale Engine' })).toBeInTheDocument();
    expect(button('Open screen21.mp4').closest('li')).toHaveClass('sx-needs');
    // A 3D pick skips making the file: the grid says so.
    expect(screen.getByText('SBS and TB keep the frame: no Extend, and an upscale keeps both eyes.')).toBeInTheDocument();

    pickView('FLAT SBS');
    checked('FLAT SBS');
    expect(radio('Upscale Engine', 'No upscale')).toHaveAttribute('aria-checked', 'true');
    expect(button('Open screen21.mp4').closest('li')).toHaveClass('sx-ready');
    // Back to 2D returns to the options.
    pickView('FLAT 2D');
    expect(screen.getByRole('radiogroup', { name: 'Upscale Engine' })).toBeInTheDocument();
    pickView('FLAT SBS');
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ stage_id: 'st-screen21.mp4', stereo_layout: 'sbs' });
  });

  it('posts a 9:8 frame in 3D only with a layout picked by hand', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'pair' }, rel_path: 'uploads/pair.png', media_url: '/m' });
    renderPage();
    await pick(['pair.png']);
    await waitFor(() => checked('FLAT 2D'));
    expect(screen.queryByText('SUGGESTED')).toBeNull();
    expect(button('Open pair.png').closest('li')).toHaveClass('sx-needs');
    pickView('FLAT TB');
    checked('FLAT TB');
    expect(button('Open pair.png').closest('li')).toHaveClass('sx-ready');
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ kind: 'image', stage_id: 'st-pair.png', stereo_layout: 'tb' });
  });

  it('offers every view for an ordinary frame, suggests no 3D, and moves with the arrow keys', async () => {
    renderPage();
    await pick(['wide.png']);
    await screen.findByRole('radiogroup', { name: 'Upscale Engine' });
    const options = (group) => within(screen.getByRole('radiogroup', { name: group })).getAllByRole('radio');
    expect(options('VIEW').map((o) => o.getAttribute('aria-label'))).toEqual(['FLAT', '180°', '360°']);
    expect(options('3D').map((o) => o.getAttribute('aria-label'))).toEqual(['2D', 'SBS', 'TB']);
    expect([...options('VIEW'), ...options('3D')].filter((o) => o.getAttribute('aria-disabled') === 'true')).toHaveLength(0);
    expect(screen.queryByText('SUGGESTED')).toBeNull();
    // Tab reaches the picked option of each row; the arrows move within a row.
    expect([...options('VIEW'), ...options('3D')].filter((o) => o.tabIndex === 0)).toEqual([viewOpt('FLAT'), layoutOpt('2D')]);
    fireEvent.keyDown(layoutOpt('2D'), { key: 'ArrowRight' });
    checked('FLAT SBS');
    expect(layoutOpt('SBS')).toHaveFocus();
    fireEvent.keyDown(viewOpt('FLAT'), { key: 'ArrowDown' });
    checked('180° SBS');
    expect(viewOpt('180°')).toHaveFocus();
    fireEvent.keyDown(viewOpt('180°'), { key: 'ArrowUp' });
    checked('FLAT SBS');
  });

  it('turns 3D off with the reason when an eye would be under 64×64', async () => {
    renderPage();
    await pick(['tiny.png']);
    await waitFor(() => checked('FLAT 2D'));
    expect(layoutOpt('SBS')).toHaveAttribute('aria-disabled', 'true');
    expect(layoutOpt('SBS')).toHaveAccessibleDescription('SBS gives each eye 50×100 px. 3D needs at least 64×64.');
    expect(layoutOpt('TB')).toHaveAccessibleDescription('TB gives each eye 100×50 px. 3D needs at least 64×64.');
    // The size rule does not depend on the view.
    fireEvent.click(viewOpt('360°'));
    expect(layoutOpt('SBS')).toHaveAttribute('aria-disabled', 'true');
    expect(layoutOpt('2D')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(layoutOpt('SBS'));
    checked('360° 2D');
  });

  it('offers the raw dual-fisheye choice on 180° SBS only, and sends it only when ticked', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'sbs' }, post_id: 'p-fish', rel_path: 'uploads/sbs.mp4', media_url: '/m', processing: true });
    renderPage();
    await pick(['sbs.mp4']);
    await waitFor(() => checked('FLAT SBS'));
    pickView('360° SBS');
    expect(fisheyeBox()).toBeNull();
    pickView('180° SBS');
    expect(fisheyeBox()).not.toBeChecked();
    fireEvent.click(fisheyeBox());
    expect(fisheyeBox()).toBeChecked();
    // Another pick clears it.
    pickView('180° TB');
    expect(fisheyeBox()).toBeNull();
    pickView('180° SBS');
    expect(fisheyeBox()).not.toBeChecked();
    fireEvent.click(fisheyeBox());
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({
      stage_id: 'st-sbs.mp4', projection: 'equirect180', stereo_layout: 'sbs', fisheye: true,
    });
    // The post stays hidden until the conversion lands: no reels link yet.
    expect(await screen.findByText('GETTING READY')).toBeInTheDocument();
    expect(screen.getByText('Getting ready — your profile lists it until it goes live.')).toBeInTheDocument();
    expect(screen.queryByText('✓ POSTED')).toBeNull();
    expect(screen.queryByRole('button', { name: /PLAY IN REELS/ })).toBeNull();
    // Nobody else can open it yet, so there is no link to copy; the profile lists it.
    expect(screen.queryByText('LIVE')).toBeNull();
    expect(screen.queryByRole('button', { name: /COPY LINK/ })).toBeNull();
    expect(screen.getByRole('button', { name: /VIEW ON PROFILE/ })).toHaveClass('sx-primary');
  });

  it('starts detected stacked fisheye circles on 180° TB, ticked, and sends the conversion', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'q' }, post_id: 'p-q', rel_path: 'uploads/q.mp4', media_url: '/m', processing: true });
    renderPage();
    await pick(['q360.mp4']);
    await waitFor(() => checked('180° TB'));
    expect(screen.getByText('Detected: two fisheye circles straight from the camera. Shown as 180° 3D.')).toBeInTheDocument();
    expect(fisheyeBox()).toBeChecked();
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({
      stage_id: 'st-q360.mp4', projection: 'equirect180', stereo_layout: 'tb', fisheye: true,
    });
  });

  it('starts a dual-fisheye still the server paired on 180° SBS, ticked', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'c' }, post_id: 'p-canon', rel_path: 'uploads/canon.jpg', media_url: '/m', processing: true });
    renderPage();
    await pick(['canon.jpg']);
    await waitFor(() => checked('180° SBS'));
    expect(screen.getByText('Detected: two fisheye circles straight from the camera. Shown as 180° 3D.')).toBeInTheDocument();
    expect(fisheyeBox()).toBeChecked();
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({
      stage_id: 'st-canon.jpg', projection: 'equirect180', stereo_layout: 'sbs', fisheye: true,
    });
  });

  it('starts a 3D panorama whose edges meet on 360° TB, and says why', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'w' }, post_id: 'p-w', rel_path: 'uploads/walrus.jpg', media_url: '/m' });
    renderPage();
    await pick(['walrus.jpg']);
    await waitFor(() => checked('360° TB'));
    expect(screen.getByText('Its left and right edges meet like a 360° panorama, so it starts on 360° 3D. Pick FLAT under VIEW if it is not one.')).toBeInTheDocument();
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ stage_id: 'st-walrus.jpg', projection: 'equirect360', stereo_layout: 'tb' });
  });

  it('starts a detected single fisheye photo on 180° 2D, ticked, with its upscale kept', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'c' }, post_id: 'p-c', rel_path: 'uploads/c.jpg', media_url: '/m' });
    renderPage();
    await pick(['circle.jpg']);
    await waitFor(() => checked('180° 2D'));
    expect(screen.getByText(/Detected: one fisheye circle/)).toBeInTheDocument();
    expect(circleBox()).toBeChecked();
    expect(screen.getByText('Shown as 180°.')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Fast' })).toBeInTheDocument();
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ stage_id: 'st-circle.jpg', projection: 'equirect180', fisheye: true });
    expect(mocks.post.mock.calls[0][1].stereo_layout).toBeUndefined();
  });

  it('starts a detected back-to-back 360° camera photo on 360° 2D, ticked, and posts it so', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'b' }, post_id: 'p-b', rel_path: 'uploads/b.jpg', media_url: '/m' });
    renderPage();
    await pick(['b2b.jpg']);
    await waitFor(() => checked('360° 2D'));
    expect(screen.getByText(/Detected: two back-to-back fisheye circles/)).toBeInTheDocument();
    expect(b2bBox()).toBeChecked();
    expect(screen.getByText('Shown as 360°.')).toBeInTheDocument();
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ stage_id: 'st-b2b.jpg', projection: 'equirect360', fisheye: true });
    expect(mocks.post.mock.calls[0][1].stereo_layout).toBeUndefined();
  });

  it('starts a back-to-back video ticked, with an upscale; on 180° the choice goes', async () => {
    renderPage();
    await pick(['b2b.mp4']);
    await waitFor(() => checked('360° 2D'));
    expect(b2bBox()).toBeChecked();
    expect(screen.getByText('Shown as 360°.')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Fast' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: '180°' }));
    await waitFor(() => expect(b2bBox()).toBeNull());
    expect(screen.getByRole('radio', { name: 'Fast' })).toBeInTheDocument();
  });

  it('offers the back-to-back choice unticked on any 2:1 360° 2D file the server did not flag', async () => {
    renderPage();
    await pick(['pano.mp4']);
    await waitFor(() => checked('360° 2D'));
    expect(b2bBox()).not.toBeChecked();
    expect(screen.queryByText(/Detected: two back-to-back/)).toBeNull();
  });

  it('starts a detected single fisheye video ticked, with its upscale kept', async () => {
    renderPage();
    await pick(['circle.mp4']);
    await waitFor(() => checked('180° 2D'));
    expect(circleBox()).toBeChecked();
    expect(screen.getByText('Shown as 180°.')).toBeInTheDocument();
    // The upscaled circles are converted.
    expect(screen.getByRole('radio', { name: 'Fast' })).toBeInTheDocument();
  });

  it('offers the single-circle choice only for a detected circle', async () => {
    renderPage();
    await pick(['wide.png']);
    fireEvent.click(await screen.findByRole('radio', { name: '180°' }));
    checked('180° 2D');
    expect(circleBox()).toBeNull();
  });

  it('lets a detected fisheye pre-tick be undone, with the upscale offered either way', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'q' }, rel_path: 'uploads/q.mp4', media_url: '/m' });
    renderPage();
    await pick(['q360.mp4']);
    await waitFor(() => checked('180° TB'));
    expect(screen.getByRole('radio', { name: 'Fast' })).toBeInTheDocument();
    expect(screen.getByText('Shown as 180°.')).toBeInTheDocument();
    fireEvent.click(fisheyeBox());
    expect(fisheyeBox()).not.toBeChecked();
    expect(screen.getByRole('radio', { name: 'Fast' })).toBeInTheDocument();
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1].fisheye).toBeUndefined();
  });

  it('does not offer the raw dual-fisheye choice for a portrait frame the server cannot convert', async () => {
    renderPage();
    await pick(['portrait180.mp4']);
    fireEvent.click(await screen.findByRole('radio', { name: '180°' }));
    fireEvent.click(layoutOpt('SBS'));
    checked('180° SBS');
    expect(fisheyeBox()).toBeNull();
  });

  it('offers the raw dual-fisheye choice for an image, and keeps its upscale', async () => {
    renderPage();
    await pick(['wide.png']);
    fireEvent.click(await screen.findByRole('radio', { name: '180°' }));
    fireEvent.click(layoutOpt('SBS'));
    checked('180° SBS');
    fireEvent.click(fisheyeBox());
    expect(screen.getByText('Shown as 180°.')).toBeTruthy();
    expect(screen.getByText('Quality')).toBeTruthy();
  });

  it('turns 3D off for a made result', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-sq' });
    renderPage();
    await pick(['square.png']);
    await screen.findByText('ALREADY 1:1');
    fireEvent.click(radio('Upscale Engine', 'Fast'));
    fireEvent.click(renderButton());
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-sq' }));
    await screen.findByAltText('Rendered result for square.png');
    for (const name of ['SBS', 'TB']) {
      expect(layoutOpt(name)).toHaveAttribute('aria-disabled', 'true');
      expect(layoutOpt(name)).toHaveAccessibleDescription('Only a file posted as it is or upscaled can be 3D.');
    }
    expect(layoutOpt('2D')).not.toHaveAttribute('aria-disabled');
    expect(viewOpt('180°')).not.toHaveAttribute('aria-disabled');
  });

  it('posts a flat image as a 360° view', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'hd' }, rel_path: 'uploads/hd.png', media_url: '/m' });
    renderPage();
    await pick(['hd.png']);
    await waitFor(() => checked('FLAT 2D'));
    pickView('360° 2D');
    checked('360° 2D');
    await waitFor(() => expect(postButton()).toBeEnabled());
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ kind: 'image', stage_id: 'st-hd.png', projection: 'equirect360' });
    expect(mocks.post.mock.calls[0][1].stereo_layout).toBeUndefined();
  });

  it('applies one VR view to every image of a post', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'a' }, rel_path: 'uploads/a.png', media_url: '/m' });
    renderPage();
    await pick(['a.png', 'tiny.png']);
    fireEvent.click(await screen.findByRole('button', { name: 'Post 2 as one' }));
    await waitFor(() => checked('FLAT 2D'));
    // The smallest image decides whether 3D fits.
    expect(layoutOpt('SBS')).toHaveAttribute('aria-disabled', 'true');
    pickView('360° 2D');
    checked('360° 2D');
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({
      stage_id: 'st-a.png', extra_stage_ids: ['st-tiny.png'], projection: 'equirect360',
    });
  });

  it('posts 3D images together only when every image shares the VR view', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'eyes1' }, rel_path: 'uploads/e.png', media_url: '/m' });
    renderPage();
    await pick(['eyes1.png', 'eyes2.png']);
    fireEvent.click(await screen.findByRole('button', { name: 'Post 2 as one' }));
    // Strip thumbnails show the left eye, not the seam between both eyes.
    expect(await screen.findByAltText('eyes2.png')).toHaveClass('sx-stereo-crop-sbs');
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({
      stage_id: 'st-eyes1.png', extra_stage_ids: ['st-eyes2.png'], stereo_layout: 'sbs',
    });
    cleanup();
    vi.stubGlobal('localStorage', memoryStorage());
    renderPage();
    await pick(['eyes1.png', 'a.png']);
    expect(await screen.findByRole('button', { name: 'Post 2 as one' })).toHaveAccessibleDescription('Images in one post need the same VR view.');
  });
});

describe('UploadPage — 180°/360° video', () => {
  const extendCard = () => screen.queryByRole('radio', { name: 'Extend' });

  it('posts a 360 file as it is or upscaled in its own shape, with no Extend, depth or 3D', async () => {
    mocks.features = { spatial_default: true, stereo_convert: true };
    mocks.form.mockResolvedValue({ job_id: 'job-up' });
    renderPage();
    await pick(['pano.mp4']);
    // Detected 360: it goes straight to the post form as the Original.
    expect(await screen.findByRole('button', { name: 'POST' })).toBeInTheDocument();
    expect(radio('Video Pipeline Mode', 'Original')).toHaveAttribute('aria-checked', 'true');
    expect(extendCard()).toBeNull();
    expect(screen.queryByRole('button', { name: /ADD DEPTH FOR VR/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Make 3D' })).toBeNull();
    // An upscale keeps the shape: quality only, no shape to pick.
    fireEvent.click(radio('Upscale Engine', 'Fast'));
    expect(extendCard()).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'Video Shape' })).toBeNull();
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toMatchObject({ stage_id: 'st-pano.mp4', upscale_engine: 'fast', upscale_only: 'true' });
  });

  it('switches a 360 file to Original when Extend was picked for another video', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-up' });
    renderPage();
    await pick(['portrait.mp4']);
    await pickFast('1080×1350 ➔ 2048×2048');
    expect(radio('Video Pipeline Mode', 'Extend')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(button('Close'));
    await pick(['pano.mp4']);
    fireEvent.click(await screen.findByRole('button', { name: 'Open pano.mp4' }));
    await waitFor(() => expect(radio('Video Pipeline Mode', 'Original')).toHaveAttribute('aria-checked', 'true'));
    expect(extendCard()).toBeNull();
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toMatchObject({ stage_id: 'st-pano.mp4', upscale_engine: 'fast', upscale_only: 'true' });
  });

  it('pre-selects a square 360 file as a top-bottom eye pair and posts it in 3D', async () => {
    mocks.post.mockResolvedValue({ meta: { title: 'pano-tb' }, rel_path: 'uploads/p.mp4', media_url: '/m' });
    renderPage();
    await pick(['pano-tb.mp4']);
    await waitFor(() => isView('360° TB'));
    expect(layoutOpt('TB')).toHaveTextContent('SUGGESTED');
    // Shown flat, a square frame suggests no eye pair, and 3D follows the suggestion until picked.
    fireEvent.click(viewOpt('FLAT'));
    isView('FLAT 2D');
    expect(screen.queryByText('SUGGESTED')).toBeNull();
    fireEvent.click(viewOpt('360°'));
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ stage_id: 'st-pano-tb.mp4', stereo_layout: 'tb', projection: 'equirect360' });
  });

  it('keeps a Cloud AI pick for a 3D file and quotes and makes it in its layout', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-up-sbs' });
    renderPage();
    await pick(['portrait.mp4']);
    await waitFor(() => radio('Upscale Engine', 'Cloud AI'));
    fireEvent.click(radio('Upscale Engine', 'Cloud AI'));
    await pick(['sbs.mp4']);
    fireEvent.click(await screen.findByRole('button', { name: 'Open sbs.mp4' }));
    await waitFor(() => isView('FLAT SBS'));
    expect(radio('Upscale Engine', 'Cloud AI')).toHaveAttribute('aria-checked', 'true');
    // The quote names the layout, so the server prices both eyes.
    await waitFor(() => expect(mocks.quote.mock.calls.some(([, stageId]) => stageId === 'st-sbs.mp4')).toBe(true));
    const [kind, , parameters] = mocks.quote.mock.calls.filter(([, stageId]) => stageId === 'st-sbs.mp4').at(-1);
    expect([kind, parameters.stereo_layout, parameters.upscale_engine, parameters.upscale_only]).toEqual(['video', 'sbs', 'fal', true]);
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1])).toMatchObject({
      stage_id: 'st-sbs.mp4', upscale_engine: 'fal', upscale_only: 'true', stereo_layout: 'sbs',
      payment_source: 'credits', quote_id: 'q-st-sbs.mp4',
    });
  });

  it('upscales a 360 eye pair whole and posts the result in its layout', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-up-tb' });
    mocks.post.mockResolvedValue({ meta: { title: 'pano-tb' }, rel_path: 'uploads/p.mp4', media_url: '/m' });
    renderPage();
    await pick(['pano-tb.mp4']);
    await waitFor(() => isView('360° TB'));
    expect(radio('Upscale Engine', 'Cloud AI')).toBeInTheDocument();
    fireEvent.click(radio('Upscale Engine', 'Fast'));
    expect(extendCard()).toBeNull();
    fireEvent.click(renderButton());
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(formObject(mocks.form.mock.calls[0][1]))
      .toMatchObject({ stage_id: 'st-pano-tb.mp4', upscale_engine: 'fast', upscale_only: 'true', stereo_layout: 'tb', projection: 'equirect360' });
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-up-tb' }));
    await waitFor(() => isView('360° TB'));
    for (const name of ['2D', 'SBS']) {
      expect(layoutOpt(name)).toHaveAttribute('aria-disabled', 'true');
      expect(layoutOpt(name)).toHaveAccessibleDescription('This upscale keeps its 3D layout.');
    }
    expect(layoutOpt('TB')).not.toHaveAttribute('aria-disabled');
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(1));
    expect(mocks.post.mock.calls[0][1]).toMatchObject({ job_id: 'job-up-tb', stereo_layout: 'tb', projection: 'equirect360' });
  });

  it('pre-selects a 4:1 360 file as a side-by-side eye pair', async () => {
    renderPage();
    await pick(['pano-sbs.mp4']);
    await waitFor(() => isView('360° SBS'));
    expect(layoutOpt('SBS')).toHaveTextContent('SUGGESTED');
  });
});

describe('UploadPage — MAKE 3D', () => {
  // POST /api/stereo/convert answers a job; publish answers a post.
  const answer = (convertJobId) => mocks.post.mockImplementation(async (path) => (
    path === '/api/stereo/convert'
      ? { job_id: convertJobId, status: 'queued', kind: 'image', payment_source: 'local' }
      : { meta: { title: 'square' }, rel_path: 'uploads/x.jpg', media_url: '/m' }
  ));
  const make3d = () => screen.getByRole('button', { name: 'Make 3D' });

  it('turns a square image into side-by-side 3D and posts that render', async () => {
    mocks.features = { stereo_convert: true };
    answer('job-3d-img');
    renderPage();
    await pick(['square.png']);
    await screen.findByText('ALREADY 1:1');
    fireEvent.click(make3d());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/stereo/convert', { kind: 'image', stage_id: 'st-square.png' }));
    // Running: nothing can be posted yet, and it cannot be started twice.
    await waitFor(() => expect(postButton()).toBeDisabled());
    expect(screen.queryByRole('button', { name: 'Make 3D' })).toBeNull();

    fireEvent.click(button('FINISH job-3d-img'));
    const left = await screen.findByAltText('3D result for square.png (left eye)');
    expect(left).toHaveAttribute('src', '/api/jobs/job-3d-img/download');
    expect(left).toHaveClass('sx-stereo-sbs');
    expect(radio('Stage view', '3D')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('3D SIDE-BY-SIDE · LEFT EYE')).toBeInTheDocument();
    expect(within(button('Open square.png').closest('li')).getByRole('img', { name: '3D' })).toBeInTheDocument();

    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    const [path, body] = mocks.post.mock.calls[1];
    expect(path).toBe('/api/uploads/publish');
    expect(body).toMatchObject({ kind: 'image', job_id: 'job-3d-img', stereo_layout: 'sbs' });
    expect(body.stage_id).toBeUndefined();
  });

  it('labels a 3D video result as H.264, not as an HEVC master', async () => {
    mocks.features = { stereo_convert: true };
    answer('job-3d-vid');
    renderPage();
    await pick(['square.mp4']);
    await screen.findByText('ALREADY 1:1');
    fireEvent.click(make3d());
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-3d-vid' }));
    expect(await screen.findByText('3D SIDE-BY-SIDE · LEFT EYE')).toBeInTheDocument();
    expect(screen.getByText('3D H.264')).toBeInTheDocument();
    expect(screen.queryByText(/HEVC MASTER/)).toBeNull();
  });

  it('makes a finished square result 3D and posts the 3D render', async () => {
    mocks.features = { stereo_convert: true };
    mocks.form.mockResolvedValue({ job_id: 'job-ext' });
    answer('job-3d-ext');
    renderPage();
    await pick(['wide.png']);
    fireEvent.click(await screen.findByRole('button', { name: /^Fill/ }));
    await waitFor(() => expect(mocks.form).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: 'Make 3D' })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-ext' }));
    expect(await screen.findByAltText('Rendered result for wide.png')).toBeInTheDocument();

    fireEvent.click(make3d());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/stereo/convert', { kind: 'image', job_id: 'job-ext' }));
    await waitFor(() => expect(postButton()).toBeDisabled());
    fireEvent.click(button('FINISH job-3d-ext'));
    expect(await screen.findByAltText('3D result for wide.png (left eye)')).toHaveAttribute('src', '/api/jobs/job-3d-ext/download');

    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
    expect(mocks.post.mock.calls[1][1]).toMatchObject({ kind: 'image', job_id: 'job-3d-ext', stereo_layout: 'sbs' });
  });

  it('shows why a start failed, and posts the flat file again once the 3D render is removed', async () => {
    mocks.features = { stereo_convert: true };
    answer('job-3d-img');
    mocks.post.mockRejectedValueOnce(Object.assign(new Error('3D conversion is not installed on this server.'), { status: 503, code: 'STEREO_CONVERT_UNAVAILABLE' }));
    renderPage();
    await pick(['square.png']);
    await screen.findByText('ALREADY 1:1');
    fireEvent.click(make3d());
    expect(await screen.findByText('MAKE 3D is not available on this server right now.')).toBeInTheDocument();
    expect(make3d()).toBeEnabled();

    fireEvent.click(make3d());
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-3d-img' }));
    await screen.findByAltText('3D result for square.png (left eye)');
    expect(screen.queryByText('MAKE 3D is not available on this server right now.')).toBeNull();

    fireEvent.click(button('Remove 3D'));
    expect(screen.getByAltText('square.png')).toBeInTheDocument();
    expect(radio('Stage view', 'EXTENDED')).toBeDisabled();
    fireEvent.click(postButton());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(3));
    const body = mocks.post.mock.calls[2][1];
    expect(body).toMatchObject({ kind: 'image', stage_id: 'st-square.png' });
    expect(body.job_id).toBeUndefined();
    expect(body.stereo_layout).toBeUndefined();
  });

  it('is not offered when the server cannot convert', async () => {
    renderPage();
    await pick(['square.png']);
    await screen.findByText('ALREADY 1:1');
    expect(screen.queryByRole('button', { name: 'Make 3D' })).toBeNull();
  });
});

describe('UploadPage — depth version for VR', () => {
  // Each depth job is named after its source; a source named in failOn fails,
  // and one named in skipOn is a shape the server does not make depth for.
  let failOn;
  let skipOn;
  const answer = () => mocks.post.mockImplementation(async (path, body) => (
    path === '/api/stereo/convert' && skipOn === (body.stage_id || body.job_id)
      ? { job_id: null, status: 'skipped', code: 'UNSUPPORTED_SHAPE', message: 'Not a 1:1, 16:9 or 9:16 file.' }
      : path === '/api/stereo/convert'
      ? { job_id: `job-sp-${body.stage_id || body.job_id}${failOn === (body.stage_id || body.job_id) ? '-fail' : ''}`, status: 'queued' }
      : { meta: { title: 'x' }, rel_path: 'uploads/x.jpg', media_url: '/m' }
  ));
  const convertCalls = () => mocks.post.mock.calls.filter(([path]) => path === '/api/stereo/convert');
  const publishBody = () => mocks.post.mock.calls.find(([path]) => path === '/api/uploads/publish')?.[1];
  const addDepth = () => screen.findByRole('button', { name: /ADD DEPTH FOR VR/ });

  beforeEach(() => {
    failOn = null;
    skipOn = null;
    mocks.features = { spatial_default: true, stereo_convert: true };
    answer();
  });

  it('makes the depth version once asked and publishes it beside the 2D file', async () => {
    renderPage();
    await pick(['square.png']);
    await waitFor(() => expect(postButton()).toBeEnabled());
    expect(convertCalls()).toHaveLength(0);
    fireEvent.click(await addDepth());
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/stereo/convert', { kind: 'image', depth_pack: true, stage_id: 'st-square.png' }));
    expect(postButton()).toBeDisabled();
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-sp-st-square.png' }));
    await waitFor(() => expect(postButton()).toBeEnabled());
    expect(screen.getByText('The depth version is ready. It posts beside the 2D file.')).toBeInTheDocument();
    fireEvent.click(postButton());
    await waitFor(() => expect(publishBody()).toMatchObject({ stage_id: 'st-square.png', spatial_job_ids: ['job-sp-st-square.png'] }));
  });

  it('publishes 2D only when the depth job fails', async () => {
    failOn = 'st-square.mp4';
    renderPage();
    await pick(['square.mp4']);
    fireEvent.click(await addDepth());
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-sp-st-square.mp4-fail' }));
    expect(await screen.findByText('DEPTH VERSION FAILED — THE POST IS 2D ONLY')).toBeInTheDocument();
    fireEvent.click(postButton());
    await waitFor(() => expect(publishBody()).toBeDefined());
    expect(publishBody().spatial_job_ids).toBeUndefined();
  });

  it('publishes 2D only when the server skips an unsupported shape', async () => {
    skipOn = 'st-square.png';
    renderPage();
    await pick(['square.png']);
    fireEvent.click(await addDepth());
    expect(await screen.findByText(/Depth versions take 1:1, 16:9 or 9:16 files only/)).toBeInTheDocument();
    await waitFor(() => expect(postButton()).toBeEnabled());
    fireEvent.click(postButton());
    await waitFor(() => expect(publishBody()).toBeDefined());
    expect(publishBody().spatial_job_ids).toBeUndefined();
  });

  it('publishes 2D only when the depth is removed', async () => {
    renderPage();
    await pick(['square.png']);
    fireEvent.click(await addDepth());
    expect(postButton()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /REMOVE DEPTH/ }));
    expect(postButton()).toBeEnabled();
    fireEvent.click(postButton());
    await waitFor(() => expect(publishBody()).toBeDefined());
    expect(publishBody().spatial_job_ids).toBeUndefined();
  });

  it('starts nothing for files that are only on the shelf', async () => {
    renderPage();
    await pick(['a.png', 'b.png']);
    await screen.findByRole('button', { name: 'Open a.png' });
    expect(convertCalls()).toHaveLength(0);
  });

  it('runs one slide at a time and keeps finished slides through a removal', async () => {
    renderPage();
    await pick(['a.png', 'b.png', 'c.png']);
    fireEvent.click(await screen.findByRole('button', { name: 'Post 3 as one' }));
    fireEvent.click(await addDepth());
    await waitFor(() => expect(convertCalls()).toHaveLength(1));
    expect(convertCalls()[0][1]).toEqual({ kind: 'image', depth_pack: true, stage_id: 'st-a.png' });
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-sp-st-a.png' }));
    await waitFor(() => expect(convertCalls()).toHaveLength(2));
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-sp-st-b.png' }));
    await waitFor(() => expect(convertCalls()).toHaveLength(3));
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-sp-st-c.png' }));
    fireEvent.click(button('Remove b.png'));
    await waitFor(() => expect(postButton()).toBeEnabled());
    fireEvent.click(postButton());
    await waitFor(() => expect(publishBody()).toBeDefined());
    expect(publishBody()).toMatchObject({ extra_stage_ids: ['st-c.png'], spatial_job_ids: ['job-sp-st-a.png', 'job-sp-st-c.png'] });
    expect(convertCalls()).toHaveLength(3);
  });

  it('waits for the square result and converts that result', async () => {
    mocks.form.mockResolvedValue({ job_id: 'job-ext' });
    renderPage();
    await pick(['wide.png']);
    fireEvent.click(await screen.findByRole('button', { name: /^Fill/ }));
    expect(convertCalls()).toHaveLength(0);
    fireEvent.click(await screen.findByRole('button', { name: 'FINISH job-ext' }));
    fireEvent.click(await addDepth());
    await waitFor(() => expect(convertCalls()).toHaveLength(1));
    expect(convertCalls()[0][1]).toEqual({ kind: 'image', depth_pack: true, job_id: 'job-ext' });
  });

  it('is not made for as-is stereo posts', async () => {
    renderPage();
    await pick(['eyes1.png']);
    await waitFor(() => isView('FLAT SBS'));
    expect(screen.queryByRole('button', { name: /ADD DEPTH FOR VR/ })).toBeNull();
    expect(convertCalls()).toHaveLength(0);
  });
});

describe('UploadPage — files being added', () => {
  it('shows a tile per file with its upload share, then that the server is working on it', async () => {
    let reportShare;
    let finish;
    mocks.upload.mockImplementation((_path, file, _field, { onProgress }) => {
      reportShare = onProgress;
      return new Promise((resolve) => { finish = () => resolve({ ...META[file.name] }); });
    });
    renderPage();
    await pick(['wide.png']);
    const ring = await screen.findByRole('progressbar', { name: 'Uploading wide.png' });
    expect(ring).toHaveAttribute('aria-valuenow', '0');
    act(() => reportShare(0.42));
    expect(ring).toHaveAttribute('aria-valuenow', '42');
    expect(screen.getByText('42%')).toBeInTheDocument();
    act(() => reportShare(1));
    // Every byte is sent: the server converts and reads the file, with no share to show.
    const working = screen.getByRole('progressbar', { name: 'Processing wide.png' });
    expect(working).not.toHaveAttribute('aria-valuenow');
    expect(screen.getByText('Processing…')).toBeInTheDocument();
    await act(async () => finish());
    await waitFor(() => expect(screen.queryByRole('progressbar', { name: /wide\.png/ })).toBeNull());
    expect(screen.getByRole('button', { name: 'Open wide.png' })).toBeInTheDocument();
  });

  it('takes the tile away when a file cannot be added', async () => {
    mocks.upload.mockRejectedValue(new Error('Too big.'));
    renderPage();
    await pick(['wide.png']);
    expect(await screen.findByText(/Could not add wide\.png/)).toBeInTheDocument();
    expect(screen.queryByRole('progressbar', { name: /wide\.png/ })).toBeNull();
  });
});
