import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CloudFundingPanel from './CloudFundingPanel.jsx';

const mocks = vi.hoisted(() => ({
  user: { id: 'viewer-id' },
  wallet: { available_credits: 3 },
  catalog: { credits_enabled: true },
  falKey: { configured: true, hint: '••••1234' },
}));

vi.mock('../../hooks/AuthContext.jsx', () => ({
  useAuth: () => ({ user: mocks.user }),
}));

vi.mock('../../hooks/WalletContext.jsx', () => ({
  useWallet: () => ({ wallet: mocks.wallet, catalog: mocks.catalog, falKey: mocks.falKey }),
}));

const quoteState = {
  loading: false,
  error: '',
  totalCredits: 5,
  totalProviderUsd: 0.035,
  quotes: [{ quote_id: 'quote-1' }],
};

describe('CloudFundingPanel', () => {
  afterEach(cleanup);

  beforeEach(() => {
    mocks.user = { id: 'viewer-id' };
    mocks.wallet = { available_credits: 3 };
    mocks.catalog = { credits_enabled: true };
    mocks.falKey = { configured: true, hint: '••••1234' };
  });

  it('shows insufficient balance and switches to the personal Fal key', async () => {
    const onChange = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <CloudFundingPanel
          required
          paymentSource="credits"
          onChange={onChange}
          quoteState={quoteState}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('NOT ENOUGH CREDITS')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'ADD CREDITS' })).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'MY FAL KEY' }));
    expect(onChange).toHaveBeenCalledWith('byok');
  });

  it('shows estimates while ECHO credits are disabled, without the insufficient warning', () => {
    mocks.catalog = { credits_enabled: false };
    render(
      <MemoryRouter>
        <CloudFundingPanel
          required
          paymentSource="credits"
          onChange={() => {}}
          quoteState={{ ...quoteState, estimate: true, quotes: [{ quote_id: null, estimate: true }] }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText((_, el) => el?.classList.contains('sx-cost-amount') && el.textContent.replace(/\s+/g, ' ').trim() === '≈ 5 credits')).toBeInTheDocument();
    expect(screen.getByText(/Estimated cost/)).toBeInTheDocument();
    expect(screen.getByText(/CREDITS ARE OFF HERE/)).toBeInTheDocument();
    expect(screen.queryByText('NOT ENOUGH CREDITS')).toBeNull();
  });

  it('discloses that cloud uploads go to fal.ai, and stays silent for local processing', () => {
    const { unmount } = render(
      <MemoryRouter>
        <CloudFundingPanel required paymentSource="credits" onChange={() => {}} quoteState={quoteState} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('fal-disclosure')).toHaveTextContent(/uploads and settings go to fal\.ai, a third-party AI provider/);
    expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy');
    unmount();

    mocks.user = null;
    render(
      <MemoryRouter>
        <CloudFundingPanel required paymentSource="credits" onChange={() => {}} quoteState={quoteState} />
      </MemoryRouter>,
    );
    expect(screen.getByTestId('fal-disclosure')).toBeInTheDocument();
    cleanup();

    render(
      <MemoryRouter>
        <CloudFundingPanel required={false} paymentSource="credits" onChange={() => {}} quoteState={quoteState} />
      </MemoryRouter>,
    );
    expect(screen.queryByTestId('fal-disclosure')).toBeNull();
  });

  it('shows the provider estimate when paying with MY FAL KEY', () => {
    render(
      <MemoryRouter>
        <CloudFundingPanel
          required
          paymentSource="byok"
          onChange={() => {}}
          quoteState={quoteState}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('$0.035')).toBeInTheDocument();
    expect(screen.getByText('your fal key ••••1234')).toBeInTheDocument();
  });

  it('marks approximate estimates', () => {
    render(
      <MemoryRouter>
        <CloudFundingPanel
          required
          paymentSource="byok"
          onChange={() => {}}
          quoteState={{ ...quoteState, approximate: true }}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText('≈ $0.035')).toBeInTheDocument();
  });

  it('hides the provider estimate in BYOK mode when nothing was priced', () => {
    render(
      <MemoryRouter>
        <CloudFundingPanel
          required
          paymentSource="byok"
          onChange={() => {}}
          quoteState={{ ...quoteState, quotes: [], totalProviderUsd: 0 }}
          byokOnly
        />
      </MemoryRouter>,
    );

    expect(screen.queryByText(/^Cost/)).toBeNull();
  });

  it('locks credit selection for BYOK-only models', () => {
    render(
      <MemoryRouter>
        <CloudFundingPanel
          required
          paymentSource="byok"
          onChange={() => {}}
          quoteState={quoteState}
          byokOnly
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('radio', { name: 'ECHO CREDITS' })).toBeDisabled();
    expect(screen.getByRole('radio', { name: 'MY FAL KEY' })).not.toBeDisabled();
    expect(screen.getByText(/NEEDS YOUR OWN FAL KEY/)).toBeInTheDocument();
  });

  it('shows the BYOK notice even before the automatic switch lands on credits', () => {
    render(
      <MemoryRouter>
        <CloudFundingPanel
          required
          paymentSource="credits"
          onChange={() => {}}
          quoteState={quoteState}
          byokOnly
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole('radio', { name: 'ECHO CREDITS' })).toBeDisabled();
    expect(screen.getByText(/NEEDS YOUR OWN FAL KEY/)).toBeInTheDocument();
  });
});
