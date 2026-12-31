import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { Hero, EmptyState, SpecRow, GatedReason, Mono, AccentBlock } from '../components/ui/primitives.jsx';
import { Pills, Button, Dropdown, Field } from '../components/ui/controls.jsx';
import ReelsPlayer from '../components/ui/ReelsPlayer.jsx';
import LoadFailed from '../components/ui/LoadFailed.jsx';
import { ControlRailSkeleton, ReelsPlayerSkeleton } from '../components/ui/Skeleton.jsx';
import { useAuth } from '../hooks/AuthContext.jsx';
import { VrIcon } from '../components/icons/index.jsx';
import { FORMAT_FILTER_LABELS } from '../utils/mediaFormat.js';
import { useT } from '../i18n/index.jsx';

const SORTS = [
  { label: 'FOR YOU', value: 'for_you' },
  { label: 'NEWEST', value: 'newest' },
  { label: 'TOP', value: 'trending' },
  { label: 'MOST VIEWED', value: 'views' },
  { label: 'MOST LIKED', value: 'likes' },
  { label: 'OLDEST', value: 'oldest' },
  { label: 'A→Z', value: 'alphabetical' },
  { label: 'SHUFFLE', value: 'shuffle' },
];
const VALID_SORTS = SORTS.map((option) => option.value);
// /api/reels page size here: enough for the deep-link lookup and empty state.
const REELS_PAGE_SIZE = 60;
const CODEC_DEFAULT = 'HEVC 2K (Raw Master)';
const CODEC_OPTS = [
  { label: FORMAT_FILTER_LABELS.hevc, value: CODEC_DEFAULT },
  { label: FORMAT_FILTER_LABELS.h264, value: 'H264 (Browser/VR)' },
  { label: FORMAT_FILTER_LABELS.all, value: 'ALL CODECS' },
];
// A creator feed (?author=) lists the creator's posts newest first in every codec,
// as their profile does; a tag or place feed ranks by TOP, as its Explore page
// does. A link that names its own codec or sort keeps it.
function codecFrom(params) {
  const value = (params.get('codec') || '').toLowerCase();
  if (value === 'h264') return 'H264 (Browser/VR)';
  if (value === 'all' || (!value && params.get('author'))) return 'ALL CODECS';
  return CODEC_DEFAULT;
}
function sortFrom(params) {
  const value = params.get('sort');
  if (VALID_SORTS.includes(value)) return value;
  if (params.get('author')) return 'newest';
  return params.get('tag') || params.get('location') ? 'trending' : 'for_you';
}

export default function ReelsPage() {
  const t = useT();
  const navigate = useNavigate();
  const routeLocation = useLocation();
  // /reels/<post id> is a reel's own address; ?post=<id> still works.
  const { postId } = useParams();
  const { user, loading: authLoading, setUser } = useAuth();
  // Beta: regular users get search plus the feed switch; the library filters,
  // utilities and immersive preview stay with admins.
  const isAdmin = user?.role === 'admin';
  // Deep-link support (Explore → Reels): ?folder&codec(h264|hevc|all)
  // &search&tag&sort&play=<video path> preselects filters and starts the
  // player at that exact reel. `deepPlay` is consumed (cleared) as soon as
  // the user touches any filter so later refetches start at index 0.
  const [searchParams, setSearchParams] = useSearchParams();
  const deepPost = postId || searchParams.get('post');
  const [data, setData] = useState(null);
  const [folder, setFolder] = useState(searchParams.get('folder') || 'ALL FOLDERS');
  const [codec, setCodec] = useState(() => codecFrom(searchParams));
  const [search, setSearch] = useState(searchParams.get('search') || '');
  const [activeTag, setActiveTag] = useState(searchParams.get('tag') || '');
  const [activeLocation, setActiveLocation] = useState(searchParams.get('location') || '');
  const [sort, setSort] = useState(() => sortFrom(searchParams));
  const [deepPlay, setDeepPlay] = useState(() => searchParams.get('play'));
  const [feedScope, setFeedScope] = useState(searchParams.get('feed') === 'following' ? 'following' : 'discover');
  const activeAuthor = searchParams.get('author') || '';
  // Testing aid: `media=stereo` keeps only 3D (SBS/TB) reels.
  const [only3d, setOnly3d] = useState(searchParams.get('media') === 'stereo');

  // Re-sync when navigating Explore → Reels while already mounted (same
  // route, new query string — state initializers above don't re-run).
  useEffect(() => {
    const play = searchParams.get('play');
    if (play || deepPost) {
      const f = searchParams.get('folder');
      if (f) setFolder(f);
      setCodec(codecFrom(searchParams));
      setSearch(searchParams.get('search') || '');
      setActiveTag(searchParams.get('tag') || '');
      setActiveLocation(searchParams.get('location') || '');
      setFeedScope(searchParams.get('feed') === 'following' ? 'following' : 'discover');
      setOnly3d(searchParams.get('media') === 'stereo');
      setSort(sortFrom(searchParams));
      setDeepPlay(play);
    }
  }, [searchParams, postId]); // eslint-disable-line react-hooks/exhaustive-deps
  const [tunnel, setTunnel] = useState('');
  const [showTunnel, setShowTunnel] = useState(false);
  const [spatJob, setSpatJob] = useState(null);
  const [spatMsg, setSpatMsg] = useState('');
  const [refreshKey, setRefreshKey] = useState(0);
  // RETRY after a failed list: a new request, not the admin rescan that refreshKey asks for.
  const [retryKey, setRetryKey] = useState(0);
  const [loadError, setLoadError] = useState(null);
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const searchRef = useRef(null);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 250);
    return () => clearTimeout(t);
  }, [search]);

  const codecParam =
    codec === 'ALL CODECS' ? 'all' : codec === 'H264 (Browser/VR)' ? 'h264' : 'hevc';
  // The list depends on who is viewing, not on auth finishing or the user object
  // being replaced; keying on these avoids a second /api/reels when auth resolves.
  const viewerId = user?.id || null;
  const followingAuthLoading = feedScope === 'following' && authLoading;

  useEffect(() => {
    if (followingAuthLoading) return;
    if (feedScope === 'following' && !viewerId) {
      const next = routeLocation.pathname + '?' + searchParams.toString();
      navigate('/login?next=' + encodeURIComponent(next), { replace: true });
      return;
    }
    setLoadError(null);
    api
      .get('/api/reels', {
        folder,
        codec: codecParam,
        search: debouncedSearch,
        tag: activeTag || undefined,
        location: activeLocation || undefined,
        feed: feedScope === 'following' ? 'following' : undefined,
        author: activeAuthor || undefined,
        post: deepPost || undefined,
        media: only3d ? 'stereo' : undefined,
        sort,
        // The player builds its own feed; this page needs only the first page.
        limit: REELS_PAGE_SIZE,
        refresh: refreshKey > 0,
      })
      .then((r) => {
        setData(r);
        if (folder !== 'ALL FOLDERS' && !r.folders.includes(folder)) {
          setFolder('ALL FOLDERS');
        }
      })
      .catch((error) => {
        if (error?.status === 401 && feedScope === 'following') {
          setUser(null);
          const next = routeLocation.pathname + '?' + searchParams.toString();
          navigate('/login?next=' + encodeURIComponent(next), { replace: true });
          return;
        }
        setLoadError(error || new Error('Request failed'));
      });
  }, [folder, codecParam, debouncedSearch, activeTag, activeLocation, feedScope, activeAuthor, deepPost, only3d, sort, refreshKey, retryKey, followingAuthLoading, viewerId, navigate, searchParams, setUser]);

  // Every filter change drops the deep link: a /reels/<id> address goes back to /reels.
  const replaceParams = (nextParams) => {
    if (postId) navigate({ pathname: '/reels', search: '?' + nextParams.toString() }, { replace: true });
    else setSearchParams(nextParams, { replace: true });
  };

  const clearDeepLink = () => {
    setDeepPlay(null);
    if (postId || searchParams.get('play') || searchParams.get('post')) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.delete('play');
      nextParams.delete('post');
      replaceParams(nextParams);
    }
  };

  const clearTagFilter = () => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('tag');
    nextParams.delete('location');
    nextParams.delete('play');
    nextParams.delete('post');
    clearDeepLink();
    setActiveTag('');
    setActiveLocation('');
    replaceParams(nextParams);
  };

  const toggle3d = () => {
    const next = !only3d;
    const nextParams = new URLSearchParams(searchParams);
    if (next) nextParams.set('media', 'stereo');
    else nextParams.delete('media');
    nextParams.delete('play');
    nextParams.delete('post');
    setDeepPlay(null);
    setOnly3d(next);
    replaceParams(nextParams);
  };

  const changeFeed = (value) => {
    if (value === 'following' && !user) {
      navigate('/login?next=' + encodeURIComponent('/reels?feed=following'));
      return;
    }
    setDeepPlay(null);
    setFeedScope(value);
    if (value === 'following') setFolder('ALL FOLDERS');
    const nextParams = new URLSearchParams(searchParams);
    if (value === 'following') nextParams.set('feed', 'following');
    else nextParams.delete('feed');
    nextParams.delete('play');
    nextParams.delete('post');
    replaceParams(nextParams);
  };

  const videos = data?.videos || [];
  const deepIndex = deepPlay ? videos.findIndex((v) => v.path === deepPlay) : -1;
  const deepPostId = deepPost || (deepIndex >= 0 ? videos[deepIndex]?.post_id : null);
  // The player builds its own feed, so a post-less file is sent by path, not by its index here.
  // The list is one page, so a ?play= path past it is still sent; /player resolves it.
  const deepPath = !deepPostId && deepPlay ? deepPlay : null;
  // Without a ?play= deep link the player's params do not depend on the list,
  // so it starts loading alongside /api/reels instead of after it.
  const playerEarly = !deepPlay && feedScope !== 'following' && debouncedSearch === search;
  const playerParams = {
    folder,
    codec: codecParam,
    search: debouncedSearch,
    sort,
    ...(activeTag ? { tag: activeTag } : {}),
    ...(activeLocation ? { location: activeLocation } : {}),
    ...(feedScope === 'following' ? { feed: 'following' } : {}),
    ...(activeAuthor ? { author: activeAuthor } : {}),
    ...(only3d ? { media: 'stereo' } : {}),
    ...(deepPostId ? { post: deepPostId } : {}),
    ...(deepPath ? { play: deepPath } : {}),
    ...(tunnel ? { tunnel } : {}),
  };

  const folders = data?.folders || [];
  const has3d = folders.includes('testpipeline-3d');

  const spatialize = async () => {
    if (spatJob) return;
    setSpatMsg('QUEUING LOCAL SPATIALIZATION…');
    try {
      const r = await api.post('/api/reels/spatialize', {});
      setSpatJob(r.job_id);
      setSpatMsg(`SPATIALIZING ${r.queued.length} CLIP(S) — DEPTH + STEREO WARP (LOCAL)…`);
    } catch (e) {
      setSpatMsg(`✗ ${String(e.message || e)}`);
    }
  };

  useEffect(() => {
    if (!spatJob) return undefined;
    const t = setInterval(async () => {
      try {
        const r = await api.get(`/api/reels/spatialize/jobs/${spatJob}`);
        if (r.messages?.length) setSpatMsg(r.messages[r.messages.length - 1]);
        if (r.status === 'complete') {
          clearInterval(t);
          setSpatJob(null);
          const n = r.result?.generated?.length || 0;
          const f = r.result?.failed?.length || 0;
          setSpatMsg(`✓ ${n} SBS MASTER(S) IN testpipeline-3d${f ? ` — ${f} failed` : ''}`);
          setRefreshKey((k) => k + 1);
        } else if (r.status === 'failed') {
          clearInterval(t);
          setSpatJob(null);
          setSpatMsg(`✗ SPATIALIZATION FAILED: ${r.error?.[0] || 'unknown error'}`);
        }
      } catch {
        /* transient poll error — keep polling */
      }
    }, 2000);
    return () => clearInterval(t);
  }, [spatJob]);

  const folderOpts = [{ label: 'ALL FOLDERS', value: 'ALL FOLDERS' }, ...folders.map((f) => ({ label: f, value: f }))];

  return (
    <div className="sx-reels-page sx-wide-page">
      <Hero title={t('reels.title')} />

      {activeAuthor ? (
        <div className="sx-active-tag-filter" role="status">
          <span>{t('reels.creatorFeed')}</span>
          <strong>{'@' + activeAuthor}</strong>
          <button
            type="button"
            onClick={() => {
              const nextParams = new URLSearchParams(searchParams);
              nextParams.delete('author');
              nextParams.delete('play');
              nextParams.delete('post');
              setDeepPlay(null);
              replaceParams(nextParams);
            }}
          >
            {t('reels.clear')}
          </button>
        </div>
      ) : null}

      {activeTag ? (
        <div className="sx-active-tag-filter" role="status">
          <span>{t('reels.tagFeed')}</span>
          <strong>{'#' + activeTag}</strong>
          <button
            type="button"
            onClick={clearTagFilter}
          >
            {t('reels.clear')}
          </button>
        </div>
      ) : null}

      {activeLocation ? (
        <div className="sx-active-tag-filter" role="status">
          <span>{t('reels.locationFeed')}</span>
          <strong>{activeLocation.toUpperCase()}</strong>
          <button
            type="button"
            onClick={clearTagFilter}
          >
            {t('reels.clear')}
          </button>
        </div>
      ) : null}

      {/* ─── Control Section (2 Rows: Filters + Utilities) ── */}
      <div className="sx-control-rail-stacked">
        {/* Row 1: Filters (Folder, Codec, Search, Sort) */}
        <div className="sx-control-rail-row">
          <div className="sx-control-group" style={{ flex: 1, flexWrap: 'wrap' }}>
            <Pills
              options={[
                { label: t('reels.forYou'), value: 'discover' },
                { label: t('vr.following'), value: 'following' },
              ]}
              value={feedScope}
              onChange={changeFeed}
              ariaLabel={t('reels.feed')}
              className="sx-feed-switch"
            />
            {isAdmin ? (
              <>
                <div style={{ flex: '1 1 150px', minWidth: 0 }}>
                  <Dropdown
                    value={folder}
                    options={folderOpts}
                    onChange={(v) => { clearDeepLink(); setFolder(v); }}
                    placeholder="Target folder…"
                  />
                </div>
                <Pills options={CODEC_OPTS} value={codec} onChange={(v) => { clearDeepLink(); setCodec(v); }} ariaLabel="Format" />
                <Button
                  variant={only3d ? 'primary' : 'secondary'}
                  onClick={toggle3d}
                  aria-pressed={only3d}
                  title="Show only 3D (SBS/TB) reels. Testing filter."
                >
                  3D
                </Button>
              </>
            ) : null}
            <div className="sx-reels-search" style={{ flex: '2 1 160px', minWidth: 0, position: 'relative' }}>
              <span className="sx-reels-search-glyph" aria-hidden="true">⌕</span>
              <input
                ref={searchRef}
                className="sx-input"
                style={{ paddingRight: search ? '28px' : undefined }}
                placeholder={t('reels.search')}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="search"
                aria-label={t('reels.searchAria')}
                value={search}
                onChange={(e) => { clearDeepLink(); setSearch(e.target.value); }}
              />
              {search ? (
                <button
                  type="button"
                  className="sx-search-clear"
                  onClick={() => setSearch('')}
                  aria-label={t('reels.clearSearch')}
                >
                  ✕
                </button>
              ) : null}
            </div>
            {isAdmin ? (
              <div style={{ flex: '1 1 120px', minWidth: 0 }}>
                <Dropdown
                  value={sort}
                  options={SORTS}
                  onChange={(v) => { clearDeepLink(); setSort(v); }}
                  placeholder="Sort by…"
                />
              </div>
            ) : null}
          </div>
        </div>

        {/* Row 2: Actions & Utilities (Reset, Quest & Tools, Proxy, Spatialize) */}
        {isAdmin ? (
          <div className="sx-control-rail-row">
            <div className="sx-control-group" style={{ flexWrap: 'wrap' }}>
              <Button onClick={() => setRefreshKey((k) => k + 1)} title="Rescan video library">
                ↻
              </Button>
              <Button
                variant={showTunnel ? 'primary' : 'secondary'}
                onClick={() => setShowTunnel((s) => !s)}
              >
                {showTunnel ? '▾ Hide Tools' : '▸ Quest & Tools'}
              </Button>
              <Button onClick={() => navigate('/reels/immersive-preview')}>
                <VrIcon /> IMMERSIVE PREVIEW
              </Button>
              {folder === 'testpipeline' && !has3d ? (
                <Button disabled={!!spatJob} loading={!!spatJob} onClick={spatialize}>
                  <VrIcon /> Spatialize (2D→3D)
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {spatMsg ? <Mono>{spatMsg}</Mono> : null}

      {showTunnel ? (
        <AccentBlock
          title="META QUEST 3 / VR HTTPS TUNNEL"
          lines={[
            'To view 4K Square reels in Meta Quest 3 Browser over Wi-Fi, pass your secure HTTPS tunnel URL below.',
          ]}
          code={['npx localtunnel --port 8000', '# or: ngrok http 8000']}
        >
          <div style={{ marginTop: 'var(--sx-3)' }}>
            <Field label="TUNNEL URL (e.g. https://your-tunnel.loca.lt)">
              <input
                className="sx-input"
                placeholder="https://your-tunnel.dev"
                value={tunnel}
                onChange={(e) => setTunnel(e.target.value)}
              />
            </Field>
            <Button onClick={() => navigate('/reels/immersive-preview')}>
              OPEN DESKTOP IMMERSIVE PREVIEW
            </Button>
          </div>
        </AccentBlock>
      ) : null}

      {/* Player Mount */}
      {loadError ? (
        <LoadFailed title={t('reels.loadFailed')} error={loadError} onRetry={() => setRetryKey((key) => key + 1)} />
      ) : data === null && !playerEarly ? (
        <>
          <ControlRailSkeleton label={t('reels.loadingControls')} />
          <ReelsPlayerSkeleton label={t('reels.loading')} />
        </>
      ) : data !== null && !videos.length && deepPost ? (
        // Opened from a link to one reel that no longer resolves: the filters are not the cause.
        <EmptyState title={t('reels.notAvailable')} text={t('reels.notAvailableText')}>
          <Button onClick={clearDeepLink}>{t('reels.watchOther')}</Button>
        </EmptyState>
      ) : data !== null && !videos.length && feedScope === 'following' && !debouncedSearch && !activeTag && !activeLocation && !activeAuthor && !only3d ? (
        <EmptyState title={t('reels.nothingFollowed')} text={t('reels.nothingFollowedText')}>
          <Button as={Link} to="/explore">{t('reels.findPeople')}</Button>
        </EmptyState>
      ) : data !== null && !videos.length ? (
        isAdmin ? (
          <EmptyState
            title="NO VIDEOS MATCH CURRENT FILTERS"
            text="Try adjusting the folder, format filter, or search query — or render new videos from the Video page."
          />
        ) : (
          <EmptyState
            title={t('reels.none')}
            text={t('reels.noneText')}
          />
        )
      ) : (
        <div>
          <ReelsPlayer params={playerParams} revealOnLoad />
          {videos.some((v) => v.tunnel_url) ? (
            <GatedReason>TUNNEL ACTIVE — META QUEST WILL STREAM DIRECTLY OVER SECURE PROXY</GatedReason>
          ) : null}
        </div>
      )}
    </div>
  );
}
