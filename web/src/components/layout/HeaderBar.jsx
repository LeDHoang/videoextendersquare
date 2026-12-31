import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { api } from '../../api/client.js';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { useMessaging } from '../../hooks/MessagingContext.jsx';
import { useWallet } from '../../hooks/WalletContext.jsx';
import { AnimatedEchoLogo } from '../icons/AnimatedEchoLogo.jsx';
import { IndustrialCreditsIcon, IndustrialLogoutIcon, LocationIcon } from '../icons/index.jsx';
import IconButton from '../ui/IconButton.jsx';
import { HEADER_NAV, NAV, accountNav } from './nav.js';
import { reelPath } from '../../utils/profileLinks.js';
import { useT } from '../../i18n/index.jsx';
import LanguageMenu from './LanguageMenu.jsx';

function compactCount(value) {
  const count = Number(value) || 0;
  if (count >= 1000000) return parseFloat((count / 1000000).toFixed(1)) + 'M';
  if (count >= 1000) return parseFloat((count / 1000).toFixed(1)) + 'K';
  return String(count);
}

// Video and Image are admin-only in the beta; others fall through to an Explore search.
function commandFallback(query, isAdmin) {
  const value = query.toLowerCase();
  if (value.includes('upload') || value.includes('post') || value.includes('share') || value.includes('publish')) return '/upload';
  if (value === 'explore' || value === 'gallery' || value === 'browse') return '/explore';
  if (value === 'reels' || value === 'vr' || value === 'quest' || value === '3d') return '/reels';
  if (isAdmin && (value === 'video' || value === 'extend video')) return '/video';
  if (isAdmin && (value === 'image' || value === 'photo' || value === 'picture')) return '/image';
  return '/explore?search=' + encodeURIComponent(query);
}

// Centre the initials by their ink, not their advance box: in a monospace face a wide
// letter beside a narrow one (W beside E) sits up to half a pixel off the disc's centre.
function useInkCentring(ref, text) {
  const [shift, setShift] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || !text || !document.fonts) return undefined;
    let live = true;
    document.fonts.ready.then(() => {
      const ctx = live && document.createElement('canvas').getContext('2d');
      if (!ctx) return;
      const style = getComputedStyle(el);
      // Measured at 100× the size, so the ink bounds are precise to a hundredth of a pixel.
      ctx.font = `${style.fontWeight} ${parseFloat(style.fontSize) * 100}px ${style.fontFamily}`;
      const m = ctx.measureText(text);
      setShift((m.width - m.actualBoundingBoxRight + m.actualBoundingBoxLeft) / 200);
    });
    return () => { live = false; };
  }, [ref, text]);
  return shift;
}

function AccountAvatar({ user }) {
  const label = (user?.display_name || user?.username || '?').trim();
  const initials = user?.avatar_url ? '' : label.slice(0, 2).toUpperCase();
  const ref = useRef(null);
  const shift = useInkCentring(ref, initials);
  return (
    <span ref={ref} className="sx-account-avatar" style={{ backgroundColor: user?.avatar_color || 'var(--sx-accent)' }}>
      {user?.avatar_url ? (
        <img src={user.avatar_url} alt="" />
      ) : (
        <span style={shift ? { position: 'relative', left: shift.toFixed(2) + 'px' } : undefined}>{initials}</span>
      )}
    </span>
  );
}

export default function HeaderBar({ onToggleSidebar, sidebarOpen = false, hidden = false }) {
  const t = useT();
  const { user, loading: authLoading, logout } = useAuth();
  const isAdmin = user?.role === 'admin';
  const messaging = useMessaging();
  const { wallet, lastAward } = useWallet();
  const [awardFlash, setAwardFlash] = useState(null);
  const location = useLocation();
  const navigate = useNavigate();
  const searchInputRef = useRef(null);
  const searchBoxRef = useRef(null);
  const accountRef = useRef(null);
  const requestSequence = useRef(0);
  const [searchVal, setSearchVal] = useState('');
  const [tagSuggestions, setTagSuggestions] = useState([]);
  const [userSuggestions, setUserSuggestions] = useState([]);
  const [postSuggestions, setPostSuggestions] = useState([]);
  const [placeSuggestions, setPlaceSuggestions] = useState([]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchFailed, setSearchFailed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [accountOpen, setAccountOpen] = useState(false);
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);

  useEffect(() => {
    if (!lastAward) return undefined;
    setAwardFlash(lastAward);
    const timer = setTimeout(() => setAwardFlash(null), lastAward.jackpot ? 4500 : 2500);
    return () => clearTimeout(timer);
  }, [lastAward]);

  const selectable = [
    ...userSuggestions.map((item) => ({ type: 'user', item })),
    ...placeSuggestions.map((item) => ({ type: 'place', item })),
    ...tagSuggestions.map((item) => ({ type: 'tag', item })),
    ...postSuggestions.map((item) => ({ type: 'post', item })),
  ];

  useEffect(() => {
    const handleKeyDown = (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setMobileSearchOpen(true);
        searchInputRef.current?.focus();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  useEffect(() => {
    if (mobileSearchOpen) {
      const timer = setTimeout(() => {
        searchInputRef.current?.focus();
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [mobileSearchOpen]);

  useEffect(() => {
    const closeOnOutsideClick = (event) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(event.target)) {
        setSearchOpen(false);
        setActiveIndex(-1);
        if (mobileSearchOpen) {
          setMobileSearchOpen(false);
        }
      }
      if (accountRef.current && !accountRef.current.contains(event.target)) {
        setAccountOpen(false);
      }
    };
    document.addEventListener('pointerdown', closeOnOutsideClick);
    return () => document.removeEventListener('pointerdown', closeOnOutsideClick);
  }, [mobileSearchOpen]);

  useEffect(() => {
    setSearchOpen(false);
    setAccountOpen(false);
    setMobileSearchOpen(false);
    setActiveIndex(-1);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!searchOpen) return undefined;
    const query = searchVal.trim();
    const sequence = ++requestSequence.current;
    const timer = setTimeout(() => {
      setSearchBusy(true);
      api.get('/api/search/suggestions', { q: query, limit: 6 })
        .then((response) => {
          if (sequence !== requestSequence.current) return;
          setSearchFailed(false);
          setTagSuggestions(response.tags || []);
          setUserSuggestions(response.users || []);
          setPostSuggestions(response.posts || []);
          setPlaceSuggestions(response.locations || []);
        })
        .catch(() => {
          if (sequence === requestSequence.current) {
            setSearchFailed(true);
            setTagSuggestions([]);
            setUserSuggestions([]);
            setPostSuggestions([]);
            setPlaceSuggestions([]);
          }
        })
        .finally(() => {
          if (sequence === requestSequence.current) setSearchBusy(false);
        });
    }, query ? 140 : 0);
    return () => clearTimeout(timer);
  }, [searchVal, searchOpen]);

  const closeSearchAndNavigate = (destination) => {
    setSearchOpen(false);
    setMobileSearchOpen(false);
    setActiveIndex(-1);
    searchInputRef.current?.blur();
    navigate(destination);
    setSearchVal('');
  };

  const openResult = (result) => {
    if (!result) return;
    if (result.type === 'user') {
      closeSearchAndNavigate('/profile/' + encodeURIComponent(result.item.username));
    } else if (result.type === 'tag') {
      closeSearchAndNavigate('/explore/tag/' + encodeURIComponent(result.item.slug));
    } else if (result.type === 'place') {
      closeSearchAndNavigate('/explore/location/' + encodeURIComponent(result.item.slug));
    } else if (result.item.id) {
      closeSearchAndNavigate(reelPath(result.item.id));
    } else {
      const params = new URLSearchParams({
        folder: 'ALL FOLDERS',
        codec: 'all',
        sort: 'newest',
        play: result.item.path,
      });
      closeSearchAndNavigate('/reels?' + params.toString());
    }
  };

  const runContentSearch = () => {
    const query = searchVal.trim();
    if (query) closeSearchAndNavigate('/explore?search=' + encodeURIComponent(query));
  };

  const handleSearchKeyDown = (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setSearchOpen(false);
      setMobileSearchOpen(false);
      setActiveIndex(-1);
      searchInputRef.current?.blur();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setSearchOpen(true);
      setActiveIndex((current) => selectable.length ? (current + 1) % selectable.length : -1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      setSearchOpen(true);
      setActiveIndex((current) => selectable.length ? (current <= 0 ? selectable.length - 1 : current - 1) : -1);
      return;
    }
    if (event.key === 'Enter' && searchVal.trim()) {
      event.preventDefault();
      const selected = selectable[activeIndex] || selectable[0];
      if (selected) openResult(selected);
      else closeSearchAndNavigate(commandFallback(searchVal.trim(), isAdmin));
    }
  };

  // On Reels, press the player's own VR button inside this click, so WebXR keeps the user
  // activation and the headset notice and support checks still run. Elsewhere, go to Reels.
  const enterVr = () => {
    const playerVrButton = location.pathname.startsWith('/reels') ? document.getElementById('vrBtn') : null;
    if (playerVrButton) playerVrButton.click();
    else navigate('/reels');
  };

  const resultCount = selectable.length;
  const showSearchMenu = Boolean(searchOpen && (searchBusy || resultCount || searchVal.trim()));

  const renderSearchResults = () => (
    <div className="sx-command-results">
      <div className="sx-command-results-head">
        <span>{searchVal.trim() ? [t('header.people'), t('header.places'), t('header.tags'), t('header.posts')].join(' + ') : t('header.popular')}</span>
        <span>{searchBusy ? 'SCANNING…' : resultCount + ' FOUND'}</span>
      </div>
      <div id="sx-global-search-results" role="listbox">
        {userSuggestions.length ? <div className="sx-command-group-label">{t('header.people')}</div> : null}
        {userSuggestions.map((person, index) => (
          <button
            type="button"
            id={'sx-search-result-' + index}
            key={'user-' + person.id}
            role="option"
            tabIndex={-1}
            aria-selected={index === activeIndex}
            className={'sx-command-result ' + (index === activeIndex ? 'sx-active' : '')}
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => setActiveIndex(index)}
            onClick={() => openResult({ type: 'user', item: person })}
          >
            <AccountAvatar user={person} />
            <span className="sx-command-result-copy">
              <strong>@{person.username}</strong>
              <small>{person.display_name + ' · ' + compactCount(person.follower_count) + (person.follower_count === 1 ? ' FOLLOWER' : ' FOLLOWERS')}</small>
            </span>
            <span className="sx-command-result-arrow" aria-hidden="true">↗</span>
          </button>
        ))}
        {placeSuggestions.length ? <div className="sx-command-group-label">{t('header.places')}</div> : null}
        {placeSuggestions.map((place, placeIndex) => {
          const index = userSuggestions.length + placeIndex;
          return (
            <button
              type="button"
              id={'sx-search-result-' + index}
              key={'place-' + place.slug}
              role="option"
              tabIndex={-1}
              aria-selected={index === activeIndex}
              className={'sx-command-result ' + (index === activeIndex ? 'sx-active' : '')}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => openResult({ type: 'place', item: place })}
            >
              <span className="sx-command-result-mark"><LocationIcon /></span>
              <span className="sx-command-result-copy">
                <strong>{place.name}</strong>
                <small>{place.reel_count + ' POSTS · ' + compactCount(place.views) + ' VIEWS'}</small>
              </span>
              <span className="sx-command-result-arrow" aria-hidden="true">↗</span>
            </button>
          );
        })}
        {tagSuggestions.length ? <div className="sx-command-group-label">{t('header.tags')}</div> : null}
        {tagSuggestions.map((tag, tagIndex) => {
          const index = userSuggestions.length + placeSuggestions.length + tagIndex;
          return (
            <button
              type="button"
              id={'sx-search-result-' + index}
              key={'tag-' + tag.slug}
              role="option"
              tabIndex={-1}
              aria-selected={index === activeIndex}
              className={'sx-command-result ' + (index === activeIndex ? 'sx-active' : '')}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => openResult({ type: 'tag', item: tag })}
            >
              <span className="sx-command-result-mark">#</span>
              <span className="sx-command-result-copy">
                <strong>{tag.name}</strong>
                <small>{tag.reel_count + ' POSTS · ' + compactCount(tag.views) + ' VIEWS · ' + tag.reason}</small>
              </span>
              <span className="sx-command-result-arrow" aria-hidden="true">↗</span>
            </button>
          );
        })}
        {postSuggestions.length ? <div className="sx-command-group-label">{t('header.posts')}</div> : null}
        {postSuggestions.map((post, postIndex) => {
          const index = userSuggestions.length + placeSuggestions.length + tagSuggestions.length + postIndex;
          return (
            <button
              type="button"
              id={'sx-search-result-' + index}
              key={'post-' + post.id}
              role="option"
              tabIndex={-1}
              aria-selected={index === activeIndex}
              className={'sx-command-result ' + (index === activeIndex ? 'sx-active' : '')}
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => openResult({ type: 'post', item: post })}
            >
              <span className="sx-command-result-mark">▶</span>
              <span className="sx-command-result-copy">
                <strong>{post.title || post.path.split('/').pop()}</strong>
                <small>{'@' + post.creator.username + ' · ' + compactCount(post.views) + ' VIEWS'}</small>
              </span>
              <span className="sx-command-result-arrow" aria-hidden="true">↗</span>
            </button>
          );
        })}
      </div>
      {!searchBusy && searchVal.trim() && !resultCount ? (
        searchFailed
          ? <div className="sx-command-empty" role="alert">{t('header.searchFailed')}</div>
          : <div className="sx-command-empty">{t('header.noResults')}</div>
      ) : null}
      {searchVal.trim() ? (
        <button type="button" className="sx-command-search-all" onMouseDown={(event) => event.preventDefault()} onClick={runContentSearch}>
          <span>{t('header.searchAll')}</span>
          <small>{'“' + searchVal.trim() + '”'}</small>
        </button>
      ) : null}
    </div>
  );

  return (
    <header
      className={'sx-top-bar ' + (hidden ? 'sx-top-bar--hidden ' : '') + (mobileSearchOpen ? 'sx-top-bar--mobile-search-active' : '')}
      aria-hidden={hidden ? 'true' : undefined}
      style={hidden ? { pointerEvents: 'none' } : undefined}
    >
      {mobileSearchOpen ? (
        <div className="sx-mobile-search-row" ref={searchBoxRef}>
          <IconButton
            className="sx-mobile-search-back-btn"
            onClick={() => {
              setMobileSearchOpen(false);
              setSearchOpen(false);
              setActiveIndex(-1);
            }}
            label={t('header.closeSearch')}
            title={t('header.closeSearch')}
          >
            ←
          </IconButton>
          <div className="sx-command-box sx-command-box--mobile-active sx-command-box--open">
            <span className="sx-command-icon" aria-hidden="true">⌕</span>
            <input
              ref={searchInputRef}
              type="text"
              className="sx-command-input"
              placeholder={t('header.searchPlaceholder')}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="search"
              value={searchVal}
              onChange={(event) => {
                setSearchVal(event.target.value);
                setSearchOpen(true);
                setActiveIndex(-1);
              }}
              onKeyDown={handleSearchKeyDown}
              role="combobox"
              aria-label={t('header.searchLabel')}
              aria-autocomplete="list"
              aria-expanded={showSearchMenu}
              aria-controls="sx-global-search-results"
              aria-activedescendant={activeIndex >= 0 ? 'sx-search-result-' + activeIndex : undefined}
            />
            {searchVal ? (
              <button
                type="button"
                className="sx-mobile-search-clear-btn"
                onClick={() => {
                  setSearchVal('');
                  searchInputRef.current?.focus();
                }}
                aria-label={t('header.clearQuery')}
              >
                ✕
              </button>
            ) : null}
            {searchBusy ? <span className="sx-command-busy-indicator">…</span> : null}
          </div>
          {showSearchMenu ? renderSearchResults() : null}
        </div>
      ) : (
        <>
          <div className="sx-top-left">
            <IconButton onClick={onToggleSidebar} title={t('header.sidebarTitle')} label={t('header.toggleSidebar')} aria-expanded={sidebarOpen}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" aria-hidden="true">
                <path d="M4 7h16M4 12h16M4 17h16" />
              </svg>
            </IconButton>
            <NavLink to="/reels" className="sx-top-brand" title="ECHO 2K Engine">
              <AnimatedEchoLogo className="sx-top-logo" title="ECHO Logo" />
              <span className="sx-wordmark" data-echo="ECHO">ECHO</span>
            </NavLink>
            <nav className="sx-top-nav" aria-label="Global Routes">
              {HEADER_NAV.map(({ to, key }) => (
                <NavLink key={to} to={to} className={({ isActive }) => 'sx-top-link ' + (isActive ? 'sx-active' : '')}>{t(key)}</NavLink>
              ))}
            </nav>
            <button type="button" className="sx-top-vr-btn" onClick={enterVr} title={t('header.enterVr')} aria-label={t('header.enterVr')}>
              <NAV.reels.Icon className="sx-top-vr-icon" aria-hidden="true" />
              <span className="sx-top-vr-label">{t('header.enterVr')}</span>
            </button>
          </div>

          <div className="sx-top-center">
            <div ref={searchBoxRef} className={'sx-command-box ' + (searchOpen ? 'sx-command-box--open' : '')}>
              <span className="sx-command-icon" aria-hidden="true">⌕</span>
              <input
                ref={searchInputRef}
                type="text"
                className="sx-command-input"
                placeholder={t('header.searchPlaceholder')}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="search"
                value={searchVal}
                onChange={(event) => {
                  setSearchVal(event.target.value);
                  setSearchOpen(true);
                  setActiveIndex(-1);
                }}
                onFocus={() => setSearchOpen(true)}
                onKeyDown={handleSearchKeyDown}
                role="combobox"
                aria-label={t('header.searchLabel')}
                aria-autocomplete="list"
                aria-expanded={showSearchMenu}
                aria-controls="sx-global-search-results"
                aria-activedescendant={activeIndex >= 0 ? 'sx-search-result-' + activeIndex : undefined}
              />
              <div className="sx-command-kbd" aria-hidden="true">
                {searchBusy ? <span>…</span> : <><span>⌘</span><span>K</span></>}
              </div>

              {showSearchMenu ? renderSearchResults() : null}
            </div>
          </div>

          <div className="sx-top-right">
            {/* Mobile-only Search Trigger Button */}
            <IconButton
              className="sx-top-search-trigger"
              onClick={() => {
                setMobileSearchOpen(true);
                setSearchOpen(true);
              }}
              title={t('header.search')}
              label={t('header.openSearch')}
            >
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="square" aria-hidden="true">
                <circle cx="10.5" cy="10.5" r="6" />
                <path d="M15 15l5 5" />
              </svg>
            </IconButton>

            {/* Right-side actions, in this order: UPLOAD (the one filled action), credits,
                messages, then the account avatar. They are links, so they can open in a new
                tab and report aria-current. Signed out, upload needs an account, so the one
                filled action is SIGN IN instead (CREATE ACCOUNT is a tab on that page). */}
            {user ? (
              <>
                <NavLink
                  to={NAV.upload.to}
                  className="sx-top-action-btn sx-desktop-only"
                  title={t('header.uploadTitle')}
                >
                  {t(NAV.upload.key)}
                </NavLink>
                <IconButton
                  as={NavLink}
                  to={NAV.upload.to}
                  variant="primary"
                  className="sx-mobile-tablet-only"
                  title={t('header.uploadMobileTitle')}
                  label={t(NAV.upload.key)}
                >
                  <NAV.upload.Icon className="sx-top-btn-svg" />
                </IconButton>
              </>
            ) : authLoading ? null : (
              // Not while the account check runs: it may be retrying with the session still good.
              <button
                type="button"
                className="sx-top-action-btn"
                onClick={() => navigate('/login?next=' + encodeURIComponent(location.pathname + location.search))}
              >
                {t('header.signIn')}
              </button>
            )}

            {user ? (
              <>
                <NavLink
                  to={NAV.credits.to}
                  className={`sx-top-credits-pill${awardFlash ? ' is-awarded' : ''}${awardFlash?.jackpot ? ' is-jackpot' : ''}${awardFlash?.jackpot === 'mega' ? ' is-mega' : ''}`}
                  title={t('header.walletTitle')}
                  aria-label={wallet?.available_credits != null ? t('header.creditsCount', { count: wallet.available_credits }) : t(NAV.credits.key)}
                >
                  <NAV.credits.Icon className="sx-top-btn-svg" />
                  <span>{wallet?.available_credits ?? '—'}</span>
                  {awardFlash && (
                    <span key={awardFlash.at} className="sx-top-credits-bubble" role="status" data-testid="credits-award-bubble">
                      {awardFlash.jackpot ? `JACKPOT +${awardFlash.amount}` : `+${awardFlash.amount}`}
                    </span>
                  )}
                </NavLink>
                <IconButton
                  as={NavLink}
                  to={NAV.messages.to}
                  title={t('header.messagesTitle')}
                  label={messaging.unread.total ? t('nav.unread', { label: t(NAV.messages.key), count: messaging.unread.total }) : t(NAV.messages.key)}
                >
                  <NAV.messages.Icon className="sx-top-btn-svg" />
                  {messaging.unread.total ? (
                    <span className="sx-top-badge">
                      {messaging.unread.total > 99 ? '99+' : messaging.unread.total}
                    </span>
                  ) : null}
                </IconButton>
              </>
            ) : null}

            <LanguageMenu />

            {/* Account Menu / Sign In */}
            <div className="sx-account-menu" ref={accountRef}>
              {authLoading ? (
                <span className="sx-account-loading">…</span>
              ) : user ? (
                <>
                  <IconButton
                    variant="plain"
                    className="sx-account-trigger"
                    onClick={() => setAccountOpen((open) => !open)}
                    aria-expanded={accountOpen}
                    label={t('header.accountMenu')}
                  >
                    <AccountAvatar user={user} />
                  </IconButton>
                  {accountOpen ? (
                    <div className="sx-account-popover">
                      <div className="sx-account-popover-head">
                        <strong>@{user.username}</strong>
                        <small>{user.display_name}</small>
                        <Link className="sx-account-popover-credits" to={NAV.credits.to}>
                          <IndustrialCreditsIcon className="sx-account-menu-icon" />
                          {t('header.menuCredits', { count: wallet?.available_credits ?? 0 })}
                        </Link>
                      </div>
                      {accountNav(user).map(({ to, key, Icon }) => (
                        <Link key={to} to={to}>{Icon ? <Icon className="sx-account-menu-icon" /> : null}{t(key)}</Link>
                      ))}
                      <button type="button" onClick={async () => { await logout(); navigate('/reels'); }}>
                        <IndustrialLogoutIcon className="sx-account-menu-icon" />{t('header.logOut')}
                      </button>
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        </>
      )}
    </header>
  );
}
