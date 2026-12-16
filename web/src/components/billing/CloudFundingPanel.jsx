import { Link, useNavigate } from 'react-router-dom';
import { Button, Segmented } from '../ui/controls.jsx';
import { Eyebrow, GatedReason } from '../ui/primitives.jsx';
import { IndustrialCreditsIcon } from '../icons/index.jsx';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { useWallet } from '../../hooks/WalletContext.jsx';

const OPTIONS = ['ECHO CREDITS', 'MY FAL KEY'];

// A credit amount as the coin and the number; screen readers still hear "N credits".
function Credits({ value }) {
  return (
    <span className="sx-cost-credits">
      <IndustrialCreditsIcon className="sx-cost-coin" aria-hidden="true" />
      {value}
      <span className="sx-sr-only"> credits</span>
    </span>
  );
}

// Third-party processing disclosure. Shown with every cloud-mode panel, which each page renders
// directly above its render/submit button (ImagePage, VideoPage, the Upload page's OptionsPanel).
export function FalDisclosure() {
  return (
    <p className="sx-cost-disclosure" data-testid="fal-disclosure">
      Your uploads and settings go to fal.ai, a third-party AI provider, to make the result.{' '}
      <Link to="/privacy">Privacy Policy</Link>
    </p>
  );
}

// `extendPlus`: our own GPU makes it, so credits are the only way to pay and fal.ai is not involved.
// `titled={false}`: the caller already heads the panel (the Upload dialog's "Pay with" step).
export default function CloudFundingPanel({ required, paymentSource, onChange, quoteState, byokOnly = false, extendPlus = false, titled = true }) {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { wallet, catalog, catalogStatus, falKey } = useWallet({ withFalKey: true });
  if (!required) return <GatedReason>LOCAL PROCESSING · NO CREDITS REQUIRED</GatedReason>;
  const totalCredits = Number(quoteState.totalCredits ?? 0);
  const totalProviderUsd = Number(quoteState.totalProviderUsd ?? 0);
  const quotes = quoteState.quotes ?? [];
  // Credits disabled: the numbers are estimates from the same pricing, shown
  // for information only (nothing can be charged in credits).
  const estimateOnly = Boolean(quoteState.estimate);
  const creditsOn = Boolean(catalog?.credits_enabled);
  const insufficient = Number(wallet?.available_credits || 0) < totalCredits;
  // Approximate: a stage whose provider output is not deterministic (e.g. Luma
  // feeding SeedVR) was priced with an assumed frame count.
  const approx = quoteState.approximate ? '≈ ' : '';
  // Credits off: the credit figure is only an estimate; the fal price is not affected.
  const approxCredits = approx || (estimateOnly ? '≈ ' : '');
  const items = quotes.length > 1 ? ` for ${quotes.length} files` : '';
  const balance = wallet?.available_credits;
  const after = Number(balance) - totalCredits;

  const selected = paymentSource === 'byok' ? OPTIONS[1] : OPTIONS[0];
  return (
    <div className="sx-cost-panel">
      {titled ? <Eyebrow>PAY WITH</Eyebrow> : null}
      {byokOnly ? <GatedReason>THIS MODEL NEEDS YOUR OWN FAL KEY</GatedReason> : null}
      {user && !extendPlus ? (
        <Segmented
          options={OPTIONS}
          value={selected}
          onChange={(value) => onChange(value === OPTIONS[1] ? 'byok' : 'credits')}
          disabledOptions={byokOnly ? [OPTIONS[0]] : []}
          ariaLabel="Cloud payment source"
        />
      ) : !user ? (
        <Button variant="primary" onClick={() => navigate('/login?next=' + encodeURIComponent(window.location.pathname))}>SIGN IN FOR CLOUD PROCESSING</Button>
      ) : null}
      {paymentSource === 'credits' && user ? (
        <div className="sx-cost-summary">
          <div className="sx-cost-line">
            <span>{estimateOnly ? 'Estimated cost' : 'Cost'}{items}</span>
            <strong className="sx-cost-amount">{quoteState.loading ? '…' : <>{approxCredits}<Credits value={totalCredits} /></>}</strong>
          </div>
          <div className="sx-cost-line sx-cost-line-sub">
            <span>Balance</span>
            <span>
              {balance != null ? <Credits value={balance} /> : '—'}
              {creditsOn && !quoteState.loading && quotes.length > 0 && !insufficient ? <> → <Credits value={after} /> after</> : null}
            </span>
          </div>
          {extendPlus ? <div className="sx-cost-line sx-cost-line-sub"><span>Time</span><span>about 8–12 min once it starts</span></div> : null}
          {catalog && !catalog.credits_enabled ? <GatedReason>CREDITS ARE OFF HERE · ESTIMATE ONLY</GatedReason> : null}
          {!catalog && catalogStatus === 'loading' ? <GatedReason>LOADING CREDITS…</GatedReason> : null}
          {!catalog && catalogStatus === 'failed' ? <GatedReason>CREDITS UNAVAILABLE · RELOAD TO RETRY</GatedReason> : null}
          {quoteState.error ? <GatedReason>{quoteState.error}</GatedReason> : null}
          {creditsOn && !quoteState.loading && quotes.length > 0 && insufficient ? (
            <>
              <GatedReason>NOT ENOUGH CREDITS</GatedReason>
              <Button onClick={() => navigate('/wallet')}>ADD CREDITS</Button>
            </>
          ) : null}
        </div>
      ) : null}
      {paymentSource === 'byok' && user ? (
        <div className="sx-cost-summary">
          {quoteState.loading || quotes.length > 0 ? (
            <div className="sx-cost-line">
              <span>Cost{items}</span>
              <strong className="sx-cost-amount">{quoteState.loading ? '…' : `${approx}$${totalProviderUsd.toFixed(totalProviderUsd < 1 ? 3 : 2)}`}</strong>
            </div>
          ) : null}
          {quoteState.error ? <div className="sx-cost-line sx-cost-line-sub"><span>Cost</span><span>unavailable · {quoteState.error}</span></div> : null}
          <div className="sx-cost-line sx-cost-line-sub">
            <span>Billed to</span>
            <span>{falKey?.configured ? `your fal key ${falKey.hint}` : 'no key saved'}</span>
          </div>
          {!falKey?.configured ? <Button onClick={() => navigate('/wallet')}>ADD FAL KEY</Button> : null}
        </div>
      ) : null}
      {extendPlus ? null : <FalDisclosure />}
    </div>
  );
}
