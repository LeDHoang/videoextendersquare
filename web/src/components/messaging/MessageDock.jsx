import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useMessaging } from '../../hooks/MessagingContext.jsx';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { IndustrialMessageIcon } from '../icons/index.jsx';
import MessagingPanel from './MessagingPanel.jsx';
import { useT } from '../../i18n/index.jsx';

const GLYPH_PATHS = {
  minimize: 'M5 12h14',
  expand: 'M5 5h14v14H5z',
  close: 'M6 6l12 12M18 6L6 18',
};

function DockGlyph({ kind }) {
  return (
    <svg className="sx-message-dock-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="square" aria-hidden="true">
      <path d={GLYPH_PATHS[kind]} />
    </svg>
  );
}

export default function MessageDock() {
  const t = useT();
  const navigate = useNavigate();
  const { user } = useAuth();
  const messaging = useMessaging();
  const { pathname } = useLocation();
  // Opening swaps the launcher for the dock (and closing swaps back), which would drop focus to <body>.
  const focusNext = useRef(null);
  const launcherRef = useRef(null);
  const titleRef = useRef(null);
  useEffect(() => {
    if (!focusNext.current) return;
    const target = focusNext.current === 'dock' ? titleRef.current : launcherRef.current;
    focusNext.current = null;
    target?.focus();
  });
  if (!user) return null;
  const unread = messaging.unread.total;
  if (!messaging.dockOpen) {
    // The reels player has its own bottom-right controls (comment Send); the header Messages link covers access there.
    if (pathname.startsWith('/reels')) return null;
    return (
      <button
        type="button"
        className="sx-message-launcher"
        ref={launcherRef}
        onClick={() => {
          focusNext.current = 'dock';
          messaging.setDockOpen(true);
          if (messaging.selectedId) messaging.loadConversation(messaging.selectedId).catch(() => {});
        }}
        // Starts with the words on the key, so voice control finds it by what it shows.
        aria-label={(unread ? t('dock.unread', { count: unread > 99 ? '99+' : unread }) : t('dock.message')) + t('dock.open')}
      >
        <IndustrialMessageIcon className="sx-message-launcher-icon" />
        {t('dock.message')} {unread ? <span>{unread > 99 ? '99+' : unread}</span> : null}
      </button>
    );
  }
  return (
    <section className={`sx-message-dock ${messaging.dockMinimized ? 'sx-minimized' : ''}`} aria-label={t('dock.compact')}>
      <header>
        <button
          type="button"
          className="sx-message-dock-title"
          ref={titleRef}
          title={t('dock.full')}
          onClick={() => navigate(messaging.selectedId ? `/messages/${encodeURIComponent(messaging.selectedId)}` : '/messages')}
        >
          <IndustrialMessageIcon className="sx-message-dock-icon" />{t('msg.title')}
        </button>
        {unread ? <span className="sx-message-dock-status sx-hot">{t('dock.unreadCount', { count: unread })}</span> : null}
        <button
          type="button"
          onClick={() => {
            const expanding = messaging.dockMinimized;
            messaging.setDockMinimized(!messaging.dockMinimized);
            if (expanding && messaging.selectedId) messaging.loadConversation(messaging.selectedId).catch(() => {});
          }}
          aria-label={messaging.dockMinimized ? t('dock.expand') : t('dock.minimize')}
        >
          <DockGlyph kind={messaging.dockMinimized ? 'expand' : 'minimize'} />
        </button>
        <button type="button" onClick={() => { focusNext.current = 'launcher'; messaging.setDockOpen(false); }} aria-label={t('dock.close')}>
          <DockGlyph kind="close" />
        </button>
      </header>
      {!messaging.dockMinimized ? <MessagingPanel compact /> : null}
    </section>
  );
}
