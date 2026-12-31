import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../api/client.js';
import ExploreTile, { formatCompactCount } from '../components/explore/ExploreTile.jsx';
import PackTile from '../components/packs/PackTile.jsx';
import {
  ChipRow,
  DensityToggle,
  ExploreHeader,
  HeaderButton,
  Segmented,
  StatStrip,
  TabGroup,
  Toolbar,
  gridClassName,
  useGridDensity,
} from '../components/explore/ExploreChrome.jsx';
import { ShuffleIcon } from '../components/icons/index.jsx';
import { Button } from '../components/ui/controls.jsx';
import { EmptyState, Mono } from '../components/ui/primitives.jsx';
import { ExploreGridSkeleton } from '../components/ui/Skeleton.jsx';
import LoadFailed from '../components/ui/LoadFailed.jsx';
import useExplorePreviews from '../hooks/useExplorePreviews.js';
import { useMessaging } from '../hooks/MessagingContext.jsx';
import { useAuth } from '../hooks/AuthContext.jsx';
import { useConfigContext } from '../hooks/ConfigContext.jsx';
import { useDocumentTitle } from '../hooks/useDocumentTitle.js';
import { FORMAT_FILTER_LABELS } from '../utils/mediaFormat.js';
import useMasonry from '../hooks/useMasonry.js';
import useMoreReels from '../hooks/useMoreReels.js';
import { tileAspect } from '../utils/aspect.js';
import { reelPath } from '../utils/profileLinks.js';
import { useT } from '../i18n/index.jsx';

const SORT_OPTIONS = [
  { label: 'TOP', key: 'explore.sortTop', value: 'trending' },
  { label: 'NEWEST', key: 'explore.sortNewest', value: 'newest' },
  { label: 'MOST VIEWED', key: 'explore.sortViews', value: 'views' },
  { label: 'MOST LIKED', key: 'explore.sortLikes', value: 'likes' },
];

// The feed comes in pages of this many reels; LOAD MORE REELS fetches the next.
const REEL_PAGE_SIZE = 48;

const CODEC_OPTIONS = [
  { label: FORMAT_FILTER_LABELS.hevc, value: 'hevc' },
  { label: FORMAT_FILTER_LABELS.h264, value: 'h264' },
  { label: FORMAT_FILTER_LABELS.all, value: 'all' },
];

function readableKey(value) {
  return String(value || '').normalize('NFC').trim().toLowerCase();
}

export default function LocationExplorePage() {
  const t = useT();
  const messaging = useMessaging();
  const { user } = useAuth();
  // Beta: RANK and SOURCE stay with admins.
  const isAdmin = user?.role === 'admin';
  const { config } = useConfigContext();
  const packDiscoveryEnabled = config?.features?.reel_packs?.discovery !== false;
  const { key: routeKey = '' } = useParams();
  const navigate = useNavigate();
  const requestedKey = readableKey(routeKey);
  const [sort, setSort] = useState('trending');
  const [codec, setCodec] = useState('hevc');
  const [contentType, setContentType] = useState('all');
  const [density, setDensity] = useGridDensity();
  const [refreshKey, setRefreshKey] = useState(0);
  const [data, setData] = useState(null);
  const [packData, setPackData] = useState(null);
  // RETRY after a failed feed: a new request, not the rescan and shuffle that refreshKey asks for.
  const [retryKey, setRetryKey] = useState(0);
  const [error, setError] = useState(null);
  const [packError, setPackError] = useState('');
  const { items: videos, previewMessage } = useExplorePreviews(data?.videos);
  const masonryRef = useMasonry(videos.map((video) => ({ key: video.path, aspect: tileAspect(video) })), density);

  // SHUFFLE rescans and asks for a shuffled feed, whose cursor keeps that order for the later pages.
  const feedSort = refreshKey > 0 ? 'shuffle' : sort;
  const fetchFeed = (params) => api.get('/api/reels/locations/' + encodeURIComponent(requestedKey), {
    codec,
    sort: feedSort,
    limit: REEL_PAGE_SIZE,
    ...params,
  });

  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);

    fetchFeed({ refresh: refreshKey > 0 })
      .then((response) => {
        if (alive) setData(response);
      })
      .catch((requestError) => {
        if (!alive) return;
        setError(requestError || new Error('Request failed'));
        setData({
          location: { name: requestedKey, slug: requestedKey, reel_count: 0, views: 0, likes: 0 },
          related_locations: [],
          videos: [],
          count: 0,
        });
      });

    return () => {
      alive = false;
    };
  }, [requestedKey, codec, sort, refreshKey, retryKey]);

  useEffect(() => {
    let alive = true;
    setPackData(null);
    setPackError('');
    if (!packDiscoveryEnabled) {
      setPackData({ items: [], total: 0, next_offset: null });
      return () => { alive = false; };
    }
    api.get('/api/packs', { location: requestedKey, offset: 0, limit: 12 })
      .then((response) => {
        if (alive) setPackData(response);
      })
      .catch((requestError) => {
        if (!alive) return;
        setPackError(String(requestError.message || requestError));
        setPackData({ items: [], total: 0, next_offset: null });
      });
    return () => { alive = false; };
  }, [packDiscoveryEnabled, requestedKey, refreshKey]);

  const location = data?.location;
  // The route only knows the slug ("tokyo--japan"); title the tab with the place name once it loads.
  useDocumentTitle(location?.name || t('explore.location'));
  const displayName = (location?.name || requestedKey).toUpperCase();
  const locationSlug = location?.slug || requestedKey;
  const relatedLocations = data?.related_locations || [];
  const packs = packData?.items || [];

  const updatePack = (updated) => {
    setPackData((current) => ({
      ...(current || {}),
      items: (current?.items || []).map((pack) => pack.id === updated.id ? updated : pack),
    }));
  };

  const openReel = (video) => {
    // A posted reel opens at /reels/<id> in this location's feed; Reels ranks a location
    // feed by TOP in HEVC already, so only a changed rank or format is named.
    if (video.post_id) {
      const query = new URLSearchParams({ location: locationSlug });
      if (sort !== 'trending') query.set('sort', sort);
      if (codec !== 'hevc') query.set('codec', codec);
      navigate(reelPath(video.post_id, query));
      return;
    }
    const query = new URLSearchParams({
      folder: 'ALL FOLDERS',
      codec,
      sort,
      location: locationSlug,
      play: video.path,
    });
    navigate('/reels?' + query.toString());
  };

  const playLocationFeed = () => {
    if (!videos.length) return;
    openReel(videos[0]);
  };

  const reelsVisible = contentType !== 'packs';
  const packsVisible = packDiscoveryEnabled && contentType !== 'reels';
  const loading = data === null || (packDiscoveryEnabled && packData === null);
  const reelCount = data ? data.count ?? videos.length : null;
  const { loadingMore, loadMore, moreRef } = useMoreReels(data, setData, !loading && reelsVisible, (cursor) => fetchFeed({ cursor }));
  const tabs = [
    { label: t('explore.all'), value: 'all', count: data ? reelCount + (packDiscoveryEnabled ? packData?.total ?? 0 : 0) : null },
    { label: t('explore.reels'), value: 'reels', count: reelCount },
    ...(packDiscoveryEnabled ? [{ label: t('explore.packs'), value: 'packs', count: packData ? packData.total : null }] : []),
  ];
  const stats = [
    { label: t('explore.totalReels'), value: reelCount ?? '—' },
    ...(packDiscoveryEnabled ? [{ label: t('explore.curatedPacks'), value: packData ? packData.total : '—' }] : []),
    { label: t('explore.views'), value: location ? formatCompactCount(location.views) : '—', accent: true, phone: true },
    { label: t('explore.likes'), value: location ? formatCompactCount(location.likes) : '—', phone: true },
    { label: t('explore.relatedPlaces'), value: data ? relatedLocations.length : '—' },
  ];

  return (
    <div className="sx-tag-page sx-wide-page">
      <nav className="sx-tag-breadcrumb" aria-label={t('explore.breadcrumb')}>
        <Link to="/explore">{t('explore.title')}</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{displayName}</span>
      </nav>

      <ExploreHeader
        title={displayName}
        actions={(
          <>
            <HeaderButton primary icon="▶" disabled={!videos.length} onClick={playLocationFeed}>
              PLAY LOCATION FEED
            </HeaderButton>
            <HeaderButton
              className="sx-xh-btn sx-xh-btn--icon-phone"
              icon={<ShuffleIcon className="sx-pf-icon" />}
              onClick={() => setRefreshKey((key) => key + 1)}
              title={t('explore.rescan')}
            >
              SHUFFLE
            </HeaderButton>
          </>
        )}
      />
      <div className="sx-explore-filters">
      <StatStrip stats={stats} />
      <ChipRow
        label={t('explore.relatedPlacesLabel')}
        prefix=""
        chips={relatedLocations.map((related) => {
          const hint = [
            related.same_country ? t('explore.sameCountry') : '',
            related.distance_km != null ? '≈' + related.distance_km + ' KM' : '',
          ].filter(Boolean).join(' · ');
          return {
            key: related.slug,
            to: '/explore/location/' + encodeURIComponent(related.slug),
            label: related.name,
            count: related.reel_count,
            hint,
          };
        })}
      />

      <Toolbar>
        <TabGroup tabs={tabs} value={contentType} onChange={setContentType} ariaLabel={t('explore.contentType')} />
        <div className="sx-xh-ctl-group">
          {isAdmin ? (
            <>
              <Segmented label={t('explore.rank')} options={SORT_OPTIONS.map((row) => ({ ...row, label: t(row.key) }))} value={sort} onChange={setSort} />
              <Segmented label={t('explore.format')} options={CODEC_OPTIONS} value={codec} onChange={setCodec} />
            </>
          ) : null}
          <DensityToggle value={density} onChange={setDensity} />
        </div>
      </Toolbar>
      </div>

      {previewMessage ? <Mono>{previewMessage}</Mono> : null}
      {/* When the feed failed, its own RETRY below covers the packs too. */}
      {packError && !error ? (
        <div className="sx-error-box" role="alert">
          <span>{t('explore.packError', { error: packError })}</span>
          <Button onClick={() => setRefreshKey((key) => key + 1)}>{t('common.retryCaps')}</Button>
        </div>
      ) : null}

      {error ? (
        <LoadFailed title={t('explore.placeLoadFailed')} error={error} onRetry={() => setRetryKey((key) => key + 1)} />
      ) : loading ? (
        <ExploreGridSkeleton label={t('explore.feedLoading', { name: displayName })} />
      ) : !videos.length && !packs.length ? (
        <EmptyState
          title={t('explore.placeEmptyTitle', { place: displayName })}
          text={t('explore.placeEmptyText')}
          hint={t('explore.placeEmptyHint')}
        />
      ) : (
        <>
          {packsVisible && packs.length ? (
            <section className="sx-pack-explore-section" aria-labelledby="sx-location-pack-title">
              <div className="sx-pack-section-head">
                <div><span>{t('explore.curatedIn', { place: displayName })}</span><h2 id="sx-location-pack-title">{t('explore.reelPacks')}</h2></div>
                {packData?.next_offset != null ? (
                  <Button onClick={() => navigate('/explore?type=packs&search=' + encodeURIComponent(displayName))}>VIEW ALL PACKS</Button>
                ) : null}
              </div>
              <div className="sx-pack-grid">
                {packs.map((pack) => (
                  <PackTile
                    key={pack.id}
                    pack={pack}
                    onOpen={(item) => navigate('/packs/' + encodeURIComponent(item.id) + '?play=1')}
                    onShare={(target) => messaging.openShare(target)}
                    onChanged={updatePack}
                    source="location_explore"
                  />
                ))}
              </div>
            </section>
          ) : null}
          {reelsVisible && videos.length ? (
            <>
              <div className="sx-tag-grid-heading">
                <h2>{sort === 'trending' ? t('explore.topReels') : t('explore.placeReels')}</h2>
                <span>{reelCount + ' RESULT' + (reelCount === 1 ? '' : 'S')}</span>
              </div>
              <div ref={masonryRef} className={gridClassName(density)}>
                {videos.map((video) => (
                  <ExploreTile
                    key={video.path}
                    video={video}
                    onOpen={openReel}
                    onShare={(item) => messaging.openShare(item)}
                  />
                ))}
              </div>
              {data?.next_cursor ? (
                <div ref={moreRef} className="sx-profile-load-more">
                  <Button loading={loadingMore} disabled={loadingMore} onClick={loadMore}>{t('explore.loadMore')}</Button>
                </div>
              ) : null}
            </>
          ) : null}
          {(!reelsVisible || !videos.length) && (!packsVisible || !packs.length) ? (
            <p className="sx-mono" role="status">
              {contentType === 'packs' ? t('explore.noPacksPlace') : t('explore.noReelsView')}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}
