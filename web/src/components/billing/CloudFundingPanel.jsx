import { Link, useNavigate } from 'react-router-dom';
import { Button, Segmented } from '../ui/controls.jsx';
import { Eyebrow, GatedReason } from '../ui/primitives.jsx';
import { IndustrialCreditsIcon } from '../icons/index.jsx';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { useWallet } from '../../hooks/WalletContext.jsx';
import { richText, useT } from '../../i18n/index.jsx';


// A credit amount as the coin and the number; screen readers still hear "N credits".
function Credits({ value }) {
  const t = useT();
  return (
    <span className="sx-cost-credits">
      <IndustrialCreditsIcon className="sx-cost-coin" aria-hidden="true" />
      {value}
      <span className="sx-sr-only"> {t('wallet.creditsLower')}</span>
    </span>
  );
}

// Third-party processing disclosure. Shown with every cloud-mode panel, which each page renders
// directly above its render/submit button (ImagePage, VideoPage, the Upload page's OptionsPanel).
export function FalDisclosure() {
  const t = useT();
  return (
    <p className="sx-cost-disclosure" data-testid="fal-disclosure">
      {t('fund.disclosure')}{' '}
      <Link to="/privacy">{t('terms.privacy')}</Link>
    </p>
  );
}

// `extendPlus`: our own GPU makes it, so credits are the only way to pay and fal.ai is not involved.
// `titled={false}`: the caller already heads the panel (the Upload dialog's "Pay with" step).
export default function CloudFundingPanel({ required, paymentSource, onChange, quoteState, byokOnly = false, extendPlus = false, titled = true }) {
  const t = useT();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { wallet, catalog, catalogStatus, falKey } = useWallet({ withFalKey: true });
  const OPTIONS = [t('fund.echoCredits'), t('fund.myKey')];
  if (!required) return <GatedReason>{t('fund.local')}</GatedReason>;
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
  const items = quotes.length > 1 ? t('fund.forFiles', { count: quotes.length }) : '';
  const balance = wallet?.available_credits;
  const after = Number(balance) - totalCredits;

  const selected = paymentSource === 'byok' ? OPTIONS[1] : OPTIONS[0];
  return (
    <div className="sx-cost-panel">
      {titled ? <Eyebrow>{t('fund.payWith')}</Eyebrow> : null}
      {byokOnly ? <GatedReason>{t('fund.byokOnly')}</GatedReason> : null}
      {user && !extendPlus ? (
        <Segmented
          options={OPTIONS}
          value={selected}
          onChange={(value) => onChange(value === OPTIONS[1] ? 'byok' : 'credits')}
          disabledOptions={byokOnly ? [OPTIONS[0]] : []}
          ariaLabel={t('fund.source')}
        />
      ) : !user ? (
        <Button variant="primary" onClick={() => navigate('/login?next=' + encodeURIComponent(window.location.pathname))}>{t('fund.signIn')}</Button>
      ) : null}
      {paymentSource === 'credits' && user ? (
        <div className="sx-cost-summary">
          <div className="sx-cost-line">
            <span>{estimateOnly ? t('fund.estimated') : t('fund.cost')}{items}</span>
            <strong className="sx-cost-amount">{quoteState.loading ? '…' : <>{approxCredits}<Credits value={totalCredits} /></>}</strong>
          </div>
          <div className="sx-cost-line sx-cost-line-sub">
            <span>{t('wallet.balance')}</span>
            <span>
              {balance != null ? <Credits value={balance} /> : '—'}
              {creditsOn && !quoteState.loading && quotes.length > 0 && !insufficient ? <> → {richText(t('fund.after'), { amount: <Credits value={after} /> })}</> : null}
            </span>
          </div>
          {extendPlus ? <div className="sx-cost-line sx-cost-line-sub"><span>{t('fund.time')}</span><span>{t('fund.timeValue')}</span></div> : null}
          {catalog && !catalog.credits_enabled ? <GatedReason>{t('fund.creditsOff')}</GatedReason> : null}
          {!catalog && catalogStatus === 'loading' ? <GatedReason>{t('fund.loading')}</GatedReason> : null}
          {!catalog && catalogStatus === 'failed' ? <GatedReason>{t('fund.unavailable')}</GatedReason> : null}
          {quoteState.error ? <GatedReason>{quoteState.error}</GatedReason> : null}
          {creditsOn && !quoteState.loading && quotes.length > 0 && insufficient ? (
            <>
              <GatedReason>{t('fund.notEnough')}</GatedReason>
              <Button onClick={() => navigate('/wallet')}>{t('fund.addCredits')}</Button>
            </>
          ) : null}
        </div>
      ) : null}
      {paymentSource === 'byok' && user ? (
        <div className="sx-cost-summary">
          {quoteState.loading || quotes.length > 0 ? (
            <div className="sx-cost-line">
              <span>{t('fund.cost')}{items}</span>
              <strong className="sx-cost-amount">{quoteState.loading ? '…' : `${approx}$${totalProviderUsd.toFixed(totalProviderUsd < 1 ? 3 : 2)}`}</strong>
            </div>
          ) : null}
          {quoteState.error ? <div className="sx-cost-line sx-cost-line-sub"><span>{t('fund.cost')}</span><span>{t('fund.costUnavailable', { error: quoteState.error })}</span></div> : null}
          <div className="sx-cost-line sx-cost-line-sub">
            <span>{t('fund.billedTo')}</span>
            <span>{falKey?.configured ? t('fund.yourKey', { hint: falKey.hint }) : t('fund.noKey')}</span>
          </div>
          {!falKey?.configured ? <Button onClick={() => navigate('/wallet')}>{t('fund.addKey')}</Button> : null}
        </div>
      ) : null}
      {extendPlus ? null : <FalDisclosure />}
    </div>
  );
}
