import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { useAuth } from './AuthContext.jsx';

const WalletContext = createContext(null);

export function WalletProvider({ children }) {
  const { user } = useAuth();
  const [wallet, setWallet] = useState(null);
  const [catalog, setCatalog] = useState(null);
  const [catalogStatus, setCatalogStatus] = useState('loading');
  const [falKey, setFalKey] = useState({ configured: false, hint: '' });
  const [loading, setLoading] = useState(true);
  // The latest reel-reward credit grant, for the header pill's "+N" highlight.
  const [lastAward, setLastAward] = useState(null);
  const userIdRef = useRef(null);
  // The fal key shows only in the settings drawer and on the create and
  // wallet pages, so it loads once one of them asks (useWallet({ withFalKey })),
  // not on every signed-in page load.
  const [falKeyWanted, setFalKeyWanted] = useState(false);
  const falKeyWantedRef = useRef(false);
  falKeyWantedRef.current = falKeyWanted;

  const refresh = useCallback(async ({ silent = false } = {}) => {
    if (!user) {
      setWallet(null);
      setFalKey({ configured: false, hint: '' });
      setLoading(false);
      userIdRef.current = null;
      return null;
    }
    // Never show the previous user's balance while the next user's loads.
    if (userIdRef.current !== user.id) {
      userIdRef.current = user.id;
      setWallet(null);
    }
    if (!silent) setLoading(true);
    try {
      const [walletResult, keyResult] = await Promise.all([
        api.get('/api/billing/wallet'),
        falKeyWantedRef.current ? api.get('/api/account/fal-key') : null,
      ]);
      setWallet(walletResult);
      if (keyResult) setFalKey(keyResult);
      return walletResult;
    } finally {
      if (!silent) setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    api.get('/api/billing/catalog')
      .then((result) => { setCatalog(result); setCatalogStatus('ready'); })
      .catch(() => { setCatalog(null); setCatalogStatus('failed'); });
  }, []);

  useEffect(() => {
    refresh().catch(() => setLoading(false));
  }, [refresh]);

  const userId = user?.id;
  useEffect(() => {
    if (!userId || !falKeyWanted) return;
    api.get('/api/account/fal-key').then(setFalKey).catch(() => {});
  }, [falKeyWanted, userId]);

  // The daily free credits arrive with the first wallet request of a UTC day, so
  // a tab left open since yesterday asks again when the user comes back to it.
  const dailyOffer = Boolean(wallet?.daily_offer);
  useEffect(() => {
    if (!dailyOffer) return undefined;
    const today = () => new Date().toISOString().slice(0, 10);
    let day = today();
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || today() === day) return;
      day = today();
      refresh({ silent: true }).catch(() => {});
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [dailyOffer, refresh]);

  const wantFalKey = useCallback(() => setFalKeyWanted(true), []);

  useEffect(() => {
    // Background updates (reward toasts, N-job batch settlements) refresh
    // silently — no loading flash in the header/sidebar/panel.
    const update = () => refresh({ silent: true }).catch(() => {});
    const award = (detail) => {
      setLastAward({
        amount: Math.max(1, Number(detail?.credits_awarded_amount) || 1),
        jackpot: detail?.jackpot || null,
        at: Date.now(),
      });
      update();
    };
    const onAwardEvent = (event) => award(event.detail);
    const onMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      if (event.data?.type === 'echo:credits-awarded') award(event.data);
    };
    window.addEventListener('echo:credits-updated', update);
    window.addEventListener('echo:credits-awarded', onAwardEvent);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('echo:credits-updated', update);
      window.removeEventListener('echo:credits-awarded', onAwardEvent);
      window.removeEventListener('message', onMessage);
    };
  }, [refresh]);

  const quote = useCallback((kind, stageId, parameters, signal) => (
    api.post('/api/billing/quote', { kind, stage_id: stageId, parameters }, signal ? { signal } : undefined)
  ), []);

  // Same pricing as `quote`, but informational only: no quote_id, works while
  // ECHO Credits are disabled, and can never fund a render.
  const estimate = useCallback((kind, stageId, parameters, signal) => (
    api.post('/api/billing/estimate', { kind, stage_id: stageId, parameters }, signal ? { signal } : undefined)
  ), []);

  const saveFalKey = useCallback(async (value) => {
    const result = await api.put('/api/account/fal-key', { fal_key: value });
    setFalKey(result);
    return result;
  }, []);

  const deleteFalKey = useCallback(async () => {
    const result = await api.delete('/api/account/fal-key');
    setFalKey(result);
    return result;
  }, []);

  const value = useMemo(() => ({
    wallet,
    catalog,
    catalogStatus,
    falKey,
    loading,
    lastAward,
    refresh,
    quote,
    estimate,
    saveFalKey,
    deleteFalKey,
    wantFalKey,
  }), [wallet, catalog, catalogStatus, falKey, loading, lastAward, refresh, quote, estimate, saveFalKey, deleteFalKey, wantFalKey]);

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

// `withFalKey`: this consumer shows the fal key, so load it.
export function useWallet({ withFalKey = false } = {}) {
  const value = useContext(WalletContext);
  if (!value) throw new Error('useWallet must be used inside WalletProvider');
  const { wantFalKey } = value;
  useEffect(() => {
    if (withFalKey) wantFalKey();
  }, [wantFalKey, withFalKey]);
  return value;
}
