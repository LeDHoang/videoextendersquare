import { Fragment, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { LocationIcon, LikeIcon, ViewIcon, CommentIcon, IndustrialImageIcon, ShareIcon, EditIcon, TrashIcon } from '../icons/index.jsx';
import { stereoCropClass, stereoLayout } from '../../utils/mediaFormat.js';
import { tileAspect } from '../../utils/aspect.js';
import { reelPath } from '../../utils/profileLinks.js';
import TileLink from './TileLink.jsx';
import { useT } from '../../i18n/index.jsx';

export function formatCompactCount(value) {
  const count = Number(value) || 0;
  if (count >= 1000000) return parseFloat((count / 1000000).toFixed(1)) + 'M';
  if (count >= 1000) return parseFloat((count / 1000).toFixed(1)) + 'K';
  return String(count);
}

// Mirrors location_key() in server/social/geo.py. JS \w is ASCII-only, so spell out
// Unicode letters and digits or "São Paulo" keys as "s-o-paulo"; NFC folds a decomposed "ã".
export function locationKey(city, country) {
  const slug = (value) => String(value || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
  const citySlug = slug(city);
  const countrySlug = slug(country);
  if (!citySlug) return '';
  return citySlug + (countrySlug ? '--' + countrySlug : '');
}

// Chip parts (text or icon nodes) joined by " · ".
function joinChip(parts) {
  return parts.map((part, index) => (
    <Fragment key={index}>
      {index ? ' · ' : null}
      {part}
    </Fragment>
  ));
}

// Previews are up to 6 MB, so on a phone line several at once delay them all, and the pictures too.
// The tiles on screen load theirs one after the other; the next one starts when the last can show a frame.
const LOAD_TURN_TIMEOUT_MS = 8000;
const FIRST_PICTURES_MS = 2000;
const waitingLoads = [];
let runningLoad = null;

function pumpLoads() {
  if (runningLoad || !waitingLoads.length) return;
  runningLoad = waitingLoads.shift();
  runningLoad.started = true;
  runningLoad.timer = setTimeout(runningLoad.release, LOAD_TURN_TIMEOUT_MS);
  runningLoad.start();
}

function queueVideoLoad(start) {
  const job = { start, started: false, timer: null };
  job.release = () => {
    clearTimeout(job.timer);
    if (runningLoad === job) runningLoad = null;
    else if (waitingLoads.includes(job)) waitingLoads.splice(waitingLoads.indexOf(job), 1);
    pumpLoads();
  };
  waitingLoads.push(job);
  pumpLoads();
  return job;
}

const prefersReducedMotion = () =>
  typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export default function ExploreTile({ video, onOpen, contextTag = '', onEdit, onDelete, onShare }) {
  const t = useT();
  const navigate = useNavigate();
  const isImage = video.media_type === 'image';
  const wrapRef = useRef(null);
  const videoRef = useRef(null);
  const [near, setNear] = useState(false);
  const [src, setSrc] = useState(null);
  const [preload, setPreload] = useState('metadata');
  const [failed, setFailed] = useState(false);
  const [ready, setReady] = useState(false);
  const visibleRef = useRef(false);
  const loadJobRef = useRef(null);

  // Play only while the tile is on screen and the <video> actually has a source. The visibility callback can
  // fire before React has put `src` on the element (play() then rejects and nothing retries), and a
  // preview -> original fallback reloads the element, so this is also called once media is ready.
  const tryPlay = () => {
    const vid = videoRef.current;
    if (prefersReducedMotion()) return;
    if (!vid || !visibleRef.current || !vid.paused || !vid.getAttribute('src')) return;
    vid.play().catch(() => {
      /* Still throttled by the browser: the next canplay / visibility event retries. */
    });
  };

  // loading="lazy" alone looks so far ahead that the pictures of the whole page delay those on screen,
  // so for the first moments only pictures close to the screen load. After that a swipe finds them ready.
  useEffect(() => {
    const nearIO = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        setNear(true);
        nearIO.disconnect();
      },
      { rootMargin: '300px', threshold: 0 },
    );
    nearIO.observe(wrapRef.current);
    const timer = setTimeout(() => setNear(true), FIRST_PICTURES_MS);
    return () => {
      nearIO.disconnect();
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (isImage) return undefined;
    const el = wrapRef.current;
    const vid = videoRef.current;
    if (!el || !vid) return undefined;
    // Under reduced motion a tile with a poster shows only that; one without loads metadata for its first frame.
    const still = prefersReducedMotion();
    const wantsLoad = !still || !video.poster_url;

    const requestSource = () => {
      if (!wantsLoad || loadJobRef.current) return;
      loadJobRef.current = queueVideoLoad(() => setSrc((current) => current || video.preview_url || video.url));
    };

    const visIO = new IntersectionObserver(
      (entries) => {
        const visible = entries[0]?.isIntersecting;
        visibleRef.current = !!visible;
        if (visible) {
          requestSource();
          if (!still) {
            setPreload('auto');
            tryPlay();
          }
          return;
        }
        // Off screen: the next tile's turn. One that has not started asks again when it comes back.
        const job = loadJobRef.current;
        job?.release();
        if (!job?.started) loadJobRef.current = null;
        if (!vid.paused) vid.pause();
      },
      { rootMargin: '0px', threshold: 0.25 },
    );

    visIO.observe(el);
    return () => {
      visibleRef.current = false;
      if (loadJobRef.current) loadJobRef.current.release();
      loadJobRef.current = null;
      visIO.disconnect();
      if (!vid.paused) vid.pause();
    };
  }, [isImage, video.preview_url, video.url]);

  // A new source (first assignment or the fallback to the original file) needs a fresh play() once it renders.
  useEffect(() => {
    tryPlay();
  }, [src]);

  const commentCount = video.comments_count ?? video.comments?.length ?? 0;
  const place = [video.location?.city, video.location?.country].filter(Boolean).join(', ');
  const placeKey = locationKey(video.location?.city, video.location?.country);
  const tagHint = (video.tags || []).map((tag) => '#' + tag).join(' ');
  const label = video.title || video.filename || video.path?.split('/').pop() || t('common.untitledReel');
  // 3D posts carry a "3D" tag next to the kind/context badge; private posts lead with "PRIVATE".
  // An image post shows the image glyph, plus its count for a slideshow.
  const imageCount = isImage ? video.images?.length || 1 : 0;
  const imageMark = imageCount ? (
    <span className="sx-explore-kind-image" role="img" aria-label={imageCount > 1 ? t('common.imagesCount', { count: imageCount }) : t('common.image')}>
      <IndustrialImageIcon className="sx-explore-kind-icon" />
      {imageCount > 1 ? imageCount : null}
    </span>
  ) : null;
  const badge = [video.visibility === 'private' ? t('common.private') : '', contextTag ? '#' + contextTag : imageMark, stereoLayout(video) !== 'mono' ? '3D' : ''].filter(Boolean);
  const crop = stereoCropClass(video);
  const withCrop = (name) => (crop ? `${name} ${crop}` : name);

  return (
    <article
      ref={wrapRef}
      className={'sx-explore-tile' + (ready ? '' : ' sx-skel')}
      style={{ '--tile-aspect': tileAspect(video) }}
      aria-busy={ready ? undefined : true}
      title={[label, place ? t('common.locationLabel', { place }) : '', tagHint].filter(Boolean).join(' — ')}
    >
      {isImage ? (
        <img
          src={near ? video.poster_url || video.preview_url || video.url : undefined}
          className={withCrop('sx-explore-image')}
          alt=""
          loading="lazy"
          draggable="false"
          onLoad={() => setReady(true)}
          onError={() => setReady(true)}
        />
      ) : (
        <>
          {video.poster_url ? (
            <img
              src={near ? video.poster_url : undefined}
              className={withCrop('sx-explore-poster')}
              alt=""
              loading="lazy"
              draggable="false"
              onLoad={() => setReady(true)}
              onError={() => setReady(true)}
            />
          ) : null}
          {failed ? (
            <div className="sx-explore-fallback">
              ▶
              <span>{label}</span>
            </div>
          ) : (
            <video
              ref={videoRef}
              className={withCrop('sx-explore-video')}
              src={src}
              muted
              loop
              playsInline
              preload={preload}
              disablePictureInPicture
              onLoadedData={() => {
                setReady(true);
                loadJobRef.current?.release();
              }}
              onCanPlay={tryPlay}
              onError={() => {
                loadJobRef.current?.release();
                if (src !== video.url) setSrc(video.url);
                else {
                  setFailed(true);
                  setReady(true);
                }
              }}
            />
          )}
        </>
      )}

      <TileLink
        // Profile posts carry their post id as `id`; a library file has no post, so no address of its own.
        href={video.post_id || video.id ? reelPath(video.post_id || video.id) : undefined}
        label={t(stereoLayout(video) !== 'mono' ? 'common.openReel3d' : 'common.openReel', { title: label })}
        onOpen={() => onOpen(video)}
      />
      {video.creator ? (
        <button
          type="button"
          className="sx-explore-creator"
          onClick={() => navigate('/profile/' + video.creator.username)}
          title={t('common.openHandle', { handle: '@' + video.creator.username })}
          // Phones hide the @handle, which left only the initial (or nothing, with a photo) as the name.
          aria-label={t('common.openHandle', { handle: '@' + video.creator.username })}
        >
          {video.creator.avatar_url ? <img src={video.creator.avatar_url} alt="" /> : <span style={{ backgroundColor: video.creator.avatar_color }}>{(video.creator.display_name || video.creator.username).slice(0, 1).toUpperCase()}</span>}
          <strong>@{video.creator.username}</strong>
        </button>
      ) : null}
      {onEdit || onDelete ? (
        <span className="sx-explore-owner-actions">
          {onEdit ? (
            <button
              type="button"
              onClick={() => onEdit(video)}
              aria-label={t('common.editItem', { title: label })}
            >
              <EditIcon className="sx-explore-action-icon" />
            </button>
          ) : null}
          {onDelete ? (
            <button
              type="button"
              onClick={() => onDelete(video)}
              aria-label={t('common.deleteItem', { title: label })}
            >
              <TrashIcon className="sx-explore-action-icon" />
            </button>
          ) : null}
        </span>
      ) : null}
      {onShare ? (
        <span className="sx-explore-share">
          <button
            type="button"
            onClick={() => onShare(video)}
            aria-label={t('common.shareItem', { title: label })}
          >
            <ShareIcon className="sx-explore-share-icon" />
          </button>
        </span>
      ) : null}
      {video.title ? (
        <span className="sx-explore-title" title={video.title}>
          {video.title}
        </span>
      ) : null}
      {badge.length ? <span className="sx-explore-kind" data-context-only={contextTag && badge.length === 1 ? '' : undefined}>{joinChip(badge)}</span> : null}
      {place ? (
        placeKey ? (
          <button
            type="button"
            className="sx-explore-loc sx-explore-loc-link"
            title={t('common.openPlaceFeed', { place })}
            onClick={() => navigate('/explore/location/' + encodeURIComponent(placeKey))}
          >
            <LocationIcon />
            {place}
          </button>
        ) : (
          <span className="sx-explore-loc" title={place}>
            <LocationIcon />
            {place}
          </span>
        )
      ) : null}
      <span className="sx-explore-stats">
        <span aria-label={(video.likes || 0) + ' likes'}>
          <LikeIcon filled={!!video.liked_by_me} />
          {formatCompactCount(video.likes)}
        </span>
        <span aria-label={(video.views || 0) + ' views'}>
          <ViewIcon />
          {formatCompactCount(video.views)}
        </span>
        {commentCount ? (
          <span aria-label={commentCount + ' comments'}>
            <CommentIcon />
            {commentCount}
          </span>
        ) : null}
      </span>
    </article>
  );
}
