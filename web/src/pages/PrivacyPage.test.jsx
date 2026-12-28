import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import PrivacyPage from './PrivacyPage.jsx';
import { LEGAL } from '../components/legal/LegalKit.jsx';

afterEach(cleanup);

const renderPrivacy = () => render(<MemoryRouter><PrivacyPage /></MemoryRouter>);

describe('PrivacyPage', () => {
  it('renders the title and every numbered section in order', () => {
    renderPrivacy();
    expect(screen.getByRole('heading', { level: 1, name: 'PRIVACY POLICY' })).toBeInTheDocument();
    const numbers = screen.getAllByRole('heading', { level: 2 }).map((h) => parseInt(h.textContent, 10));
    expect(numbers).toEqual(numbers.map((_, i) => i + 1));
  });

  it('states the retention and cookie facts the server enforces', () => {
    renderPrivacy();
    // SX_SESSION_DAYS default, anonymous viewer and device cookie max_age, rate-limit pruning (server/social/auth.py).
    expect(screen.getByText(/It lasts up to 30 days/)).toBeInTheDocument();
    expect(screen.getAllByText(/It lasts 1 year/)).toHaveLength(2);
    expect(screen.getByText('2 days.')).toBeInTheDocument();
    expect(screen.getByText(/we never receive or store them/)).toBeInTheDocument();
    expect(screen.getByText(/not end-to-end/)).toBeInTheDocument();
  });

  it('says a deleted account\'s messages are hidden but kept for moderation', () => {
    renderPrivacy();
    expect(screen.getByText(/Messages you sent are hidden from the people you talked with\. We keep them for moderation and safety\./)).toBeInTheDocument();
    expect(screen.queryByText(/stay visible/)).not.toBeInTheDocument();
  });

  it('discloses that published originals keep their photo metadata', () => {
    renderPrivacy();
    expect(screen.getByText(/this metadata can be visible to people who download it/)).toBeInTheDocument();
  });

  it('lists every third-party processor in the providers section', () => {
    renderPrivacy();
    const providers = screen.getByRole('heading', { level: 2, name: /^4\./ }).closest('section');
    const names = Array.from(providers.querySelectorAll('li > strong')).map((n) => n.textContent);
    for (const name of ['fal.ai', 'Cloudflare', 'OVHcloud', 'Sentry']) {
      expect(names.some((n) => n.includes(name))).toBe(true);
    }
    expect(providers).toHaveTextContent(/Cloudflare Tunnel carries all traffic/);
    expect(providers).toHaveTextContent(/Cloudflare R2 stores published photos and videos/);
    expect(providers).toHaveTextContent(/Local processing does not send your media to fal\.ai/);
  });

  it('says that the web app and the VR player send error reports, and what stays out of them', () => {
    renderPrivacy();
    expect(screen.queryByText(/not used in the web app/)).not.toBeInTheDocument();
    expect(screen.getByText(/web app or the VR player crashes/)).toHaveTextContent(/not your account ID, IP address, cookies, search terms or message content/);
  });

  it('keeps the statement that VR pose data never leaves the device', () => {
    renderPrivacy();
    expect(screen.getByText(/uses your headset and hand position only on your device/)).toBeInTheDocument();
    expect(screen.getByText(/We do not send or store this data/)).toBeInTheDocument();
  });

  it('links to the Terms and highlights unfilled legal values', () => {
    renderPrivacy();
    expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms');
    const unfilled = Object.values(LEGAL).filter((v) => typeof v === 'string' && v.startsWith('['));
    for (const value of unfilled) {
      for (const node of screen.queryAllByText(value)) expect(node.tagName).toBe('MARK');
    }
    expect(screen.getAllByText(LEGAL.privacyEmail).length).toBeGreaterThan(0);
  });
});
