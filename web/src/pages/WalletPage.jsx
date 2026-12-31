import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { api } from '../api/client.js';
import { IndustrialCreditsIcon } from '../components/icons/index.jsx';
import FormField from '../components/ui/FormField.jsx';
import { SectionSkeleton } from '../components/ui/Skeleton.jsx';
import { useToast } from '../components/ui/Toast.jsx';
import { useAuth } from '../hooks/AuthContext.jsx';
import { useWallet } from '../hooks/WalletContext.jsx';
import { billingErrorMessage } from '../utils/billingErrors.js';
import { PACK_BLURBS, PACK_NAMES } from '../utils/creditPacks.js';
import { richText, useT } from '../i18n/index.jsx';
import { formatDate, formatDateTime, formatNumber } from '../i18n/format.js';

// Stripe Checkout is the only external navigation target in this app.
const CHECKOUT_URL_ALLOWLIST = /^https:\/\/(checkout\.stripe\.com|buy\.stripe\.com)(\/|$)/;

// Mirrors FalKeyRequest.fal_key (min 8 / max 500) in server/routers/billing.py.
const FAL_KEY_MIN = 8;
const FAL_KEY_MAX = 500;
const PAGE_SIZE = 25;

// Card purchases (and their chargebacks) are payments; every other entry is
// credits moving through use: cloud jobs, holds, refunds and reel rewards.
const PAYMENT_SOURCES = new Set(['purchase', 'dispute']);

const SOURCE_LABELS = {
  purchase: 'wallet.src.purchase',
  generation: 'wallet.src.generation',
  earned: 'wallet.src.earned',
  daily: 'wallet.src.daily',
  refund: 'wallet.src.refund',
  dispute: 'wallet.src.dispute',
};

const TYPE_NOTES = {
  reserve: 'wallet.note.reserve',
  release: 'wallet.note.release',
};

const formatCredits = (value) => (value !== null && value !== undefined && Number.isFinite(Number(value)) ? formatNumber(Number(value)) : '—');
const formatUsd = (credits) => (credits !== null && credits !== undefined && Number.isFinite(Number(credits)) ? `$${(Number(credits) / 100).toFixed(2)}` : '—');
const formatDay = (day) => formatDate(new Date(`${day}T00:00:00Z`), { month: 'short', day: 'numeric', timeZone: 'UTC' });
const signed = (value) => `${value > 0 ? '+' : ''}${formatNumber(value)}`;
const capitalize = (text) => text.charAt(0).toUpperCase() + text.slice(1);

function Section({ title, note, children, id }) {
  const titleId = useId();
  return (
    <section className="sx-cr-section" aria-labelledby={titleId} id={id}>
      <header className="sx-cr-section-head">
        <h2 id={titleId}>{title}</h2>
        {note ? <span className="sx-cr-section-note">{note}</span> : null}
      </header>
      {children}
    </section>
  );
}

function Feedback({ state }) {
  if (!state) return null;
  return state.ok
    ? <div className="sx-ps-feedback sx-ps-feedback--ok" role="status">✓ {state.text}</div>
    : <div className="sx-ps-feedback sx-ps-feedback--err" role="alert">{state.text}</div>;
}

function TransactionRow({ row }) {
  const t = useT();
  const label = SOURCE_LABELS[row.source] ? t(SOURCE_LABELS[row.source]) : capitalize(String(row.source ?? 'unknown'));
  const note = TYPE_NOTES[row.type] ? t(TYPE_NOTES[row.type]) : null;
  const created = new Date(row.created_at);
  const validDate = !Number.isNaN(created.getTime());
  const deltaAvailable = Number(row.delta_available ?? 0);
  const deltaReserved = Number(row.delta_reserved ?? 0);
  const tone = deltaAvailable > 0 ? 'up' : deltaAvailable < 0 ? 'down' : 'flat';
  return (
    <li className="sx-cr-row">
      <div className="sx-cr-row-main">
        <span className="sx-cr-row-label">{label}{note ? <span className="sx-cr-row-note"> · {note}</span> : null}</span>
        <time className="sx-cr-row-when" dateTime={validDate ? created.toISOString() : undefined}>
          {validDate ? formatDateTime(created, { dateStyle: 'medium', timeStyle: 'short' }) : t('wallet.dateUnavailable')}
        </time>
      </div>
      <div className={'sx-cr-row-delta sx-cr-row-delta--' + tone}>
        {signed(deltaAvailable)}
        {deltaReserved !== 0 ? <small>{t('wallet.held', { amount: signed(deltaReserved) })}</small> : null}
      </div>
      <div className="sx-cr-row-balance">
        <small>{t('wallet.balance')}</small>
        {formatCredits(row.balance_available)}
      </div>
    </li>
  );
}

/*
 * ECHO Credits wallet. Owner-only by construction: the route is wrapped in
 * <RequireAuth>, this page has no :username parameter, and every request is an
 * /api/billing or /api/account endpoint the server resolves from the session
 * cookie (writes also require the CSRF token). Balances are never granted
 * client-side — purchases are fulfilled by the Stripe webhook.
 */
export default function WalletPage() {
  const t = useT();
  const { user, loading: authLoading } = useAuth();
  const toast = useToast();
  const { hash } = useLocation();
  const { wallet, catalog, catalogStatus, falKey, refresh, saveFalKey, deleteFalKey } = useWallet({ withFalKey: true });
  const [ledger, setLedger] = useState({ rows: [], status: 'loading', hasMore: false, loadingMore: false, loadError: false });
  const [historyView, setHistoryView] = useState('usage');
  const [keyValue, setKeyValue] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState('');
  const [purchaseStatus, setPurchaseStatus] = useState(null);
  const [keyStatus, setKeyStatus] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const [rewards, setRewards] = useState(null);
  const checkoutHandledRef = useRef(false);
  const mountedRef = useRef(true);
  const rowsRef = useRef([]);
  // Bumped on every first-page load so a slow older response (account switch,
  // refresh) can never overwrite newer data.
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // A link from another page (e.g. settings' "Add key in wallet" to #fal-key)
  // lands on that section once the page has rendered.
  useEffect(() => {
    if (!hash || authLoading || !user) return;
    document.getElementById(decodeURIComponent(hash.slice(1)))?.scrollIntoView({ block: 'start' });
  }, [hash, authLoading, user]);

  const loadTransactions = useCallback(async ({ append = false } = {}) => {
    const cursor = append ? rowsRef.current[rowsRef.current.length - 1]?.id : null;
    const seq = append ? loadSeqRef.current : ++loadSeqRef.current;
    if (append) setLedger((state) => ({ ...state, loadingMore: true, loadError: false }));
    try {
      const result = await api.get('/api/billing/transactions', { limit: PAGE_SIZE, before: cursor || undefined });
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      const next = Array.isArray(result?.transactions) ? result.transactions : [];
      rowsRef.current = append ? [...rowsRef.current, ...next] : next;
      setLedger({ rows: rowsRef.current, status: 'ready', hasMore: next.length >= PAGE_SIZE, loadingMore: false, loadError: false });
    } catch {
      if (!mountedRef.current || seq !== loadSeqRef.current) return;
      if (append) setLedger((state) => ({ ...state, loadingMore: false, loadError: true }));
      else {
        rowsRef.current = [];
        setLedger({ rows: [], status: 'error', hasMore: false, loadingMore: false, loadError: false });
      }
    }
  }, []);

  // Today's reel-reward progress; hidden while rewards are off or the call fails.
  const loadRewards = useCallback(async () => {
    try {
      const result = await api.get('/api/rewards/reels/status');
      if (mountedRef.current) setRewards(result?.enabled ? result : null);
    } catch {
      if (mountedRef.current) setRewards(null);
    }
  }, []);

  const userId = user?.id;
  useEffect(() => {
    if (userId) loadRewards();
  }, [userId, loadRewards]);

  useEffect(() => {
    if (!userId) return;
    rowsRef.current = [];
    setLedger({ rows: [], status: 'loading', hasMore: false, loadingMore: false, loadError: false });
    loadTransactions();
  }, [userId, loadTransactions]);

  useEffect(() => {
    // Run once per mount: the Stripe webhook fulfills asynchronously, so poll
    // the wallet a few times with backoff instead of a single refresh, then
    // strip the query param so a remount never re-fires this flow.
    if (checkoutHandledRef.current) return undefined;
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get('checkout');
    if (outcome !== 'success' && outcome !== 'cancelled') return undefined;
    checkoutHandledRef.current = true;
    params.delete('checkout');
    params.delete('session_id');
    const query = params.toString();
    window.history.replaceState(null, '', window.location.pathname + (query ? `?${query}` : ''));
    if (outcome === 'cancelled') {
      setPurchaseStatus({ ok: false, text: t('wallet.cancelled') });
      return undefined;
    }
    setPurchaseStatus({ ok: true, text: t('wallet.received') });
    let attempts = 0;
    let cancelled = false;
    let timer = null;
    const poll = () => {
      if (cancelled) return;
      refresh({ silent: true })
        .catch(() => {})
        .finally(() => {
          if (cancelled) return;
          loadTransactions();
          attempts += 1;
          if (attempts < 4) timer = setTimeout(poll, attempts * 2500);
        });
    };
    poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [refresh, loadTransactions]);

  if (authLoading) return <SectionSkeleton label={t('wallet.loading')} />;
  if (!user) return <Navigate to={'/login?next=' + encodeURIComponent('/wallet')} replace />;

  const available = wallet ? Number(wallet.available_credits) : null;
  const reserved = wallet ? Number(wallet.reserved_credits) : null;
  const packs = catalog?.packs || [];
  const stripeReady = Boolean(catalog?.stripe_enabled);
  const creditsReady = catalog ? catalog.credits_enabled !== false : true;
  const featuredId = packs.length >= 3 ? packs[1].id : null;
  const historyRows = ledger.rows.filter((row) => PAYMENT_SOURCES.has(row.source) === (historyView === 'payments'));

  const refreshAll = async () => {
    setRefreshing(true);
    try {
      await Promise.all([refresh({ silent: true }), loadTransactions(), loadRewards()]);
    } catch {
      // The wallet keeps its last good balance; the ledger shows its own error.
    } finally {
      if (mountedRef.current) setRefreshing(false);
    }
  };

  const checkout = async (packId) => {
    if (busy) return;
    setBusy(packId);
    setPurchaseStatus(null);
    try {
      const result = await api.post('/api/billing/checkout-session', { pack_id: packId });
      if (!CHECKOUT_URL_ALLOWLIST.test(String(result?.checkout_url || ''))) {
        throw new Error('Checkout is temporarily unavailable. Try again later.');
      }
      window.location.assign(result.checkout_url);
    } catch (error) {
      setPurchaseStatus({ ok: false, text: billingErrorMessage(error) });
      setBusy('');
    }
  };

  const trimmedKey = keyValue.trim();
  const keyTooShort = trimmedKey.length > 0 && trimmedKey.length < FAL_KEY_MIN;
  const keyValid = trimmedKey.length >= FAL_KEY_MIN && trimmedKey.length <= FAL_KEY_MAX;

  const saveKey = async (event) => {
    event?.preventDefault();
    // Re-check here: Enter in the field submits the form even while the
    // button is disabled.
    if (!keyValid || busy) return;
    setBusy('key');
    setKeyStatus(null);
    try {
      await saveFalKey(trimmedKey);
      setKeyValue('');
      setShowKey(false);
      toast(t('wallet.keySaved'));
    } catch (error) {
      setKeyStatus({ ok: false, text: billingErrorMessage(error) });
    } finally {
      setBusy('');
    }
  };

  const removeKey = async () => {
    if (busy || !falKey?.configured) return;
    setBusy('key');
    setKeyStatus(null);
    try {
      await deleteFalKey();
      setKeyValue('');
      toast(t('wallet.keyRemoved'));
    } catch (error) {
      setKeyStatus({ ok: false, text: billingErrorMessage(error) });
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="sx-ps sx-cr">
      <header className="sx-ps-head">
        <div>
          <h1 className="sx-cr-title"><span className="sx-cr-accent">ECHO</span> {t('wallet.credits')}</h1>
          <div className="sx-cr-kicker">{t('wallet.kicker', { handle: '@' + user.username })}</div>
        </div>
        <div className="sx-cr-head-actions">
          <button type="button" className="sx-ps-btn sx-ps-btn--small" onClick={refreshAll} disabled={refreshing}>
            {refreshing ? t('wallet.refreshing') : t('wallet.refresh')}
          </button>
          <Link to={'/profile/' + user.username} className="sx-ps-btn sx-ps-btn--small sx-ps-btn--quiet">{t('wallet.viewProfile')}</Link>
        </div>
      </header>

      <section className="sx-cr-hero" aria-label={t('wallet.balance')}>
        <div className="sx-cr-hero-main">
          <div className="sx-cr-label">{t('wallet.yourBalance')}</div>
          {wallet ? (
            <>
              <div className="sx-cr-balance">
                <IndustrialCreditsIcon className="sx-cr-coin" aria-hidden="true" />
                <span>{formatCredits(available)}</span>
                <span className="sx-sr-only"> {t('wallet.creditsLower')}</span>
              </div>
              <div className="sx-cr-hero-sub">
                {t('wallet.approx', { usd: formatUsd(available) })}
                {reserved > 0 ? <> · {richText(t('wallet.heldJob'), { amount: <b>{formatCredits(reserved)}</b> })}</> : null}
              </div>
            </>
          ) : <div className="sx-ps-hint" role="status">{t('wallet.loadingBalance')}</div>}
          {wallet?.daily_offer ? (
            <div className="sx-cr-hero-sub" data-testid="daily-offer">
              {richText(t('wallet.holiday', { date: formatDay(wallet.daily_offer.until) }), { credits: <b>{formatCredits(wallet.daily_offer.credits)}</b> })}
            </div>
          ) : null}
          {rewards ? (
            <div className="sx-cr-hero-sub" data-testid="reel-reward-progress">
              {rewards.daily_cap_reached
                ? richText(t('wallet.rewardsCap'), { earned: <b>{rewards.credits_earned_today}/5</b> })
                : richText(t('wallet.rewardsProgress', { earned: rewards.credits_earned_today + '/5' }), { progress: <b>{rewards.progress}/{rewards.target}</b> })}
            </div>
          ) : null}
        </div>
        <div className="sx-cr-hero-side">
          {creditsReady ? <a href="#add-credits" className="sx-ps-btn sx-ps-btn--primary">{t('wallet.buy')}</a> : null}
          <a href="#fal-key" className={'sx-cr-keystate' + (falKey?.configured ? ' is-on' : '')}>
            {falKey?.configured ? t('wallet.keyActive') : t('wallet.noKey')}
          </a>
        </div>
        {wallet && available < 0 ? (
          <div className="sx-ps-feedback sx-ps-feedback--err sx-cr-hero-alert" role="alert">{t('wallet.negative')}</div>
        ) : null}
      </section>

      <Section title={t('wallet.buy')} note={creditsReady ? t('wallet.buyNote') : null} id="add-credits">
        {catalogStatus === 'failed' ? <div className="sx-ps-feedback sx-ps-feedback--err" role="alert">{t('wallet.packsFailed')}</div> : null}
        {catalogStatus === 'loading' ? <div className="sx-ps-hint" role="status">{t('wallet.loadingPacks')}</div> : null}
        {catalog && !creditsReady ? <p className="sx-cr-copy">{t('wallet.notYet')}</p> : null}
        {catalog && creditsReady && !stripeReady ? <div className="sx-ps-feedback sx-ps-feedback--err" role="alert">{t('wallet.stripeOff')}</div> : null}
        {creditsReady && packs.length ? (
          <div className="sx-cr-packs">
            {packs.map((pack) => {
              const bonus = Math.max(0, Number(pack.credits) - Number(pack.amount_cents));
              const featured = pack.id === featuredId;
              const unavailable = !stripeReady || !pack.configured;
              const price = `$${(pack.amount_cents / 100).toFixed(2)}`;
              return (
                <article className={'sx-cr-pack' + (featured ? ' sx-cr-pack--featured' : '')} key={pack.id}>
                  <div className="sx-cr-pack-tag">{featured ? t('wallet.popular') : (PACK_NAMES[pack.id] ? t('wallet.pack.' + pack.id) : pack.label)}</div>
                  <div className="sx-cr-pack-credits">
                    <IndustrialCreditsIcon className="sx-cr-coin" aria-hidden="true" />
                    <b>{formatCredits(pack.credits)}</b>
                    <span className="sx-sr-only"> {t('wallet.creditsLower')}</span>
                  </div>
                  {bonus > 0 ? <div className="sx-cr-bonus">{t('wallet.bonus', { amount: formatCredits(bonus) })}</div> : null}
                  <p className="sx-cr-pack-blurb">{PACK_BLURBS[pack.id] ? t('wallet.blurb.' + pack.id) : t('wallet.blurbDefault')}</p>
                  <button
                    type="button"
                    className={'sx-ps-btn sx-ps-btn--block' + (featured ? ' sx-ps-btn--primary' : '')}
                    onClick={() => checkout(pack.id)}
                    disabled={unavailable || Boolean(busy)}
                    aria-label={t('wallet.buyAria', { credits: formatCredits(pack.credits), price })}
                  >
                    {busy === pack.id ? t('wallet.opening') : price}
                  </button>
                  {stripeReady && !pack.configured ? <div className="sx-ps-hint">{t('wallet.notAvailable')}</div> : null}
                </article>
              );
            })}
          </div>
        ) : null}
        {catalog && !packs.length ? <div className="sx-ps-hint">{t('wallet.noPacks')}</div> : null}
        <p className="sx-cr-fine">{t('wallet.fine')}</p>
        <div className="sx-cr-feedback"><Feedback state={purchaseStatus} /></div>
      </Section>

      <Section title={t('wallet.myKey')} id="fal-key">
        <div className="sx-cr-keycard">
          <div className={'sx-cr-keystatus' + (falKey?.configured ? ' is-on' : '')}>
            {falKey?.configured
              ? <>{t('wallet.active')} <b>{falKey.hint || t('wallet.saved')}</b></>
              : t('wallet.notSet')}
          </div>
          <p className="sx-cr-copy">
            {t('wallet.keyCopy')}
          </p>
        </div>
        <form className="sx-ps-form" onSubmit={saveKey}>
          <FormField
            label={falKey?.configured ? t('wallet.replaceKey') : t('wallet.apiKey')}
            meta={t('wallet.minChars', { count: FAL_KEY_MIN })}
            id="wallet-fal-key"
            hint={keyTooShort ? t('wallet.keyShort', { count: FAL_KEY_MIN }) : null}
          >
            {(field) => (
              <div className="sx-ps-inline">
                <input
                  {...field}
                  className="sx-ps-input"
                  type={showKey ? 'text' : 'password'}
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={FAL_KEY_MAX}
                  placeholder={t('wallet.pasteKey')}
                  value={keyValue}
                  onChange={(event) => setKeyValue(event.target.value)}
                  aria-invalid={keyTooShort}
                />
                <button type="button" className="sx-ps-btn" onClick={() => setShowKey((value) => !value)} aria-pressed={showKey}>{showKey ? t('wallet.hide') : t('wallet.show')}</button>
              </div>
            )}
          </FormField>
          <div className="sx-ps-actions">
            <button type="submit" className="sx-ps-btn sx-ps-btn--primary" disabled={!keyValid || Boolean(busy)}>
              {busy === 'key' ? t('wallet.saving') : t('wallet.saveKey')}
            </button>
            {falKey?.configured ? (
              <button type="button" className="sx-ps-btn sx-ps-btn--quiet" disabled={Boolean(busy)} onClick={removeKey}>{t('wallet.removeKey')}</button>
            ) : null}
          </div>
          <Feedback state={keyStatus} />
        </form>
      </Section>

      <Section title={t('wallet.history')} note={t('wallet.newestFirst')} id="transactions">
        <div className="sx-cr-switch" role="group" aria-label={t('wallet.historyView')}>
          <button type="button" aria-pressed={historyView === 'usage'} onClick={() => setHistoryView('usage')}>{t('wallet.usage')}</button>
          <button type="button" aria-pressed={historyView === 'payments'} onClick={() => setHistoryView('payments')}>{t('wallet.payments')}</button>
        </div>
        {ledger.status === 'loading' ? <div className="sx-ps-hint" role="status">{t('wallet.loadingHistory')}</div> : null}
        {ledger.status === 'error' ? (
          <div className="sx-cr-retry">
            <div className="sx-ps-feedback sx-ps-feedback--err" role="alert">{t('wallet.historyFailed')}</div>
            <button
              type="button"
              className="sx-ps-btn sx-ps-btn--small"
              onClick={() => { setLedger((state) => ({ ...state, status: 'loading' })); loadTransactions(); }}
            >
              Retry
            </button>
          </div>
        ) : null}
        {ledger.status === 'ready' && !historyRows.length ? (
          <div className="sx-ps-hint">
            {historyView === 'payments'
              ? t('wallet.noPayments')
              : t('wallet.noUsage')}
            {ledger.hasMore ? ' Load more to see older entries.' : null}
          </div>
        ) : null}
        {historyRows.length ? (
          <ul className="sx-cr-ledger" aria-label={historyView === 'payments' ? t('wallet.payments') : t('wallet.creditUsage')}>
            {historyRows.map((row, index) => <TransactionRow key={row.id ?? index} row={row} />)}
          </ul>
        ) : null}
        {ledger.loadError ? <div className="sx-ps-feedback sx-ps-feedback--err" role="alert">{t('wallet.moreFailed')}</div> : null}
        {ledger.hasMore ? (
          <div className="sx-cr-more">
            <button type="button" className="sx-ps-btn" disabled={ledger.loadingMore} onClick={() => loadTransactions({ append: true })}>
              {ledger.loadingMore ? t('wallet.loadingShort') : t('wallet.loadMore')}
            </button>
          </div>
        ) : null}
      </Section>
    </div>
  );
}
