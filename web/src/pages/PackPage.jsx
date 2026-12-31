import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/client.js';
import ExploreTile, { formatCompactCount } from '../components/explore/ExploreTile.jsx';
import { DensityToggle, Segmented, gridClassName, useGridDensity } from '../components/explore/ExploreChrome.jsx';
import { CommentIcon, LikeIcon, RedoIcon, ReelPackIcon, ReportIcon, SaveIcon, ShareIcon, ViewIcon } from '../components/icons/index.jsx';
import PackCover from '../components/packs/PackCover.jsx';
import ReportDialog, { Dialog } from '../components/ReportDialog.jsx';
import ReelsPlayer from '../components/ui/ReelsPlayer.jsx';
import { Button, Dropdown } from '../components/ui/controls.jsx';
import { EmptyState } from '../components/ui/primitives.jsx';
import { ExploreGridSkeleton } from '../components/ui/Skeleton.jsx';
import { useToast } from '../components/ui/Toast.jsx';
import { useAuth } from '../hooks/AuthContext.jsx';
import { clientId, useMessaging } from '../hooks/MessagingContext.jsx';
import { formatDuration, formatPostResolution, imageDwellMs, imagePostLabel, packRuntime } from '../utils/mediaFormat.js';
import useMasonry from '../hooks/useMasonry.js';
import { tileAspect } from '../utils/aspect.js';
import { useT } from '../i18n/index.jsx';
import { formatDate } from '../i18n/format.js';

const VISIBILITY_OPTIONS = [
  { label: 'PUBLIC · DISCOVERABLE', key: 'pack.public', value: 'public' },
  { label: 'UNLISTED · LINK ONLY', key: 'pack.unlisted', value: 'unlisted' },
];

const VIEW_KEY = 'sx.pack.view';
const VIEW_OPTIONS = [
  { label: 'GALLERY', key: 'pack.gallery', value: 'gallery' },
  { label: 'LIST', key: 'pack.list', value: 'list' },
];
const MIN_PUBLISH = 3;

export function usePackView() {
  const [view, setViewState] = useState(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'gallery';
    } catch {
      return 'gallery';
    }
  });
  const setView = useCallback((next) => {
    setViewState(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      /* storage unavailable — the choice just won't persist */
    }
  }, []);
  return [view, setView];
}

function ReelThumb({ post }) {
  const src = post?.poster_url || (post?.media_type === 'image' ? post.preview_url || post.url : '');
  return src
    ? <img src={src} alt="" loading="lazy" draggable="false" />
    : <span className="sx-pk-thumb-empty" aria-hidden="true">▦</span>;
}

function ReelRow({ item, index, pack, onPlay }) {
  const t = useT();
  const number = String(index + 1).padStart(2, '0');
  const post = item.post;
  if (!item.available || !post) {
    return (
      <li>
        <button type="button" className="sx-pk-row sx-pk-row--gone" disabled>
          <span className="sx-pk-row-num">{number}</span>
          <span className="sx-pk-thumb"><ReelThumb post={null} /></span>
          <span className="sx-pk-row-copy">
            <strong>{t('pack.reelUnavailable')}</strong>
            <small>{t('pack.removed')}</small>
          </span>
          <span className="sx-pk-row-go">{t('pack.unavailableCaps')}</span>
        </button>
      </li>
    );
  }
  const owner = post.creator?.username || pack.creator?.username || 'creator';
  const place = [post.location?.city, post.location?.country].filter(Boolean).join(', ');
  const comments = post.comments_count ?? 0;
  const resolution = formatPostResolution(post);
  const imageLabel = imagePostLabel(post);
  const duration = formatDuration(imageLabel ? imageDwellMs(post) : post.duration_ms);
  return (
    <li>
      <button type="button" className="sx-pk-row" onClick={() => onPlay(index)} aria-label={t('pack.playRow', { title: post.title || t('common.untitledReelLower'), n: index + 1 })}>
        <span className="sx-pk-row-num">{number}</span>
        <span className="sx-pk-thumb">
          <ReelThumb post={post} />
          <span className="sx-pk-thumb-play" aria-hidden="true">▶</span>
        </span>
        <span className="sx-pk-row-copy">
          <strong>{post.title || post.filename || t('common.untitledReel')}</strong>
          <small>
            <span>@{owner}</span>
            {imageLabel ? <span className="sx-pk-chip">{imageLabel}</span> : null}
            {resolution ? <span className="sx-pk-chip">{resolution}</span> : null}
            {duration ? <span className="sx-pk-chip" aria-label={t('pack.runtime', { duration })}>{duration}</span> : null}
            {place ? <span className="sx-pk-chip">{place}</span> : null}
          </small>
        </span>
        <span className="sx-pk-row-stats">
          <span aria-label={(post.likes || 0) + ' likes'}><LikeIcon filled={!!post.liked_by_me} />{formatCompactCount(post.likes)}</span>
          <span aria-label={(post.views || 0) + ' views'}><ViewIcon />{formatCompactCount(post.views)}</span>
          <span aria-label={comments + ' comments'}><CommentIcon />{formatCompactCount(comments)}</span>
        </span>
        <span className="sx-pk-row-go" aria-hidden="true">{t('pack.play')}</span>
      </button>
    </li>
  );
}

export default function PackPage() {
  const t = useT();
  const { packId = '' } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user } = useAuth();
  const messaging = useMessaging();
  const toast = useToast();
  const [view, setView] = usePackView();
  const [density, setDensity] = useGridDensity();
  const [pack, setPack] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [dialog, setDialog] = useState('');
  const [dialogError, setDialogError] = useState('');
  const loadSeq = useRef(0);
  const playing = searchParams.get('play') === '1';
  const rawRequestedItem = Number(searchParams.get('item'));
  const requestedItem = Number.isFinite(rawRequestedItem) ? Math.max(0, Math.trunc(rawRequestedItem)) : 0;
  const restart = searchParams.get('restart') === '1';

  const load = useCallback(async ({ recordOpen = true } = {}) => {
    const seq = ++loadSeq.current;
    // Silent reloads (after a failed action or closing the player) must not wipe the message explaining why.
    if (recordOpen) setError('');
    try {
      const result = await api.get('/api/packs/' + encodeURIComponent(packId));
      if (seq !== loadSeq.current) return;
      setPack(result.pack);
      if (recordOpen) {
        api.post('/api/events', {
          event_type: 'pack_open',
          pack_id: result.pack.id,
          source: 'pack_detail',
          client_event_id: clientId('pack-open'),
        }).catch(() => {});
      }
    } catch (requestError) {
      if (seq !== loadSeq.current) return;
      setPack(null);
      setError(requestError.message || t('pack.unavailable'));
    }
  }, [packId]);

  useEffect(() => {
    setPack(null);
    setDialog('');
    load();
    return () => { loadSeq.current += 1; };
  }, [load]);

  const items = pack?.items || [];
  const masonryRef = useMasonry(items.map((item) => ({ key: item.id, aspect: item.available && item.post ? tileAspect(item.post) : 1 })), density);

  const openPlayer = ({ item = null, forceRestart = false } = {}) => {
    const next = new URLSearchParams(searchParams);
    next.set('play', '1');
    if (item === null) next.delete('item');
    else next.set('item', String(item));
    if (forceRestart) next.set('restart', '1');
    else next.delete('restart');
    setSearchParams(next);
  };

  const closePlayer = () => {
    const next = new URLSearchParams(searchParams);
    next.delete('play');
    next.delete('item');
    next.delete('restart');
    setSearchParams(next);
    load({ recordOpen: false });
  };

  const requireAccount = () => {
    if (user) return true;
    navigate('/login?next=' + encodeURIComponent('/packs/' + pack.id));
    return false;
  };

  const toggleLike = async () => {
    if (!pack || !requireAccount()) return;
    setBusy('like');
    setError('');
    try {
      const path = `/api/packs/${encodeURIComponent(pack.id)}/like`;
      const result = pack.liked_by_me ? await api.delete(path) : await api.put(path);
      setPack((current) => ({
        ...current,
        likes: result.likes,
        liked_by_me: result.liked_by_me,
        viewer_state: { ...current.viewer_state, liked: result.liked_by_me },
      }));
    } catch (requestError) {
      setError(requestError.message || t('pack.likeFailed'));
    } finally {
      setBusy('');
    }
  };

  const toggleSave = async () => {
    if (!pack || !requireAccount()) return;
    setBusy('save');
    setError('');
    try {
      const result = pack.saved_by_me
        ? await api.delete(`/api/packs/${encodeURIComponent(pack.id)}/save`)
        : await api.put(`/api/packs/${encodeURIComponent(pack.id)}/save`);
      setPack((current) => ({
        ...current,
        saved_by_me: result.saved,
        saves: result.saves,
        viewer_state: { ...current.viewer_state, saved: result.saved },
      }));
    } catch (requestError) {
      setError(requestError.message || t('pack.saveFailed'));
    } finally {
      setBusy('');
    }
  };

  const openReport = () => {
    if (!requireAccount()) return;
    setDialogError('');
    setDialog('report');
  };

  const submitReport = async ({ reason, details }) => {
    await api.post('/api/reports', {
      target_type: 'pack',
      target_id: pack.id,
      reason,
      details,
    });
    setError('');
    toast(t('common.reportSubmitted'));
  };

  const patchPack = async (action, body, failure) => {
    setBusy(action);
    setError('');
    try {
      const result = await api.patch(`/api/packs/${encodeURIComponent(pack.id)}`, {
        ...body,
        expected_revision: pack.revision,
      });
      setPack((current) => ({ ...current, ...result.pack }));
    } catch (requestError) {
      setError(requestError.message || failure);
      load({ recordOpen: false });
    } finally {
      setBusy('');
    }
  };

  const changeVisibility = (visibility) => {
    if (visibility === pack.visibility) return;
    patchPack('visibility', { visibility }, t('pack.visibilityFailed'));
  };

  const postStatusChange = async (action, path, failure, success) => {
    setBusy(action);
    setError('');
    try {
      const result = await api.post(`/api/packs/${encodeURIComponent(pack.id)}/${path}`, {
        expected_revision: pack.revision,
      });
      setPack(result.pack);
      toast(success);
    } catch (requestError) {
      setError(requestError.message || failure);
      await load({ recordOpen: false });
    } finally {
      setBusy('');
    }
  };

  const publishPack = () => {
    if ((pack.playable_count ?? 0) < MIN_PUBLISH) return;
    postStatusChange('publish', 'publish', t('pack.publishFailed'), t('pack.published'));
  };

  const unpublishPack = () => postStatusChange(
    'unpublish',
    'unpublish',
    t('pack.draftFailed'),
    t('pack.movedToDraft'),
  );

  const deletePack = async () => {
    setBusy('delete');
    setDialogError('');
    try {
      const query = '?expected_revision=' + encodeURIComponent(String(pack.revision));
      await api.delete('/api/packs/' + encodeURIComponent(pack.id) + query, { expected_revision: pack.revision });
      navigate('/profile/' + encodeURIComponent(pack.creator?.username || user?.username || '') + '?tab=packs');
    } catch (requestError) {
      setDialogError(requestError.message || t('pack.deleteFailed'));
      setBusy('');
    }
  };

  if (error && !pack) {
    return (
      <EmptyState title={t('pack.unavailableTitle')} text={error} hint={packId}>
        <Button as={Link} to="/explore">{t('pack.backToExplore')}</Button>
      </EmptyState>
    );
  }
  if (!pack) return <ExploreGridSkeleton label={t('pack.loading')} />;

  if (playing) {
    const playableTotal = Math.max(0, Number(pack.playable_count ?? items.filter((item) => item.available).length ?? 0));
    const clampedIndex = items.length ? Math.min(requestedItem, items.length - 1) : 0;
    return (
      <div className="sx-pack-player-page sx-wide-page">
        <div className="sx-pack-player-toolbar">
          <Button onClick={closePlayer}>{t('pack.details')}</Button>
          <strong>▦ {pack.title}</strong>
          <span>{playableTotal} AVAILABLE</span>
        </div>
        <ReelsPlayer
          params={{ pack_id: pack.id, restart }}
          initialIndex={clampedIndex}
          revealOnLoad
          revealAlign
        />
      </div>
    );
  }

  const isOwner = !!pack.viewer_state?.can_edit;
  const isDraft = pack.status === 'draft';
  const playable = pack.playable_count ?? 0;
  const resumeItemId = pack.progress?.current_item_id || null;
  const resumeIndexById = resumeItemId ? items.findIndex((item) => item.id === resumeItemId) : -1;
  const resumeIndex = resumeIndexById >= 0 ? resumeIndexById : (pack.progress?.item_index || 0);
  const hasResume = pack.progress?.phase === 'playing' && !!resumeItemId && resumeIndexById >= 0;
  const place = [pack.location?.city, pack.location?.country].filter(Boolean).join(', ');
  const status = isDraft ? t('pack.draft') : (pack.visibility === 'unlisted' ? t('pack.statusUnlisted') : t('pack.statusPublic'));
  const updated = pack.updated_at ? new Date(pack.updated_at) : null;
  const playItem = (index) => openPlayer({ item: index, forceRestart: true });
  const liked = !!pack.liked_by_me;
  const runtime = packRuntime(items);
  // Likes and saves read on their buttons; availability reads in the gallery footer.
  const stats = [
    [t('explore.reels'), ReelPackIcon, pack.reel_count ?? items.length],
    [t('explore.views'), ViewIcon, formatCompactCount(pack.views)],
    [t('pack.comments'), CommentIcon, formatCompactCount(pack.comments)],
  ];

  return (
    <div className="sx-pk sx-wide-page">
      {error ? (
        <div className="sx-error-box" role="alert">
          <span>{error}</span>
          <Button onClick={() => setError('')}>DISMISS</Button>
        </div>
      ) : null}

      <div className="sx-pk-grid">
        <section className="sx-pk-side" aria-label={t('pack.detailsLabel')}>
          <button
            type="button"
            className="sx-pk-cover"
            onClick={() => openPlayer({ item: hasResume ? resumeIndex : 0 })}
            disabled={playable <= 0}
            aria-label={t(hasResume ? 'pack.resumeTitle' : 'pack.playTitle', { title: pack.title || t('common.collection') })}
          >
            <PackCover pack={pack} decorative />
            {playable > 0 ? <span className="sx-pk-play">{hasResume ? '▶ RESUME' : '▶ PLAY COLLECTION'}</span> : null}
          </button>

          <div className="sx-pk-meta">
            <div className="sx-pk-kinds">
              <span className="sx-pk-kind">▦ {isDraft ? t('pack.collectionCaps') : t('common.reelPackCaps')}</span>
              <span className={'sx-pk-status' + (isDraft ? ' sx-pk-status--draft' : '')}>{status}</span>
            </div>
            <h1>{pack.title}</h1>
            <div className="sx-pk-creator">
              <span>{t('pack.curatedBy')}</span>{' '}
              <Link to={'/profile/' + encodeURIComponent(pack.creator?.username || '')}>@{pack.creator?.username || t('pack.creator')}</Link>
            </div>
            <p>{pack.description || t('pack.defaultDescription')}</p>
            {place ? <span className="sx-pack-location">{place}</span> : null}
            {pack.tags?.length ? (
              <div className="sx-pk-tags">
                {pack.tags.map((tag) => <Link key={tag} to={'/explore?search=' + encodeURIComponent('#' + tag)}>#{tag}</Link>)}
              </div>
            ) : null}
            {pack.needs_repair ? (
              <div className="sx-pack-repair" role="status">{t('pack.needsRepair')}</div>
            ) : null}
          </div>

          <div className="sx-pk-bar">
            <dl className="sx-pk-stats" aria-label={t('pack.stats')}>
              {stats.map(([label, Icon, value]) => (
                <div key={label} title={value + ' ' + label.toLowerCase()}>
                  <dt>
                    <Icon className="sx-pk-icon" />
                    <span className="sx-sr-only">{label}</span>
                  </dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>

            <div className="sx-pk-actions">
              <button
                type="button"
                className={'sx-pk-act' + (liked ? ' sx-pk-act--on' : '')}
                aria-pressed={liked}
                aria-label={t('pack.likeCount', { count: formatCompactCount(pack.likes) })}
                title={liked ? t('pack.liked') : t('pack.like')}
                disabled={busy === 'like'}
                onClick={toggleLike}
              >
                <LikeIcon className="sx-pk-icon" filled={liked} />
                {formatCompactCount(pack.likes)}
              </button>
              <button
                type="button"
                className={'sx-pk-act' + (pack.saved_by_me ? ' sx-pk-act--on' : '')}
                aria-pressed={!!pack.saved_by_me}
                aria-label={t('pack.saveCount', { count: formatCompactCount(pack.saves) })}
                title={pack.saved_by_me ? t('pack.savedPack') : t('pack.savePack')}
                disabled={busy === 'save'}
                onClick={toggleSave}
              >
                <SaveIcon className="sx-pk-icon" />
                {formatCompactCount(pack.saves)}
              </button>
              <button
                type="button"
                className="sx-pk-act"
                aria-label={t('pack.sharePackCaps')}
                title={t('pack.sharePack')}
                onClick={() => messaging.openShare({ kind: 'pack', id: pack.id, title: pack.title })}
              >
                <ShareIcon className="sx-pk-icon" />
              </button>
              {hasResume ? (
                <button type="button" className="sx-pk-act" aria-label={t('pack.startOverCaps')} title={t('pack.startOver')} onClick={() => openPlayer({ item: 0, forceRestart: true })}>
                  <RedoIcon className="sx-pk-icon" />
                </button>
              ) : null}
              {!isOwner ? (
                <button type="button" className="sx-pk-act sx-pk-act--quiet" aria-label={t('common.reportCaps')} title={t('common.report')} onClick={openReport}>
                  <ReportIcon className="sx-pk-icon" />
                </button>
              ) : null}
            </div>
          </div>

          {isOwner ? (
            <section className="sx-pk-owner" aria-label={t('pack.ownerControls')}>
              <header>
                <h2>{t('pack.ownerControlsCaps')}</h2>
                <span>{t('pack.revision', { n: pack.revision })}</span>
              </header>
              <div className="sx-pk-owner-row">
                {isDraft ? (
                  <>
                    <span className="sx-pk-owner-hint" title={playable < MIN_PUBLISH ? t('pack.publishNeeds') : undefined}>
                      {playable < MIN_PUBLISH ? t('pack.availableOf', { n: playable, total: MIN_PUBLISH }) : t('pack.readyOf', { n: playable, total: pack.reel_count ?? 0 })}
                    </span>
                    <Button
                      variant="primary"
                      loading={busy === 'publish'}
                      disabled={busy !== '' || playable < MIN_PUBLISH}
                      onClick={publishPack}
                    >
                      {t('pack.publish')}
                    </Button>
                  </>
                ) : (
                  <Button loading={busy === 'unpublish'} disabled={busy !== ''} onClick={unpublishPack}>
                    {t('pack.moveToDraft')}
                  </Button>
                )}
                <Dropdown
                  label={t('pack.visibility')}
                  value={pack.visibility || 'public'}
                  options={VISIBILITY_OPTIONS.map((row) => ({ ...row, label: t(row.key) }))}
                  onChange={changeVisibility}
                />
              </div>
              <div className="sx-pk-owner-row">
                <Button disabled={busy !== ''} onClick={() => navigate('/packs/' + encodeURIComponent(pack.id) + '/edit')}>{t('pack.edit')}</Button>
                <Button
                  variant="danger"
                  disabled={busy !== ''}
                  onClick={() => { setDialogError(''); setDialog('delete'); }}
                >
                  {t('common.deleteCaps')}
                </Button>
              </div>
            </section>
          ) : null}
        </section>

        <section className="sx-pk-main" aria-labelledby="sx-pk-list-title">
          <div className="sx-pk-list-head">
            <div>
              <h2 id="sx-pk-list-title">{t('pack.listTitle')}</h2>
              <span>{t(items.length === 1 ? 'pack.countOne' : 'pack.countMany', { count: items.length })}</span>
            </div>
            <div className="sx-pk-view-ctl">
              <Segmented options={VIEW_OPTIONS.map((row) => ({ ...row, label: t(row.key) }))} value={view} onChange={setView} ariaLabel={t('pack.view')} />
              {view === 'gallery' ? <DensityToggle value={density} onChange={setDensity} /> : null}
            </div>
          </div>

          {!items.length ? (
            <EmptyState
              title={t('pack.emptyTitle')}
              text={isOwner ? t('pack.emptyOwner') : t('pack.empty')}
            />
          ) : view === 'gallery' ? (
            <div ref={masonryRef} className={gridClassName(density) + ' sx-pk-gallery'} aria-label={t('pack.reelsIn')}>
              {items.map((item, index) => (
                item.available && item.post ? (
                  <ExploreTile
                    key={item.id}
                    video={item.post}
                    onOpen={() => playItem(index)}
                    onShare={(post) => messaging.openShare({ ...post, kind: 'reel' })}
                  />
                ) : (
                  <div key={item.id} className="sx-pk-gone" role="img" aria-label={t('pack.reelGone', { n: index + 1 })}>
                    <span>▦</span>
                    <small>{t('pack.removed')}</small>
                  </div>
                )
              ))}
            </div>
          ) : (
            <ol className="sx-pk-list">
              {items.map((item, index) => (
                <ReelRow key={item.id} item={item} index={index} pack={pack} onPlay={playItem} />
              ))}
            </ol>
          )}

          <footer className="sx-pk-foot">
            <span>{t('pack.availableCount', { n: playable, total: pack.reel_count ?? items.length })}</span>
            {runtime.known ? (
              <span>{t('pack.totalRuntime')} <strong>{formatDuration(runtime.ms)}{runtime.complete ? '' : '+'}</strong></span>
            ) : null}
            {updated && !Number.isNaN(updated.getTime()) ? <span>{t('pack.updated', { date: formatDate(updated) })}</span> : null}
          </footer>
        </section>
      </div>

      {dialog === 'report' ? (
        <ReportDialog title={t('pack.reportTitle')} onSubmit={submitReport} onClose={() => setDialog('')} />
      ) : null}

      {dialog === 'delete' ? (
        <Dialog title={t('pack.deleteTitle')} onClose={() => setDialog('')} busy={busy === 'delete'}>
          <p>{t('pack.deleteText')}</p>
          {dialogError ? <div className="sx-pk-dialog-error" role="alert">{dialogError}</div> : null}
          <div className="sx-pk-dialog-actions">
            <Button onClick={() => setDialog('')} disabled={busy === 'delete'}>{t('common.cancelCaps')}</Button>
            <Button variant="danger" loading={busy === 'delete'} onClick={deletePack}>{t('pack.deletePack')}</Button>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}
