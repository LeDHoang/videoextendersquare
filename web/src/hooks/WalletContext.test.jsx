import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client.js';
import { WalletProvider, useWallet } from './WalletContext.jsx';

vi.mock('../api/client.js', () => ({
  api: { get: vi.fn(async () => ({ available_credits: 5 })) },
}));

const auth = vi.hoisted(() => ({ user: { id: 'usr-1' } }));

vi.mock('./AuthContext.jsx', () => ({
  useAuth: () => auth,
}));

function Probe() {
  const { lastAward } = useWallet();
  return <div data-testid="award">{lastAward ? `${lastAward.amount}:${lastAward.jackpot}` : 'none'}</div>;
}

describe('WalletContext reel awards', () => {
  afterEach(() => cleanup());

  it('records the amount and jackpot tier from the reels player message', async () => {
    render(<WalletProvider><Probe /></WalletProvider>);
    expect(screen.getByTestId('award').textContent).toBe('none');

    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: window.location.origin,
        data: { type: 'echo:credits-awarded', credits_awarded_amount: 50, jackpot: 'mega' },
      }));
    });
    await waitFor(() => expect(screen.getByTestId('award').textContent).toBe('50:mega'));
  });

  it('ignores award messages from other origins', () => {
    render(<WalletProvider><Probe /></WalletProvider>);
    act(() => {
      window.dispatchEvent(new MessageEvent('message', {
        origin: 'https://evil.example',
        data: { type: 'echo:credits-awarded', credits_awarded_amount: 50, jackpot: 'mega' },
      }));
    });
    expect(screen.getByTestId('award').textContent).toBe('none');
  });
});

describe('WalletContext fal key', () => {
  beforeEach(() => vi.mocked(api.get).mockClear());
  afterEach(() => cleanup());

  const falKeyCalls = () => vi.mocked(api.get).mock.calls.filter(([path]) => path === '/api/account/fal-key').length;
  const walletCalls = () => vi.mocked(api.get).mock.calls.filter(([path]) => path === '/api/billing/wallet').length;

  function KeyProbe({ withFalKey }) {
    const { refresh } = useWallet({ withFalKey });
    return <button type="button" onClick={() => refresh({ silent: true })}>refresh</button>;
  }

  it('loads the wallet but not the fal key on a page that does not show it', async () => {
    render(<WalletProvider><KeyProbe withFalKey={false} /></WalletProvider>);
    await waitFor(() => expect(walletCalls()).toBe(1));
    expect(falKeyCalls()).toBe(0);
  });

  it('loads the fal key once a consumer shows it, and on each refresh after', async () => {
    const { rerender } = render(<WalletProvider><KeyProbe withFalKey={false} /></WalletProvider>);
    await waitFor(() => expect(walletCalls()).toBe(1));
    rerender(<WalletProvider><KeyProbe withFalKey /></WalletProvider>);
    await waitFor(() => expect(falKeyCalls()).toBe(1));
    act(() => screen.getByText('refresh').click());
    await waitFor(() => expect(falKeyCalls()).toBe(2));
    expect(walletCalls()).toBe(2);
  });
});

describe('WalletContext daily credits', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-27T20:00:00Z') });
    vi.mocked(api.get).mockClear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.mocked(api.get).mockImplementation(async () => ({ available_credits: 5 }));
  });

  const walletCalls = () => vi.mocked(api.get).mock.calls.filter(([path]) => path === '/api/billing/wallet').length;
  const comeBack = () => act(async () => { document.dispatchEvent(new Event('visibilitychange')); });

  it('asks for the new balance when the user comes back on a new UTC day', async () => {
    vi.mocked(api.get).mockImplementation(async () => ({ available_credits: 5, daily_offer: { credits: 500, until: '2027-01-07' } }));
    render(<WalletProvider><Probe /></WalletProvider>);
    await waitFor(() => expect(walletCalls()).toBe(1));
    await comeBack();
    expect(walletCalls()).toBe(1);
    vi.setSystemTime(new Date('2026-12-28T00:01:00Z'));
    await comeBack();
    expect(walletCalls()).toBe(2);
    await comeBack();
    expect(walletCalls()).toBe(2);
  });

  it('does not ask again while no offer runs', async () => {
    render(<WalletProvider><Probe /></WalletProvider>);
    await waitFor(() => expect(walletCalls()).toBe(1));
    vi.setSystemTime(new Date('2026-12-28T00:01:00Z'));
    await comeBack();
    expect(walletCalls()).toBe(1);
  });
});
