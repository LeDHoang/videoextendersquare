import AsyncStorage from '@react-native-async-storage/async-storage';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import * as Network from 'expo-network';
import { createContext, use, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { AppState } from 'react-native';

import { queryClient } from '@/api/query';
import { useSession } from '@/session';

import { readEventStream } from './live/stream';
import { conversationsOf } from './state/boxes';
import { createMessaging, type Messaging } from './state/engine';
import type { OutboxEntry } from './state/outbox';
import { boxQuery, threadQuery, unreadQuery, withQuery } from './state/queries';
import type { Box } from './types';

// A short break, such as the server's half-hourly end of a stream, is not worth a word.
const OFFLINE_AFTER_MS = 4_000;

type Value = {
  /** Null while signed out. */
  messaging: Messaging | null;
  /** Conversations can be read. Earlier, a message that arrives during the first read could be missed. */
  ready: boolean;
  /** The live connection has been gone for a while. */
  offline: boolean;
};

const MessagesContext = createContext<Value>({ messaging: null, ready: false, offline: false });

/** One live connection for the whole app: open while somebody is signed in and the app is in the foreground. */
export function MessagesProvider({ children }: { children: ReactNode }) {
  const { user } = useSession();
  const userId = user?.id;
  const [messaging, setMessaging] = useState<Messaging | null>(null);
  const [readyFor, setReadyFor] = useState<Messaging | null>(null);
  const [isLate, setIsLate] = useState(false);
  const isForeground = useForeground();
  const { changes, isConnected } = useNetwork();

  useEffect(() => {
    if (!userId) return;
    const next = createMessaging({
      queryClient,
      userId,
      storage: AsyncStorage,
      stream: (cursor, on) => readEventStream(`/api/messages/events?after=${cursor}`, on),
    });
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the engine lives as long as the account is signed in
    setMessaging(next);
    next.firstCheck.then(() => setReadyFor(next));
    return () => {
      next.stop();
      setMessaging(null);
    };
  }, [userId]);

  // A new network means a new connection, at once: the old one hangs until its time limit.
  useEffect(() => {
    if (!messaging || !isForeground) return;
    let late = setTimeout(setIsLate, OFFLINE_AFTER_MS, true);
    const disconnect = messaging.connect((status) => {
      clearTimeout(late);
      if (status === 'live') setIsLate(false);
      else late = setTimeout(setIsLate, OFFLINE_AFTER_MS, true);
    });
    return () => {
      clearTimeout(late);
      disconnect();
    };
  }, [messaging, isForeground, changes]);

  const offline = isLate || !isConnected;
  const value = useMemo(() => ({ messaging, ready: messaging !== null && readyFor === messaging, offline }), [messaging, readyFor, offline]);
  return <MessagesContext value={value}>{children}</MessagesContext>;
}

/** Whether the app is on screen. Pulling down the control centre does not count as leaving. */
export function useForeground(): boolean {
  return useSyncExternalStore(
    (changed) => {
      const subscription = AppState.addEventListener('change', changed);
      return () => subscription.remove();
    },
    () => AppState.currentState !== 'background',
    () => true,
  );
}

/** Whether the phone has a network, and a number that goes up each time it gets one. */
function useNetwork() {
  const [network, setNetwork] = useState({ changes: 0, isConnected: true });
  useEffect(() => {
    let last: string | undefined;
    const subscription = Network.addNetworkStateListener(({ type, isConnected }) => {
      const next = isConnected === false ? undefined : type;
      const isNew = next !== undefined && next !== last;
      last = next;
      setNetwork(({ changes }) => ({ changes: isNew ? changes + 1 : changes, isConnected: next !== undefined }));
    });
    return () => subscription.remove();
  }, []);
  return network;
}

export const useMessaging = () => use(MessagesContext);

/** Unread messages and message requests together, for the tab. */
export function useUnreadTotal(): number {
  const { ready } = useMessaging();
  return useQuery({ ...unreadQuery, enabled: ready }).data?.total ?? 0;
}

export function useBox(box: Box) {
  const { ready } = useMessaging();
  return useInfiniteQuery({ ...boxQuery(box), enabled: ready, select: conversationsOf });
}

export function useThread(conversationId: string | undefined) {
  const { ready } = useMessaging();
  return useQuery({ ...threadQuery(conversationId ?? ''), enabled: ready && conversationId !== undefined });
}

export function useConversationWith(username: string | undefined) {
  const { ready } = useMessaging();
  return useQuery({ ...withQuery(username ?? ''), enabled: ready && username !== undefined });
}

const NONE: OutboxEntry[] = [];
const never = () => () => {};

/** The messages that are still on their way out, of all conversations. */
export function useOutbox(): OutboxEntry[] {
  const outbox = useMessaging().messaging?.outbox;
  return useSyncExternalStore(outbox?.subscribe ?? never, outbox?.get ?? (() => NONE), () => NONE);
}
