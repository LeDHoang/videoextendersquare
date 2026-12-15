import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';

const HealthContext = createContext(null);

// Single shared poller for /api/health, mounted once in AppShell. Previously
// every page called useHealth() itself *in addition to* AppShell, so /image
// and /video each ran two independent 8s intervals against the same probe
// endpoint. refresh() is now a stable callback (not a new closure every
// render) so it doesn't tear down and recreate the interval on every call.
//
// Polling vs probing: the backend caches probe results for ~60s (probes spawn
// ffmpeg smoke-tests, so re-probing every 8s would hammer the machine). The
// interval therefore fetches the cheap cached snapshot, while refresh()
// passes ?refresh=true to force a real re-probe (sidebar RECHECK button,
// FAL-key save). `refreshing` lets the UI show a spinner during the slow
// forced probe instead of looking dead.
//
// Every open tab runs this poll, signed in or not, and every poll goes to the
// one writer process. It was every 8 s, faster than the 60 s snapshot can
// change, which made it the largest share of a watching viewer's requests.
// So it polls once a minute and not at all while the tab is hidden, and
// catches up as soon as a hidden tab is shown again
// (docs/perf-probes/2026-12-15-scale-plan.md).
export function HealthProvider({ children, intervalMs = 60000 }) {
  const [health, setHealth] = useState(null);
  const [refreshing, setRefreshing] = useState(false);
  const aliveRef = useRef(true);
  const lastPollRef = useRef(0);

  // Cheap poll — serves the backend's cached snapshot.
  const poll = useCallback(() => {
    lastPollRef.current = Date.now();
    api
      .get('/api/health')
      .then((d) => aliveRef.current && setHealth(d))
      .catch(() => aliveRef.current && setHealth({ probes: {}, fal_key: null }));
  }, []);

  // Forced re-probe — bypasses the backend cache (?refresh=true).
  const refresh = useCallback(() => {
    setRefreshing(true);
    return api
      .get('/api/health', { refresh: 'true' })
      .then((d) => aliveRef.current && setHealth(d))
      .catch(() => aliveRef.current && setHealth({ probes: {}, fal_key: null }))
      .finally(() => aliveRef.current && setRefreshing(false));
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    poll();
    const hidden = () => document.visibilityState === 'hidden';
    const id = setInterval(() => { if (!hidden()) poll(); }, intervalMs);
    const onVisibility = () => {
      if (!hidden() && Date.now() - lastPollRef.current >= intervalMs) poll();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      aliveRef.current = false;
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [intervalMs, poll]);

  const value = { ...health, refresh, refreshing };
  return <HealthContext.Provider value={value}>{children}</HealthContext.Provider>;
}

export function useHealthContext() {
  return useContext(HealthContext) ?? {};
}
