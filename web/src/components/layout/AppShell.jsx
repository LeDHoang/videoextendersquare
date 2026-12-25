import { useEffect, useState } from 'react';
import { Outlet, useLocation, useNavigationType } from 'react-router-dom';
import HeaderBar from './HeaderBar.jsx';
import Sidebar from './Sidebar.jsx';
import Footer from './Footer.jsx';
import MobileBottomNav from './MobileBottomNav.jsx';
import ErrorBoundary from '../ErrorBoundary.jsx';
import { HealthProvider, useHealthContext } from '../../hooks/HealthContext.jsx';
import { ConfigProvider, useConfigContext } from '../../hooks/ConfigContext.jsx';
import { MessagingProvider } from '../../hooks/MessagingContext.jsx';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { GatedReason } from '../ui/primitives.jsx';
import MessageDock from '../messaging/MessageDock.jsx';
import NoticeBanner from './NoticeBanner.jsx';
import TermsNotice from './TermsNotice.jsx';
import { UploadsBanner, UploadsProvider } from '../../hooks/UploadsContext.jsx';
import ReelShareDialog from '../messaging/ReelShareDialog.jsx';

function Shell() {
  const { unreachable } = useAuth();
  const health = useHealthContext();
  const { config, setModels } = useConfigContext();
  const location = useLocation();
  const navigationType = useNavigationType();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [isVrActive, setIsVrActive] = useState(false);
  const [isFsActive, setIsFsActive] = useState(false);
  // The browser's own fullscreen shows only the player element, so the tab bar is for the CSS fullscreen alone.
  const [isRealFs, setIsRealFs] = useState(false);
  const [isPhone, setIsPhone] = useState(
    () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 700px)').matches,
  );

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const query = window.matchMedia('(max-width: 700px)');
    const onChange = () => setIsPhone(query.matches);
    onChange();
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);

  // ── VR / Fullscreen immersive detection (Reels only) ──
  useEffect(() => {
    const onVrEnter = () => setIsVrActive(true);
    const onVrExit = () => setIsVrActive(false);
    const onVrChange = (e) => {
      if (e && e.detail && typeof e.detail.inVR === 'boolean') setIsVrActive(e.detail.inVR);
    };
    const onFsEnter = () => setIsFsActive(true);
    const onFsExit = () => setIsFsActive(false);
    const onFsChange = () => {
      const el = document.fullscreenElement || document.webkitFullscreenElement;
      const isReelsFs =
        !!el &&
        (el.id === 'reelsFrame' ||
          el.id === 'sxReelsRoot' ||
          (el.closest && (el.closest('#sxReelsRoot') || el.closest('#reelsFrame'))) ||
          (el.querySelector && (el.querySelector('#reelsFrame') || el.querySelector('#sxReelsRoot'))));
      setIsFsActive(isReelsFs);
      setIsRealFs(!!el);
    };
    window.addEventListener('echo:vr-enter', onVrEnter);
    window.addEventListener('echo:vr-exit', onVrExit);
    window.addEventListener('echo:vrchange', onVrChange);
    window.addEventListener('echo:fullscreen-enter', onFsEnter);
    window.addEventListener('echo:fullscreen-exit', onFsExit);
    document.addEventListener('fullscreenchange', onFsChange);
    document.addEventListener('webkitfullscreenchange', onFsChange);
    return () => {
      window.removeEventListener('echo:vr-enter', onVrEnter);
      window.removeEventListener('echo:vr-exit', onVrExit);
      window.removeEventListener('echo:vrchange', onVrChange);
      window.removeEventListener('echo:fullscreen-enter', onFsEnter);
      window.removeEventListener('echo:fullscreen-exit', onFsExit);
      document.removeEventListener('fullscreenchange', onFsChange);
      document.removeEventListener('webkitfullscreenchange', onFsChange);
    };
  }, []);

  const isPlayerRoute = location.pathname === '/reels' || /^\/packs\/[^/]+$/.test(location.pathname);
  const immersive = isPlayerRoute && (isVrActive || isFsActive);
  const showBottomNav = isPlayerRoute && isFsActive && isPhone && !isVrActive && !isRealFs;
  // Left off the messages console and the immersive/fullscreen player (their own full-height layouts) and the
  // sign-in / recovery screens (single-screen flows that the footer would push past the fold).
  const showFooter = !immersive && !/^\/(messages|login|signup|forgot-password|reset-password)(\/|$)/.test(location.pathname);

  // Keep html/body class in sync so pure-CSS fallback also hides chrome
  useEffect(() => {
    const root = document.documentElement;
    const body = document.body;
    if (immersive) {
      root.classList.add('sx-vr-active');
      body.classList.add('sx-vr-active');
    } else {
      // Only clear if not in a transient VR state that webxr_vr.js also manages;
      // immersive already reflects the true state so safe to remove.
      root.classList.remove('sx-vr-active');
      body.classList.remove('sx-vr-active');
    }
  }, [immersive]);

  // A new page opens at the top; without this it kept the last page's scroll and opened mid-way down.
  // Back and Forward (POP) leave the browser's own scroll restoration alone.
  useEffect(() => {
    if (navigationType !== 'POP') window.scrollTo(0, 0);
  }, [location.pathname, navigationType]);

  // Close immersive chrome when navigating away from /reels while fullscreen
  useEffect(() => {
    if (!isPlayerRoute && document.fullscreenElement) {
      // Let fullscreen persist but header will re-appear via `immersive` flag
    }
  }, [isPlayerRoute]);

  return (
    <>
      {/* Accessible Skip Link */}
      <a href="#main-content" className="sx-skip-link">
        Skip to main content
      </a>

      {/* Global High-Density Utility Top Bar — auto-hidden in Reels immersive VR / fullscreen */}
      <HeaderBar onToggleSidebar={() => setDrawerOpen((prev) => !prev)} sidebarOpen={drawerOpen} hidden={immersive} />

      {/* Main Grid Shell */}
      <div
        className={`sx-shell ${drawerOpen ? 'sx-sidebar-open' : ''} ${immersive ? 'sx-immersive' : ''}`}
        style={{ minHeight: immersive ? '100dvh' : 'calc(100dvh - var(--sx-header-h))' }}
      >
        {/* Backdrop for Settings Drawer on mobile */}
        <div
          className={`sx-drawer-backdrop ${drawerOpen ? 'sx-open' : ''}`}
          onClick={() => setDrawerOpen(false)}
          aria-hidden="true"
        />

        {/* Settings / Diagnostics Drawer */}
        <Sidebar
          health={health}
          config={config}
          setModels={setModels}
          isOpen={drawerOpen}
          onClose={() => setDrawerOpen(false)}
        />

        {/* Main Content Area */}
        <main id="main-content" className="sx-main" tabIndex="-1">
          {unreachable ? <GatedReason>CAN’T REACH ECHO · RETRYING</GatedReason> : null}
          {!immersive ? <TermsNotice /> : null}
          {!immersive ? <NoticeBanner /> : null}
          {!immersive ? <UploadsBanner /> : null}
          <ErrorBoundary resetKey={location.pathname}>
            <Outlet />
          </ErrorBoundary>
        </main>

        {showFooter ? <Footer /> : null}
      </div>
      {showBottomNav ? <MobileBottomNav /> : null}
      {!immersive && !location.pathname.startsWith('/messages') ? <MessageDock /> : null}
      {/* Phones open the player in CSS fullscreen, which counts as immersive; the dialog stays so Share
          still opens. Only VR drops it: the headset shell shows its own share sheet. */}
      {!isVrActive ? <ReelShareDialog /> : null}
    </>
  );
}

export default function AppShell() {
  const { user } = useAuth();
  return (
    <MessagingProvider key={user?.id || 'anonymous'}>
      <HealthProvider>
        <ConfigProvider>
          <UploadsProvider>
            <Shell />
          </UploadsProvider>
        </ConfigProvider>
      </HealthProvider>
    </MessagingProvider>
  );
}
