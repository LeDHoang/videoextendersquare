import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client.js';

const AuthContext = createContext(null);

// Only these answers from /api/auth/me mean the session is gone. Anything else
// (a 5xx during a deploy, a 429, a network blip) keeps the session and retries.
const SIGNED_OUT_STATUSES = new Set([401, 403]);
// Failed checks in a row before the app says it cannot reach ECHO.
const UNREACHABLE_AFTER = 2;
const RETRY_MAX_MS = 30000;
// 2 s, 4 s, 8 s, 16 s, then every 30 s; never sooner than a 429's Retry-After.
export function authRetryDelay(failures, retryAfterSeconds) {
  const backoff = Math.min(RETRY_MAX_MS, 1000 * 2 ** failures);
  return Math.max(backoff, (Number(retryAfterSeconds) || 0) * 1000);
}

export function AuthProvider({ children }) {
  const [user, setUserState] = useState(null);
  const [loading, setLoading] = useState(true);
  const [unreachable, setUnreachable] = useState(false);
  const userRef = useRef(null);
  const failures = useRef(0);
  const retryTimer = useRef(null);
  // Bumped by every check and every sign-in or sign-out, so a late answer or a
  // pending retry never overwrites a newer state.
  const sequence = useRef(0);

  const settle = useCallback((next) => {
    clearTimeout(retryTimer.current);
    failures.current = 0;
    userRef.current = next;
    setUserState(next);
    setUnreachable(false);
    setLoading(false);
  }, []);

  const setUser = useCallback((next) => {
    sequence.current += 1;
    settle(next);
  }, [settle]);

  const refresh = useCallback(async () => {
    clearTimeout(retryTimer.current);
    const mine = ++sequence.current;
    try {
      const result = await api.get('/api/auth/me');
      if (mine === sequence.current) settle(result.user || null);
      return result.user || null;
    } catch (error) {
      if (mine !== sequence.current) return userRef.current;
      if (SIGNED_OUT_STATUSES.has(error?.status)) {
        settle(null);
        return null;
      }
      failures.current += 1;
      if (failures.current >= UNREACHABLE_AFTER) setUnreachable(true);
      retryTimer.current = setTimeout(() => refreshRef.current(), authRetryDelay(failures.current, error?.retryAfter));
      return userRef.current;
    }
  }, [settle]);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    refresh();
    return () => {
      sequence.current += 1;
      clearTimeout(retryTimer.current);
    };
  }, [refresh]);

  const login = useCallback(async (credentials) => {
    const result = await api.post('/api/auth/login', credentials);
    setUser(result.user);
    return result.user;
  }, [setUser]);

  const register = useCallback(async (payload) => {
    // 202: the account exists only after the emailed link is opened, so there is no session yet.
    const result = await api.post('/api/auth/register', payload);
    if (result?.user) setUser(result.user);
    return result;
  }, [setUser]);

  const logout = useCallback(async () => {
    try {
      await api.post('/api/auth/logout', {});
    } finally {
      setUser(null);
    }
  }, [setUser]);

  const value = useMemo(
    () => ({ user, loading, unreachable, login, register, logout, refresh, setUser }),
    [user, loading, unreachable, login, register, logout, refresh, setUser],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAuth must be used inside AuthProvider');
  return value;
}
