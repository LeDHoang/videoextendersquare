import AsyncStorage from '@react-native-async-storage/async-storage';
import { QueryClientProvider } from '@tanstack/react-query';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from 'react';
import { AppState } from 'react-native';

import { ApiError, api, onSessionLost } from '@/api/client';
import { queryClient } from '@/api/query';
import type { Me } from '@/api/types';
import { dropSession, hasSession, ready } from '@/session/jar';
import { stopPush } from '@/session/push';

export type Credentials = {
  /** Email address or username. */
  identifier: string;
  password: string;
  /** Needed only after a BOT_CHECK_FAILED answer. */
  turnstile_token?: string;
};

export type Session = {
  user: Me | null;
  status: 'loading' | 'signedIn' | 'signedOut';
  /** Throws an ApiError: INVALID_CREDENTIALS, ACCOUNT_SUSPENDED, BOT_CHECK_FAILED, a rate limit, or no network. */
  signIn: (credentials: Credentials) => Promise<Me>;
  signOut: () => Promise<void>;
  /** Asks the server who is signed in. Without an answer it keeps the user and tries again by itself. */
  refresh: () => Promise<Me | null>;
  /** Takes over the account from an answer that carries it (verify-email, a profile change). */
  setUser: (user: Me) => void;
};

const SessionContext = createContext<Session | null>(null);

const LAST_USER = 'echo.user';
const RETRY_MAX_MS = 30_000;
const SIGN_OUT_WAIT_MS = 5000;

/** Who is signed in, and the query cache that belongs to them. Mount it once, around everything. */
export function SessionProvider({ children }: PropsWithChildren) {
  const [state, setState] = useState<Pick<Session, 'user' | 'status'>>({ user: null, status: 'loading' });
  const user = useRef<Me | null>(null);
  const failures = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // Raised by every check, sign-in and sign-out, so a late answer never overwrites a newer state.
  const turn = useRef(0);

  const show = useCallback((next: Me | null) => {
    user.current = next;
    setState({ user: next, status: next ? 'signedIn' : 'signedOut' });
  }, []);

  const settle = useCallback(
    (next: Me | null) => {
      turn.current += 1;
      clearTimeout(retryTimer.current);
      failures.current = 0;
      show(next);
      (next ? AsyncStorage.setItem(LAST_USER, JSON.stringify(next)) : AsyncStorage.removeItem(LAST_USER)).catch(() => {});
    },
    [show],
  );

  const refresh = useCallback(async () => {
    const mine = (turn.current += 1);
    clearTimeout(retryTimer.current);
    const sent = await ready();
    try {
      const answer = await api.get<{ user: Me | null }>('/api/auth/me');
      if (mine === turn.current) {
        // An expired or revoked session is answered as a visitor, not with a 401.
        if (!answer.user && dropSession(sent) && user.current) void stopPush();
        settle(answer.user);
      }
    } catch (error) {
      if (mine === turn.current) {
        // Offline, a deploy or a rate limit says nothing about the session: keep the user and ask again.
        if (!user.current) show(null);
        failures.current += 1;
        const wait = Math.min(RETRY_MAX_MS, 1000 * 2 ** failures.current);
        const asked = error instanceof ApiError ? (error.retryAfter ?? 0) * 1000 : 0;
        retryTimer.current = setTimeout(() => void again.current(), Math.max(wait, asked));
      }
    }
    return user.current;
  }, [settle, show]);
  const again = useRef(refresh);

  const signIn = useCallback(
    async (credentials: Credentials) => {
      const answer = await api.post<{ user: Me }>('/api/auth/login', credentials);
      settle(answer.user);
      return answer.user;
    },
    [settle],
  );

  const signOut = useCallback(async () => {
    const sent = await ready();
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), SIGN_OUT_WAIT_MS);
    // Signing out always works on this device, also when the server cannot be told.
    await api.post('/api/auth/logout', {}, { signal: stop.signal }).catch(() => {});
    clearTimeout(timer);
    void stopPush();
    dropSession(sent);
    settle(null);
  }, [settle]);

  useEffect(() => {
    let mounted = true;
    void (async () => {
      const stored = await hasSession();
      // `stored` is null in a browser, where only the server can tell.
      const last = stored ? await AsyncStorage.getItem(LAST_USER).catch(() => null) : null;
      if (!mounted || turn.current > 0) return;
      if (stored === false) return settle(null);
      if (last) show(JSON.parse(last));
      await refresh();
    })();
    const lost = onSessionLost(() => {
      // The pushes of an account that is not signed in here are not for whoever holds the phone.
      void stopPush();
      settle(null);
    });
    const foreground = AppState.addEventListener('change', (next) => {
      if (next === 'active' && user.current) void refresh();
    });
    return () => {
      mounted = false;
      clearTimeout(retryTimer.current);
      lost();
      foreground.remove();
    };
  }, [refresh, settle, show]);

  // Another account, or none: what the last one saw must not stay on screen or in memory.
  const owner = useRef<string | null>(undefined);
  const id = state.status === 'loading' ? undefined : (state.user?.id ?? null);
  useEffect(() => {
    if (owner.current !== undefined && owner.current !== id) {
      queryClient.getMutationCache().clear();
      void queryClient.resetQueries();
    }
    owner.current = id;
  }, [id]);

  const session = useMemo(() => ({ ...state, signIn, signOut, refresh, setUser: settle }), [state, signIn, signOut, refresh, settle]);
  return (
    <SessionContext.Provider value={session}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </SessionContext.Provider>
  );
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error('useSession needs a SessionProvider');
  return session;
}
