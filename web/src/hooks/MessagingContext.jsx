import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from './AuthContext.jsx';

const MessagingContext = createContext(null);
const EVENT_TYPES = [
  'message.created',
  'message.deleted',
  'conversation.read',
  'request.accepted',
  'request.declined',
  'conversation.blocked',
];

function readStored(key, fallback) {
  try {
    const value = sessionStorage.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

// A refresh returns only the newest page. Keep rows the user already paged in
// beyond it (older than the page's last row) so live events never collapse the list.
export function mergeFirstPage(previous, fresh, extended) {
  if (!extended || !fresh.length) return fresh;
  const seen = new Set(fresh.map((row) => row.id));
  const floor = fresh[fresh.length - 1].updated_at || '';
  const tail = previous.filter((row) => !seen.has(row.id) && (row.updated_at || '') < floor);
  return [...fresh, ...tail];
}

function clientId(prefix = 'message') {
  const random = typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);
  return `${prefix}:${random}`.slice(0, 64);
}

export function MessagingProvider({ children }) {
  const { user } = useAuth();
  const location = useLocation();
  const draftStorageKey = `echo:message-drafts:${user?.id || 'anonymous'}`;
  const [capabilities, setCapabilities] = useState(null);
  const [inbox, setInbox] = useState([]);
  const [requests, setRequests] = useState([]);
  const [unread, setUnread] = useState({ inbox: 0, requests: 0, total: 0 });
  const [boxCursors, setBoxCursors] = useState({ inbox: null, requests: null });
  const [boxLoadingMore, setBoxLoadingMore] = useState({ inbox: false, requests: false });
  const [messages, setMessages] = useState({});
  const [historyCursors, setHistoryCursors] = useState({});
  const [selectedId, setSelectedId] = useState(null);
  const [composeUsername, setComposeUsername] = useState('');
  const [drafts, setDrafts] = useState(() => readStored(draftStorageKey, {}));
  const [dockOpen, setDockOpen] = useState(() => readStored('echo:message-dock-open', false));
  const [dockMinimized, setDockMinimized] = useState(false);
  const [shareTarget, setShareTarget] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // The inbox and requests could not load: the list says so instead of "No conversations yet."
  const [boxesFailed, setBoxesFailed] = useState(false);
  const eventCursor = useRef(0);
  const boxRows = useRef({ inbox: [], requests: [] });
  const boxExtended = useRef({ inbox: false, requests: false });
  const boxCursorRef = useRef({ inbox: null, requests: null });
  const boxMoreInFlight = useRef({ inbox: false, requests: false });
  const refreshTimer = useRef(null);
  const conversationVisible = location.pathname.startsWith('/messages')
    || (dockOpen && !dockMinimized);
  // The two inbox pages load only where they show. Elsewhere the header badge
  // needs the unread count alone, which keeps every signed-in page load from
  // asking the server for 2 x 50 conversations.
  const boxesWanted = location.pathname.startsWith('/messages') || dockOpen || Boolean(shareTarget);
  const boxesWantedRef = useRef(boxesWanted);
  boxesWantedRef.current = boxesWanted;
  const boxesLoaded = useRef(false);

  const loadCapabilities = useCallback(async () => {
    try {
      setCapabilities(await api.get('/api/messages/capabilities'));
    } catch {
      setCapabilities(null);
    }
  }, []);

  const applyBox = useCallback((box, rows, cursor) => {
    boxRows.current[box] = rows;
    boxCursorRef.current[box] = cursor;
    if (box === 'requests') setRequests(rows);
    else setInbox(rows);
    setBoxCursors((current) => ({ ...current, [box]: cursor }));
  }, []);

  const loadBox = useCallback(async (box) => {
    if (!user) return null;
    const result = await api.get('/api/messages/bootstrap', { box, limit: 50 });
    const fresh = result.conversations || [];
    const extended = boxExtended.current[box];
    const rows = mergeFirstPage(boxRows.current[box], fresh, extended);
    // Once extended, the stored cursor still points past the loaded tail.
    applyBox(box, rows, extended && fresh.length ? boxCursorRef.current[box] : result.next_cursor || null);
    if (!result.next_cursor) boxExtended.current[box] = false;
    setUnread(result.unread || { inbox: 0, requests: 0, total: 0 });
    eventCursor.current = Math.max(eventCursor.current, Number(result.event_cursor) || 0);
    return result;
  }, [applyBox, user]);

  // Older conversations, appended after the ones already loaded.
  const loadMoreBox = useCallback(async (box) => {
    const cursor = boxCursorRef.current[box];
    if (!user || !cursor || boxMoreInFlight.current[box]) return null;
    boxMoreInFlight.current[box] = true;
    setBoxLoadingMore((current) => ({ ...current, [box]: true }));
    try {
      const result = await api.get('/api/messages/bootstrap', { box, limit: 50, cursor });
      const seen = new Set(boxRows.current[box].map((row) => row.id));
      const added = (result.conversations || []).filter((row) => !seen.has(row.id));
      boxExtended.current[box] = true;
      applyBox(box, [...boxRows.current[box], ...added], result.next_cursor || null);
      if (!result.next_cursor) boxExtended.current[box] = false;
      return result;
    } finally {
      boxMoreInFlight.current[box] = false;
      setBoxLoadingMore((current) => ({ ...current, [box]: false }));
    }
  }, [applyBox, user]);

  const refreshAll = useCallback(async () => {
    if (!user) return;
    try {
      await Promise.all([loadBox('inbox'), loadBox('requests')]);
      boxesLoaded.current = true;
      setBoxesFailed(false);
    } catch (requestError) {
      if (!boxesLoaded.current) setBoxesFailed(true);
      setError(requestError.message || 'Could not refresh messages.');
    }
  }, [loadBox, user]);

  const loadUnread = useCallback(async () => {
    if (!user) return null;
    const result = await api.get('/api/messages/unread-count');
    setUnread({ inbox: result.inbox || 0, requests: result.requests || 0, total: result.total || 0 });
    eventCursor.current = Math.max(eventCursor.current, Number(result.event_cursor) || 0);
    return result;
  }, [user]);

  // The boxes once they are loaded or wanted; otherwise the unread count alone.
  const refreshMessages = useCallback(() => {
    if (boxesLoaded.current || boxesWantedRef.current) return refreshAll();
    return loadUnread().catch(() => {});
  }, [loadUnread, refreshAll]);

  const loadConversation = useCallback(async (conversationId, options = {}) => {
    if (!conversationId || !user) return null;
    const params = { limit: 60 };
    if (options.before) params.before = options.before;
    const result = await api.get(`/api/messages/conversations/${encodeURIComponent(conversationId)}/messages`, params);
    setMessages((current) => ({
      ...current,
      [conversationId]: options.before
        ? [...(result.messages || []), ...(current[conversationId] || [])]
        : result.messages || [],
    }));
    setHistoryCursors((current) => ({ ...current, [conversationId]: result.next_before || null }));
    const latest = result.messages?.[result.messages.length - 1];
    if (options.markRead !== false && latest && latest.sender_id !== user.id) {
      api.post(`/api/messages/conversations/${encodeURIComponent(conversationId)}/read`, { message_id: latest.id })
        .then(() => refreshAll())
        .catch(() => {});
    }
    return result;
  }, [refreshAll, user]);

  // Only a signed-in user can message, and every anonymous first visit would
  // otherwise make this call (the provider remounts on sign-in).
  useEffect(() => {
    if (user) loadCapabilities();
  }, [loadCapabilities, user]);

  useEffect(() => {
    if (!user) {
      setInbox([]);
      setRequests([]);
      boxRows.current = { inbox: [], requests: [] };
      boxExtended.current = { inbox: false, requests: false };
      boxCursorRef.current = { inbox: null, requests: null };
      setBoxCursors({ inbox: null, requests: null });
      setUnread({ inbox: 0, requests: 0, total: 0 });
      setMessages({});
      setSelectedId(null);
      boxesLoaded.current = false;
      return undefined;
    }
    try {
      const pendingShare = JSON.parse(sessionStorage.getItem('echo:resume-share') || 'null');
      if (pendingShare?.target_id && Date.now() - Number(pendingShare.created_at || 0) < 10 * 60 * 1000) {
        setShareTarget({
          kind: pendingShare.kind === 'pack' ? 'pack' : 'reel',
          id: pendingShare.target_id,
        });
      } else if (pendingShare?.post_id && Date.now() - Number(pendingShare.created_at || 0) < 10 * 60 * 1000) {
        setShareTarget({ kind: 'reel', id: pendingShare.post_id });
      }
      sessionStorage.removeItem('echo:resume-share');
    } catch {
      // Resume is best effort.
    }
    // Where the boxes are wanted, the effect below loads them.
    if (!boxesWantedRef.current) loadUnread().catch(() => {});
    return undefined;
  }, [loadUnread, user]);

  useEffect(() => {
    if (user && boxesWanted && !boxesLoaded.current) refreshAll();
  }, [boxesWanted, refreshAll, user]);

  useEffect(() => {
    if (!user || typeof EventSource === 'undefined') return undefined;
    let source;
    let reconnectTimer;
    let stopped = false;
    const connect = () => {
      source = new EventSource(`/api/messages/events?after=${eventCursor.current}`, { withCredentials: true });
      const receive = (event) => {
        if (event.lastEventId) eventCursor.current = Math.max(eventCursor.current, Number(event.lastEventId) || 0);
        let payload = null;
        try {
          payload = JSON.parse(event.data || 'null');
        } catch {
          // A malformed event still triggers a safe list refresh.
        }
        clearTimeout(refreshTimer.current);
        refreshTimer.current = setTimeout(() => {
          refreshMessages();
          if (selectedId && (!payload?.conversation_id || payload.conversation_id === selectedId)) {
            loadConversation(selectedId, {
              markRead: conversationVisible && document.visibilityState !== 'hidden',
            }).catch(() => {});
          }
        }, 80);
      };
      EVENT_TYPES.forEach((type) => source.addEventListener(type, receive));
      source.onerror = () => {
        source.close();
        if (!stopped) reconnectTimer = setTimeout(connect, 1500);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(reconnectTimer);
      clearTimeout(refreshTimer.current);
      source?.close();
    };
  }, [conversationVisible, loadConversation, refreshMessages, selectedId, user]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'visible' && conversationVisible && selectedId) {
        loadConversation(selectedId).catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [conversationVisible, loadConversation, selectedId]);

  useEffect(() => {
    try {
      sessionStorage.setItem(draftStorageKey, JSON.stringify(drafts));
    } catch {
      // Draft persistence is best effort.
    }
  }, [draftStorageKey, drafts]);

  useEffect(() => {
    try {
      sessionStorage.setItem('echo:message-dock-open', JSON.stringify(dockOpen));
    } catch {
      // Dock state persistence is best effort.
    }
  }, [dockOpen]);

  const selectConversation = useCallback((conversationId, { dock = false } = {}) => {
    setSelectedId(conversationId || null);
    setComposeUsername('');
    if (dock) {
      setDockOpen(true);
      setDockMinimized(false);
    }
    if (conversationId) loadConversation(conversationId).catch((requestError) => {
      setError(requestError.message || 'Could not load conversation.');
    });
  }, [loadConversation]);

  const composeTo = useCallback((username, { dock = false } = {}) => {
    setSelectedId(null);
    setComposeUsername(username || '');
    if (dock) {
      setDockOpen(true);
      setDockMinimized(false);
    }
  }, []);

  const draftKey = selectedId ? `conversation:${selectedId}` : composeUsername ? `user:${composeUsername}` : 'new';
  const draft = drafts[draftKey] || '';
  const setDraft = useCallback((value) => {
    setDrafts((current) => ({ ...current, [draftKey]: value }));
  }, [draftKey]);

  const send = useCallback(async (payload) => {
    if (!selectedId && !composeUsername) throw new Error('Choose someone to message.');
    const outgoingId = payload.client_id || clientId(payload.kind || 'message');
    const optimistic = {
      id: `pending:${outgoingId}`,
      conversation_id: selectedId,
      sender_id: user.id,
      kind: payload.kind || 'text',
      content: payload.kind === 'emote'
        ? { emote: payload.emote }
        : payload.kind === 'gif'
          ? { url: payload.gif_url, preview_url: payload.gif_preview_url || payload.gif_url, title: payload.gif_title || '' }
          : { text: payload.text || '' },
      text: payload.emote || payload.text || '',
      created_at: new Date().toISOString(),
      pending: true,
    };
    const optimisticKey = selectedId || `user:${composeUsername}`;
    setMessages((current) => ({
      ...current,
      [optimisticKey]: [...(current[optimisticKey] || []), optimistic],
    }));
    setBusy(true);
    setError('');
    try {
      const body = { ...payload, client_id: outgoingId };
      const result = selectedId
        ? await api.post(`/api/messages/conversations/${encodeURIComponent(selectedId)}/messages`, body)
        : await api.post('/api/messages/direct', { ...body, username: composeUsername });
      const conversationId = result.conversation?.id || selectedId;
      setMessages((current) => {
        const target = (current[conversationId] || []).filter((item) => item.id !== optimistic.id);
        const alreadyPresent = target.some((item) => item.id === result.message.id);
        const next = { ...current, [conversationId]: alreadyPresent ? target : [...target, result.message] };
        if (optimisticKey !== conversationId) delete next[optimisticKey];
        return next;
      });
      setSelectedId(conversationId);
      setComposeUsername('');
      setDrafts((current) => ({ ...current, [draftKey]: '' }));
      await refreshAll();
      return result;
    } catch (requestError) {
      setMessages((current) => ({
        ...current,
        [optimisticKey]: (current[optimisticKey] || []).filter((item) => item.id !== optimistic.id),
      }));
      setError(requestError.message || 'Could not send message.');
      throw requestError;
    } finally {
      setBusy(false);
    }
  }, [composeUsername, draftKey, refreshAll, selectedId, user]);

  const decideRequest = useCallback(async (conversationId, decision) => {
    await api.post(`/api/messages/conversations/${encodeURIComponent(conversationId)}/${decision}`, {});
    await refreshAll();
    await loadConversation(conversationId);
  }, [loadConversation, refreshAll]);

  const deleteMessage = useCallback(async (messageId, conversationId) => {
    await api.delete(`/api/messages/${encodeURIComponent(messageId)}`);
    await loadConversation(conversationId);
    await refreshAll();
  }, [loadConversation, refreshAll]);

  const value = useMemo(() => ({
    capabilities,
    inbox,
    requests,
    unread,
    boxCursors,
    boxLoadingMore,
    loadMoreBox,
    messages,
    historyCursors,
    selectedId,
    composeUsername,
    draft,
    setDraft,
    dockOpen,
    setDockOpen,
    dockMinimized,
    setDockMinimized,
    shareTarget,
    openShare: setShareTarget,
    closeShare: () => setShareTarget(null),
    busy,
    error,
    setError,
    boxesFailed,
    refreshAll,
    loadBox,
    loadConversation,
    selectConversation,
    composeTo,
    send,
    decideRequest,
    deleteMessage,
  }), [
    capabilities, inbox, requests, unread, boxCursors, boxLoadingMore, loadMoreBox, messages, historyCursors, selectedId,
    composeUsername, draft, setDraft, dockOpen, dockMinimized, shareTarget, busy,
    error, boxesFailed, refreshAll, loadBox, loadConversation, selectConversation, composeTo,
    send, decideRequest, deleteMessage,
  ]);

  return <MessagingContext.Provider value={value}>{children}</MessagingContext.Provider>;
}

export function useMessaging() {
  const value = useContext(MessagingContext);
  if (!value) throw new Error('useMessaging must be used inside MessagingProvider');
  return value;
}

export { clientId };
