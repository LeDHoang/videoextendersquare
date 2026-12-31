import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api/client.js';
import { useMessaging } from '../../hooks/MessagingContext.jsx';
import Dialog from '../ui/Dialog.jsx';
import IconButton from '../ui/IconButton.jsx';
import Progress from '../ui/Progress.jsx';
import { CancelJobButton } from '../ui/JobRunner.jsx';
import { Button, ToggleRow } from '../ui/controls.jsx';
import VrViewPicker, { VR_PROJECTIONS } from '../ui/VrViewPicker.jsx';
import { keptMasterSize, masterSize } from '../../utils/aspect.js';
import { STEREO_LABELS, fisheyeFrameOk } from '../../utils/mediaFormat.js';
import { matchesTarget } from '../../utils/cloudBilling.js';
import { CloseIcon, CubeIcon, DownloadIcon, IndustrialProfileIcon, IndustrialReelsIcon, RedoIcon, SendIcon, ShareIcon, SquareIcon } from '../icons/index.jsx';
import { reelPath } from '../../utils/profileLinks.js';
import StudioStage from './StudioStage.jsx';
import { ModeChoice, QualityChoice, Step } from './OptionsPanel.jsx';
import { MODES } from './useExtendConfig.js';
import PostForm from './PostForm.jsx';
import { asIsTargetOf, isExtendPlusResult, isSpherical, metaOf, noStereoReason, postProjectionOf, postSource, projectionOf, shelfOf, spatialOf, stereoOf, suggestedStereoOf } from './mediaItems.js';
import { useT } from '../../i18n/index.jsx';

// A result made elsewhere has no upload here; its stage is the square master.
const [MASTER_SIDE] = masterSize(1, 1, '1:1');
const MASTER_META = { width: MASTER_SIDE, height: MASTER_SIDE, orientation: 'SQUARE' };
const even = (n) => n + (n % 2);

// How the server found the cover's 3D layout, or null.
function detectedNote(t, meta) {
  const method = meta?.stereo?.method;
  if (meta?.fisheye360) return t('detect.fisheye360');
  if (meta?.fisheye && meta?.stereo?.detected) return t('detect.fisheyePair');
  if (meta?.fisheye) return t('detect.fisheyeOne');
  if (meta?.projection?.method === 'content') return t(meta?.stereo?.detected ? 'detect.pano3d' : 'detect.pano', { flat: t('vrpick.flat'), view: t('vrpick.view') });
  if (method === 'metadata') return t('detect.stereoMeta');
  if (method === 'content') return t('detect.stereoContent');
  if (method === 'no_parallax') return t('detect.noParallax');
  if (method === 'panorama') return t('detect.panorama2d', { view: t('vrpick.view') });
  return meta?.projection?.method === 'metadata' ? t('detect.sphericalMeta') : null;
}

// After posting: what went live (a card with the post as viewers see it), the
// way to watch it, the way to share it, and the way on to the next file.
function PostedReceipt({ posted, draft, cover, count, user, onClose, onStep }) {
  const t = useT();
  const navigate = useNavigate();
  const messaging = useMessaging();
  const meta = posted.meta || {};
  // A video post stays hidden until the media worker has made its copies;
  // the receipt asks every few seconds and turns LIVE once it is published.
  const [live, setLive] = useState(!posted.processing);
  const processing = !live;
  const title = meta.title || draft.title;
  const caption = meta.caption ?? draft.caption;
  const tags = meta.tags || draft.tags || [];
  const isPrivate = (meta.visibility || draft.visibility) === 'private';
  const username = meta.creator?.username || user.username;
  const kind = meta.media_type || posted.media_type || cover.kind;
  const thumb = posted.poster_url || posted.preview_url || (kind === 'image' ? meta.url : null) || cover.thumb;
  const layout = STEREO_LABELS[meta.stereo_layout];
  const wrap = meta.projection && meta.projection !== 'flat' ? VR_PROJECTIONS[meta.projection] : null;
  const format = [
    '@' + username,
    count > 1 ? t('posted.imagesOne', { count }) : kind === 'video' ? t('common.videoCaps') : t('posted.photo'),
    layout ? `3D ${layout}` : wrap,
  ].filter(Boolean).join(' · ');
  const reelsPath = processing ? null : posted.post_id
    ? reelPath(posted.post_id)
    : posted.rel_path ? `/reels?folder=uploads&codec=all&sort=newest&play=${encodeURIComponent(posted.rel_path)}` : null;
  const profile = () => navigate('/profile/' + encodeURIComponent(username));
  const share = () => messaging.openShare({ kind: 'reel', id: posted.post_id, post_id: posted.post_id, title });

  useEffect(() => {
    if (live || !posted.post_id) return undefined;
    let alive = true;
    const timer = setInterval(() => {
      api.get(`/api/posts/${encodeURIComponent(posted.post_id)}`)
        .then(({ post }) => {
          if (!alive) return;
          // A pending card carries its status; a published post's card has none.
          if (!post.status || post.status === 'published') setLive(true);
          else if (post.status === 'failed') clearInterval(timer);
        })
        .catch(() => {});
    }, 5000);
    return () => { alive = false; clearInterval(timer); };
  }, [live, posted.post_id]);

  return (
    <div className="sx-posted">
      <div className="sx-posted-kicker" role="status">
        <span className={`sx-posted-live${processing ? ' sx-getting-ready' : ''}`}>{processing ? t('profile.gettingReady') : t('posted.live')}</span>
        <span className={`sx-posted-badge${isPrivate ? ' sx-private' : ''}`}>{isPrivate ? t('posted.private') : t('posted.public')}</span>
      </div>
      <h2 className="sx-posted-headline">{t('upload.posted')}<span>.</span></h2>
      <article className="sx-posted-card" aria-label={t('posted.yourPost')}>
        {thumb ? (
          <div className="sx-posted-thumb">
            <img src={thumb} alt="" />
            {layout ? <span>3D</span> : count > 1 ? <span>1/{count}</span> : null}
          </div>
        ) : null}
        <div className="sx-posted-info">
          <h3>{title}</h3>
          {caption ? <p>{caption}</p> : null}
          {tags.length ? <ul className="sx-posted-tags">{tags.map((tag) => <li key={tag}>#{tag}</li>)}</ul> : null}
          <div className="sx-posted-format">{format}</div>
        </div>
      </article>
      {processing ? <p className="sx-studio-note">{t('posted.gettingReady')}</p> : null}
      {isPrivate ? <p className="sx-studio-note">{t('common.privateHint')}</p> : null}
      {reelsPath ? <Button variant="primary" onClick={() => navigate(reelsPath)}>{t('posted.play')}</Button> : null}
      <div className="sx-posted-row">
        {posted.post_id ? <Button onClick={share} disabled={processing}><ShareIcon className="sx-btn-icon" aria-hidden="true" /> {t('posted.share')}</Button> : null}
        <Button variant={reelsPath ? 'secondary' : 'primary'} onClick={profile}><IndustrialProfileIcon className="sx-btn-icon" aria-hidden="true" /> {t('posted.viewProfile')}</Button>
      </div>
      <div className="sx-posted-foot">
        <Button className="sx-posted-link" onClick={onClose}>{t('posted.another')}</Button>
        {onStep ? <Button className="sx-posted-link" onClick={() => onStep(1)}>{t('posted.next')}</Button> : null}
      </div>
    </div>
  );
}

function ErrorBox({ title, children }) {
  return (
    <div className="sx-error-box" role="alert">
      <div className="sx-error-title">{title}</div>
      <div>{children}</div>
    </div>
  );
}

// One file (or the images of one post) opened from a tile: the stage on the
// left; on the right, what the file needs next: make it, wait, or post.
export default function MediaDialog({
  items,           // the open items, in post order
  view,            // key of the slide on the stage (several images)
  onView,
  onMove,
  onRemove,
  onClose,
  onStep,          // (-1 | 1) to the neighbouring file, or undefined
  makeMode,        // the options are showing (the file needs making, or is being redone)
  options,         // the options panel and its Make button
  progress,        // { [jobId]: job state }
  cfg,
  draft,
  onDraft,
  onStereo,
  onRedo,          // open the options for a file that is already postable, or undefined
  onPick,          // (mode, engine): Original / Extend or the quality was picked
  extendPlusOn,    // the server's extend_plus flag
  makeError,       // why the last Make did not start, shown while the options are closed, or null
  onRedoBack,
  canConvert,
  convertBusy,
  convertError,
  onConvert,
  onDropConvert,
  spatial,         // { shown, on, onToggle, failed, errors, pending } or null
  postDisabled,
  postReasons,
  publishing,
  postError,
  onPost,
  user,
}) {
  const t = useT();
  const cover = items[0];
  const group = items.length > 1;
  const meta = metaOf(cover) || MASTER_META;
  const shelf = shelfOf(cover, asIsTargetOf({ ...cover, meta }, cfg));
  const stereo = stereoOf(cover);
  const working = !group && shelf === 'working';
  const render = cover.render;
  const convert = cover.convert;
  const result = convert?.status === 'ready' ? convert.result : render?.status === 'ready' ? render.result : null;
  const entryOf = (item) => {
    const made = item.render?.status === 'ready' ? item.render.result : null;
    return {
      key: item.id,
      name: item.name,
      kind: item.kind,
      meta: metaOf(item) || MASTER_META,
      sourceKnown: !!item.meta,
      // An Apple spatial video plays here as uploaded: already one eye.
      oneEye: !!item.meta?.spatial?.converted,
      url: group && made ? made.preview_url || made.download_url : item.url || item.thumb,
      result: group ? null : result,
    };
  };
  const posted = cover.posted;
  // One VR view for the whole post: a VIEW row (FLAT / 180° / 360°) and a 3D row (2D / SBS / TB).
  // An Extend+ result is 180° and nothing else; a redo picks the view of the upload.
  const vrChoice = !posted && !working && convert?.status !== 'ready' && (makeMode || !isExtendPlusResult(cover));
  const projection = makeMode ? projectionOf(cover) : postProjectionOf(cover);
  // Eye width and eye order are not asked here: they follow the frame and the file (Edit post can fix the width).
  const vrValue = { projection, stereo_layout: stereo || 'mono' };
  // The fisheye conversion this view offers (server/fisheye.py layouts): two
  // circles as 180° 3D, one the server found as 180° 2D, or a back-to-back
  // pair as 360° 2D (pre-ticked when the server found it).
  const fisheyeLayout = projection === 'equirect180' && (vrValue.stereo_layout !== 'mono' || cover.meta?.fisheye)
    ? vrValue.stereo_layout
    : projection === 'equirect360' && vrValue.stereo_layout === 'mono' ? '360' : null;
  // An upscaled 3D file stays in its layout; any other made file is 2D.
  const locked = render?.status === 'ready' && stereo ? t('dialog.locked') : '';
  const noStereo = locked ? '' : noStereoReason(items);
  const note = detectedNote(t, cover.meta);
  // A file that would be extended in 2D: a 3D pick keeps its shape instead.
  const mono = { ...cover, stereoPick: 'mono' };
  const makeIn2d = !group && !noStereo && !!cover.meta && !isSpherical(cover) && !postSource(mono, asIsTargetOf(mono, cfg));
  const title = group ? t('dialog.groupTitle', { count: items.length }) : cover.name;
  // An upload that already has its shape can be posted as it is, or extended / upscaled first.
  const asIsChoice = !group && !posted && !render && !!cover.meta && !!postSource(cover, asIsTargetOf(cover, cfg)) && (onRedo || onRedoBack);
  // Original / Extend shows over the options, and over the post form of such an upload.
  // Posting as it is is Original with no upscale, whatever the options hold.
  const modeChoice = asIsChoice || (makeMode && !group);
  const shownMode = makeMode ? cfg.mode : MODES[1];
  // Original on such an upload goes back to posting it as it is; Extend keeps the quality the options hold.
  const pickMode = (mode) => onPick(mode, asIsChoice && mode === MODES[1] ? '' : cfg.engine);
  // The shape the stage shows: the one being made, else the file's own.
  const making = makeMode || working || !!render;
  const target = making ? cfg.shapeFor(meta) : null;
  // A long clip on a cloud job is cut: the part to make is picked on the stage timeline.
  const trimmed = makeMode && !group && cover.kind === 'video' && cover.meta ? cfg.trimFor(cover.meta) : null;
  const trim = trimmed ? { ...trimmed, onChange: (start, dur) => cfg.setTrim(cover.meta.stage_id, { start, dur }) } : null;
  // The size the file will come out at with the current options.
  const [masterWidth, masterHeight] = cfg.upscaleOnly ? keptMasterSize(meta.width, meta.height, stereo) : masterSize(meta.width, meta.height, target);
  const targetLabel = !(makeMode || working)
    ? null
    : cfg.extendPlus
      ? '3840×3840 · 180°'
    : !cfg.noUpscale
      ? `${masterWidth}×${masterHeight}`
      : cover.meta && matchesTarget(meta, target) ? `${even(meta.width)}×${even(meta.height)}` : null;

  return (
    <Dialog className="sx-modal-backdrop" aria-label={title} onClose={onClose} busy={publishing}>
      <div className="sx-media-dialog">
        <header className="sx-media-dialog-head">
          <span className="sx-media-dialog-title" title={title}>{title}</span>
          {onStep ? (
            <>
              <IconButton label={t('dialog.prev')} onClick={() => onStep(-1)}>‹</IconButton>
              <IconButton label={t('dialog.next')} onClick={() => onStep(1)}>›</IconButton>
            </>
          ) : null}
          <IconButton label={t('settings.close')} data-dialog-close onClick={onClose}><CloseIcon /></IconButton>
        </header>
        <div className="sx-media-dialog-body">
          <StudioStage
            layout={group ? 'slideshow' : 'single'}
            entries={items.map(entryOf)}
            selectedKey={group ? view : cover.id}
            onSelect={onView}
            staging={false}
            pickError=""
            extendPath={makeMode || !!render}
            stereo={stereo}
            stereoHalf={cover.stereoHalf ?? null}
            projection={projectionOf(cover)}
            upscaleOnly={cfg.upscaleOnly}
            targetLabel={targetLabel}
            target={target}
            outpaintActive={!cfg.upscaleOnly}
            vr180={making && !!cfg.extendPlus}
            trim={trim}
            onMoveGalleryItem={onMove}
            onRemoveGalleryItem={onRemove}
            locked
          />
          <div className="sx-media-side">
            {vrChoice ? (
              <Step title={t('dialog.vrView')}>
                <VrViewPicker
                  value={vrValue}
                  onChange={(change) => onStereo({
                    ...('projection' in change ? { projectionPick: change.projection } : {}),
                    ...('stereo_layout' in change ? { stereoPick: change.stereo_layout } : {}),
                    fisheye: false,
                  })}
                  frames={items.map((item) => item.meta).filter(Boolean)}
                  noStereo={noStereo}
                  locked={locked}
                  suggested={suggestedStereoOf(cover.meta, projection)}
                  eyes={false}
                >
                  {note ? <p className="sx-monospace-sm">{note}</p> : null}
                  {makeIn2d ? <p className="sx-studio-note">{t('dialog.in2d')}</p> : null}
                  {/* A lens label: the player draws the circles as 180° / 360°, upscaled or not. */}
                  {!makeMode && items.length === 1 && fisheyeLayout && fisheyeFrameOk(cover.meta?.width, cover.meta?.height, fisheyeLayout) ? (
                    <>
                      <ToggleRow
                        label={t({
                          mono: 'dialog.rawOne',
                          360: 'dialog.raw360',
                        }[fisheyeLayout] || 'dialog.rawDual')}
                        checked={!!cover.fisheye}
                        onChange={(on) => onStereo({ fisheye: on })}
                      />
                      {cover.fisheye ? (
                        <p className="sx-studio-note">
                          {t('dialog.shownAs', { view: fisheyeLayout === '360' ? '360°' : '180°' })}
                        </p>
                      ) : null}
                    </>
                  ) : null}
                </VrViewPicker>
              </Step>
            ) : null}
            {modeChoice ? (
              <Step title={t('dialog.output')}>
                <ModeChoice value={shownMode} onChange={pickMode} isVideo={cover.kind === 'video'} originalOnly={isSpherical(cover) || !!stereo} extendPlus={extendPlusOn && cover.kind === 'video' && !isSpherical(cover) && !stereo} />
              </Step>
            ) : null}
            {asIsChoice && !makeMode ? (
              <Step title={t('opt.quality')}>
                <QualityChoice engines={cfg.engines} value="" onChange={(engine) => onPick(shownMode, engine)} />
              </Step>
            ) : null}

            {posted ? (
              <PostedReceipt key={posted.post_id || cover.id} posted={posted} draft={draft} cover={cover} count={items.length} user={user} onClose={onClose} onStep={onStep} />
            ) : makeMode ? (
              <>
                {onRedoBack && !asIsChoice ? <Button onClick={onRedoBack}>{t('dialog.backToPost')}</Button> : null}
                {options}
              </>
            ) : working ? (
              <div className="sx-media-working">
                {progress[render.jobId] ? <Progress job={progress[render.jobId]} name={cover.name} /> : <p role="status" className="sx-studio-note">{t('dialog.starting')}</p>}
                {progress[render.jobId]?.status === 'finalizing' ? null : <CancelJobButton jobId={render.jobId} kind={render.kind || cover.kind} />}
              </div>
            ) : (
              <>
                {makeError}
                {!group ? (
                  <div className="sx-media-actions" role="group" aria-label={t('dialog.fileActions')}>
                    {result ? (
                      <IconButton as="a" href={result.download_url} download label={convert?.status === 'ready' ? t('dialog.download3d') : render?.kind === 'extend_plus' ? t('dialog.download4k') : t('dialog.download2k')}>
                        <DownloadIcon />
                      </IconButton>
                    ) : null}
                    {onRedo && !asIsChoice ? <IconButton label={t('dialog.again')} onClick={onRedo}><RedoIcon /></IconButton> : null}
                    {canConvert && !convert ? (
                      <IconButton label={t('dialog.make3d')} title={t('dialog.make3dHint')} onClick={onConvert} disabled={convertBusy}>
                        <CubeIcon />
                      </IconButton>
                    ) : null}
                    {convert?.status === 'ready' ? (
                      <IconButton label={t('dialog.remove3d')} title={t('dialog.remove3dHint')} onClick={onDropConvert}><SquareIcon /></IconButton>
                    ) : null}
                  </div>
                ) : null}
                {convert?.status === 'working' ? (
                  <div className="sx-media-working">
                    {progress[convert.jobId] ? <Progress job={progress[convert.jobId]} name={t('dialog.making3d')} /> : <p role="status" className="sx-studio-note">{t('dialog.making3dDots')}</p>}
                  </div>
                ) : null}
                {convertError ? <ErrorBox title={t('dialog.make3dFailed')}>{convertError}</ErrorBox> : null}
                {convert?.status === 'failed' ? <ErrorBox title={t('dialog.make3dFailed')}>{t('dialog.make3dFailedText')}</ErrorBox> : null}

                {spatial?.shown ? (
                  <div className="sx-media-spatial">
                    {!spatial.on ? (
                      <>
                        <Button onClick={spatial.onAdd}><IndustrialReelsIcon className="sx-btn-icon" aria-hidden="true" /> {t('dialog.addDepth')}</Button>
                        <p className="sx-studio-note">{t('dialog.addDepthHint')}</p>
                      </>
                    ) : (
                      <Button onClick={spatial.onRemove}><SquareIcon /> {t('dialog.removeDepth')}</Button>
                    )}
                    {spatial.ready ? <p role="status" className="sx-studio-note">{t('dialog.depthReady')}</p> : null}
                    {spatial.on ? items.map((item) => {
                      const job = spatialOf(item);
                      const state = job?.jobId ? progress[job.jobId] : null;
                      return job?.status === 'running' ? (
                        <p key={item.id} role="status" className="sx-studio-note">
                          {group ? t('dialog.depthMakingOf', { name: item.name }) : t('dialog.depthMaking')} {state ? `${Math.round((state.progress || 0) * 100)}%` : ''}
                        </p>
                      ) : null;
                    }) : null}
                    {spatial.skipped && !spatial.failed ? (
                      <p role="status" className="sx-studio-note">{t('dialog.depthSkipped')}</p>
                    ) : null}
                    {spatial.failed ? (
                      <ErrorBox title={t('dialog.depthFailed')}>
                        {spatial.errors.map((error) => <div key={error}>{error}</div>)}
                      </ErrorBox>
                    ) : null}
                  </div>
                ) : null}

                {/* The post itself sits in its own panel, apart from how the file is made. */}
                <section className="sx-media-post" aria-labelledby="sx-media-post-title">
                  <h3 className="sx-media-post-title" id="sx-media-post-title"><SendIcon /> {t('dialog.postDetails')}</h3>
                  <PostForm draft={draft} onChange={onDraft} />
                  <Button variant="primary" className="sx-studio-render" disabled={postDisabled} disabledReasons={postReasons} loading={publishing} onClick={onPost}>
                    <SendIcon /> {t('dialog.post')}
                  </Button>
                  {postError ? <ErrorBox title={t('dialog.postFailed')}>{postError}</ErrorBox> : null}
                </section>
              </>
            )}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
