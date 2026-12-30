import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PricingPage from './PricingPage.jsx';

const mocks = vi.hoisted(() => ({ apiGet: vi.fn(), auth: { user: null, loading: false } }));

vi.mock('../api/client.js', () => ({ api: { get: (...args) => mocks.apiGet(...args) } }));
vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => mocks.auth }));

const PACKS = [
  { id: 'starter', label: '500 Credits', amount_cents: 500, currency: 'usd', credits: 500, configured: true },
  { id: 'plus', label: '1,050 Credits', amount_cents: 1000, currency: 'usd', credits: 1050, configured: true },
  { id: 'creator', label: '2,750 Credits', amount_cents: 2500, currency: 'usd', credits: 2750, configured: true },
];

const EXAMPLES = {
  reference: { video: { width: 1080, height: 1920, seconds: 10, fps: 30, frames: 300 }, image: { width: 1080, height: 1920 } },
  examples: [
    { task: 'video_extend', model: 'fal-ai/ltx-2.3-quality/outpaint', label: 'LTX 2.3 Quality', option: '720p', credits: 41, usd: '0.41' },
    { task: 'video_extend', model: 'minimax/h3-max/reframe-video', label: 'MiniMax H3 Max Reframe', option: '768p', credits: 108, usd: '1.08' },
    { task: 'video_upscale', model: 'fal-ai/bytedance-upscaler/upscale/video', label: 'Bytedance Upscaler', option: '2k', credits: 20, usd: '0.20' },
    { task: 'video_extend_plus', model: 'echo/extend-plus-180-4k', label: 'Extend+ 4K 180°', option: '', credits: 100, usd: '1.00' },
    { task: 'image_extend', model: 'fal-ai/image-apps-v2/outpaint', label: 'Image Apps Outpaint', option: '', credits: 10, usd: '0.10' },
  ],
};

function serve({ catalog = { credits_enabled: true, stripe_enabled: true, packs: PACKS }, examples = EXAMPLES } = {}) {
  mocks.apiGet.mockImplementation((path) => {
    if (path === '/api/billing/catalog') return catalog instanceof Error ? Promise.reject(catalog) : Promise.resolve(catalog);
    if (path === '/api/billing/price-examples') return examples instanceof Error ? Promise.reject(examples) : Promise.resolve(examples);
    return Promise.reject(new Error('unexpected ' + path));
  });
}

const renderPage = () => render(<MemoryRouter><PricingPage /></MemoryRouter>);

beforeEach(() => {
  mocks.apiGet.mockReset();
  mocks.auth = { user: null, loading: false };
});
afterEach(cleanup);

describe('PricingPage', () => {
  it('says what is free and lists the packs with their prices', async () => {
    serve();
    renderPage();
    expect(screen.getByRole('heading', { level: 1, name: 'Pricing' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Free' })).toBeInTheDocument();
    const packs = await screen.findAllByTestId('pricing-pack');
    expect(packs).toHaveLength(3);
    expect(packs[0]).toHaveTextContent('$5');
    expect(packs[0]).toHaveTextContent('500 credits');
    expect(packs[1]).toHaveTextContent('+50 bonus');
    expect(packs[2]).toHaveTextContent('+250 bonus');
  });

  it('sends signed-out visitors to sign up before buying', async () => {
    serve();
    renderPage();
    const [starter] = await screen.findAllByTestId('pricing-pack');
    expect(within(starter).getByRole('link', { name: /Get started/ })).toHaveAttribute('href', '/signup?next=%2Fwallet%23add-credits');
  });

  it('sends signed-in users to the wallet to buy', async () => {
    mocks.auth = { user: { id: 'u1', username: 'echodev' }, loading: false };
    serve();
    renderPage();
    const [starter] = await screen.findAllByTestId('pricing-pack');
    expect(within(starter).getByRole('link', { name: /Buy/ })).toHaveAttribute('href', '/wallet#add-credits');
  });

  it('shows the packs without a buy link while purchases are off', async () => {
    serve({ catalog: { credits_enabled: false, stripe_enabled: false, packs: PACKS } });
    renderPage();
    const packs = await screen.findAllByTestId('pricing-pack');
    expect(packs).toHaveLength(3);
    expect(within(packs[0]).queryByRole('link')).toBeNull();
    expect(screen.getByText(/Buying credits opens soon/)).toBeInTheDocument();
  });

  it('lists each example job with its credits and dollar value', async () => {
    serve();
    renderPage();
    const video = await screen.findByRole('region', { name: 'Widen a video' });
    expect(video).toHaveTextContent('10 s vertical clip (1080×1920) filled to square');
    const rows = within(video).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('LTX 2.3 Quality');
    expect(rows[0]).toHaveTextContent('720p');
    expect(rows[0]).toHaveTextContent('41 credits');
    expect(rows[0]).toHaveTextContent('$0.41');
    expect(rows[1]).toHaveTextContent('108 credits');
    const upscale = screen.getByRole('region', { name: 'Upscale a video' });
    expect(upscale).toHaveTextContent('2K');
    const vr = screen.getByRole('region', { name: 'Make a 180° VR video' });
    expect(vr).toHaveTextContent('Any clip of 1–15 s, one flat price, delivered in 4K');
    expect(vr).toHaveTextContent('Extend+ 4K 180°');
    expect(vr).toHaveTextContent('100 credits');
    expect(vr).toHaveTextContent('$1.00');
    expect(screen.getByRole('region', { name: 'Widen a photo' })).toHaveTextContent('10 credits');
    expect(screen.queryByRole('region', { name: 'Upscale a photo' })).toBeNull();
  });

  it('keeps the packs when the examples fail to load', async () => {
    serve({ examples: new Error('down') });
    renderPage();
    expect(await screen.findByText(/Example prices couldn't load/)).toBeInTheDocument();
    expect(await screen.findAllByTestId('pricing-pack')).toHaveLength(3);
  });
});
