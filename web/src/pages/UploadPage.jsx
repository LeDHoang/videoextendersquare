import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { BlockingBanner, Hero, probeLine } from '../components/ui/primitives.jsx';
import { Button, Segmented, Tabs } from '../components/ui/controls.jsx';
import Dialog from '../components/ui/Dialog.jsx';
import IconButton from '../components/ui/IconButton.jsx';
import UploadZone from '../components/ui/UploadZone.jsx';
import { useHealthContext } from '../hooks/HealthContext.jsx';
import { useConfigContext } from '../hooks/ConfigContext.jsx';
import { useAuth } from '../hooks/AuthContext.jsx';
import { useWallet } from '../hooks/WalletContext.jsx';
import { appendProcessingParameters, matchesTarget } from '../utils/cloudBilling.js';
import { billingErrorMessage, extendPlusFailedMessage } from '../utils/billingErrors.js';
import { ActivityIcon, ClockIcon, CloseIcon, SlidersIcon, IndustrialUploadIcon, SquareIcon, StackIcon } from '../components/icons/index.jsx';
import { MODES, useImageExtendConfig, useVideoExtendConfig } from '../components/upload/useExtendConfig.js';
import { useRenderFunding } from '../components/upload/useRenderFunding.js';
import { useUploads } from '../hooks/UploadsContext.jsx';
import JobWatcher from '../components/upload/JobWatcher.jsx';
import MediaTile, { AddingTile } from '../components/upload/MediaTile.jsx';
import MediaDialog from '../components/upload/MediaDialog.jsx';
import OptionsPanel from '../components/upload/OptionsPanel.jsx';
import {
  ACCEPT, asIsTargetOf, flatMeta, groupProblem, isSpherical, metaOf, postProjectionOf, postSource, projectionOf, publishBody, shelfOf, sortItems, spatialOf, spatialSource, stereoOf,
} from '../components/upload/mediaItems.js';
import { useT } from '../i18n/index.jsx';

// Upload: the person's media, grouped by what each file needs next. Files that
// do not have their shape yet (the picked one, else the nearest of 1:1, 16:9
// and 9:16; any shape under Keep shape), and every file while an upscale is
// picked, wait on the first shelf to be made;
// files that have it and finished results wait on the second to be posted.
// The Gallery tab lists everything by time.

const KINDS = ['image', 'video'];

export default function UploadPage() {
  const t = useT();
  const KIND_TABS = [t('upload.images'), t('upload.videos')];
  const TABS = [{ value: 'todo', label: t('upload.todo') }, { value: 'gallery', label: t('upload.gallery') }];
  const { user } = useAuth();
  const { wallet, catalog, falKey, refresh: refreshWallet } = useWallet({ withFalKey: true });
  const health = useHealthContext();
  const cfgCtx = useConfigContext();
  const probes = health?.probes || {};
  const models = cfgCtx?.config?.models || {};
  const features = cfgCtx?.config?.features || {};

  // Each kind keeps its own settings for the whole visit.
  const cfgs = { image: useImageExtendConfig(models), video: useVideoExtendConfig(models) };
  const { library, adding, pickError, addFiles } = useUploads();
  const { items, retention, reload, patch, remove } = library;
  useEffect(() => {
    reload();
  }, [reload]);

  const [tab, setTab] = useState('todo');
  const [sort, setSort] = useState('added');
  // The open dialog: { ids (post order), view, redo, draft (several images) }.
  const [open, setOpen] = useState(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [optionsKind, setOptionsKind] = useState('image');
  const [progress, setProgress] = useState({});
  const [makeBusy, setMakeBusy] = useState(false);
  const [makeError, setMakeError] = useState('');
  // The server runs a few jobs per person at a time. Files it refused for that
  // reason stay checked and start by themselves when a running job ends.
  const [waiting, setWaiting] = useState(false);
  const [settled, setSettled] = useState(0);
  const [convertBusy, setConvertBusy] = useState(false);
  const [convertError, setConvertError] = useState('');
  const spatialStarting = useRef(false);
  const [publishing, setPublishing] = useState(false);
  const [postError, setPostError] = useState('');
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);

  // The shape a file must already have to post as it is, with its kind's options.
  const asIs = (item) => asIsTargetOf(item, cfgs[item.kind]);
  const shelf = (item) => shelfOf(item, asIs(item));
  const byShelf = { needs: [], working: [], ready: [], posted: [] };
  for (const item of sortItems(items, 'added')) byShelf[shelf(item)].push(item);
  const openItems = open ? open.ids.map((id) => items.find((item) => item.id === id)).filter(Boolean) : [];
  const cover = openItems[0] || null;
  const group = openItems.length > 1;
  // The options show for a file that still needs to be made, or one being redone.
  const makeMode = !!cover && !group && !cover.posted && cover.live && shelf(cover) !== 'working' && (shelf(cover) === 'needs' || !!open.redo);

  // What the Make button acts on: the open file, else the checked files of the first shelf.
  // A 180°/360° or 3D file is only ever upscaled in its own shape, so Extend leaves it out.
  const keepsShape = (item) => isSpherical(item) || !!stereoOf(item);
  const targets = makeMode ? [cover] : byShelf.needs.filter((item) => item.checked && item.live && (!keepsShape(item) || cfgs[item.kind].upscaleOnly));
  const shapeKept = makeMode && keepsShape(cover) ? cover.kind : null;
  useEffect(() => {
    if (shapeKept && !cfgs[shapeKept].upscaleOnly) cfgs[shapeKept].setMode(MODES[1]);
  }, [shapeKept, shapeKept && cfgs[shapeKept].upscaleOnly]); // eslint-disable-line react-hooks/exhaustive-deps
  // Extend+ is picked in the file dialog for a flat video and holds for the videos after it
  // closes, like any other pick; it goes back to Fill only when the feature is off. A
  // 180°/360° or 3D clip is never a target for it (see keepsShape above).
  const extendPlusFits = !!features.extend_plus;
  useEffect(() => {
    if (cfgs.video.extendPlus && !extendPlusFits) cfgs.video.setMode(MODES[0]);
  }, [cfgs.video.extendPlus, extendPlusFits]); // eslint-disable-line react-hooks/exhaustive-deps
  // A 3D file is quoted in its layout, from the frame it is made from (as processForm sends it):
  // Cloud AI upscales and prices it one eye at a time.
  const quotedMeta = (item) => (stereoOf(item) ? { ...metaOf(item), stereo_layout: stereoOf(item) } : metaOf(item));
  const fundingOf = (kind) => ({
    kind, items: targets.filter((item) => item.kind === kind).map(quotedMeta), config: cfgs[kind], user, wallet, catalog, falKey,
  });
  const fundings = { image: useRenderFunding(fundingOf('image')), video: useRenderFunding(fundingOf('video')) };
  const targetKinds = KINDS.filter((kind) => targets.some((item) => item.kind === kind));
  // One payment choice for both kinds.
  const setPaymentSource = (source) => KINDS.forEach((kind) => fundings[kind].setPaymentSource(source));
  const priceOf = (item) => {
    const funding = fundings[item.kind];
    if (funding.paymentSource !== 'credits') return null;
    return funding.quoteState.quotes.find((quote) => quote.stage_id === item.id)?.credits ?? null;
  };
  const totalCredits = targetKinds.reduce((sum, kind) => (
    sum + (fundings[kind].cloudRequired && fundings[kind].paymentSource === 'credits' ? fundings[kind].quoteState.totalCredits : 0)
  ), 0);

  const blockedIds = items.some((item) => item.kind === 'video') ? ['ffmpeg', 'ffprobe', 'encoder'] : ['ffmpeg', 'ffprobe'];
  const blocked = blockedIds.filter((id) => probes[id] && !probes[id].ok).map((id) => probes[id]);
  const fundingBlocked = targetKinds.some((kind) => fundings[kind].fundingBlocked);
  const quoteStale = targetKinds.some((kind) => fundings[kind].quoteStale);
  // Files that already have their shape have nothing to fill; with no upscale nothing would change.
  const allMatch = targets.length > 0 && targets.every((item) => matchesTarget(flatMeta(item.meta), cfgs[item.kind].shapeFor(flatMeta(item.meta))));
  // Extend+ always makes a new 4K 180° file, whatever shape the clip has.
  const nothingToDo = allMatch && targets.every((item) => cfgs[item.kind].noUpscale && !cfgs[item.kind].extendPlus);
  // The shape the options show for a kind: the pick, else the one all its files share.
  const shownShape = (kind) => {
    const shapes = new Set(targets.filter((item) => item.kind === kind).map((item) => cfgs[kind].shapeFor(flatMeta(item.meta))));
    return cfgs[kind].shape || (shapes.size === 1 ? [...shapes][0] : null);
  };

  // ── Adding files ──
  // The uploads themselves live above the pages (UploadsContext), so they go on while the person browses.
  const onFiles = async (files) => {
    const staged = await addFiles(files, cfgCtx?.config);
    if (staged.length === 1) openItem(staged[0]);
  };

  const openItem = (item) => {
    setPostError('');
    setConvertError('');
    setMakeError('');
    setOpen({ ids: [item.id], view: item.id, redo: false });
  };

  const step = (delta) => {
    const row = tab === 'gallery' ? sortItems(items, sort) : [...byShelf.needs, ...byShelf.working, ...byShelf.ready, ...byShelf.posted];
    const index = row.findIndex((item) => item.id === cover.id);
    openItem(row[(index + delta + row.length) % row.length]);
  };

  // ── Make ──
  const processForm = (kind, meta, quoteByStage, name, stereo, projection) => {
    const funding = fundings[kind];
    const fd = new FormData();
    fd.append('stage_id', meta.stage_id);
    appendProcessingParameters(fd, cfgs[kind].parametersFor(meta));
    // A 3D file is upscaled whole, so both eyes keep their place.
    if (stereo) fd.append('stereo_layout', stereo);
    // Kept on the server's record, so the result shows as 180° / 360° on any device.
    if (projection && projection !== 'flat') fd.append('projection', projection);
    if (funding.needsCloud(meta)) {
      fd.append('payment_source', funding.paymentSource);
      if (funding.paymentSource === 'credits') {
        const quote = quoteByStage.get(meta.stage_id);
        if (!quote?.quote_id) throw new Error(`A fresh quote is unavailable for ${name}.`);
        fd.append('quote_id', quote.quote_id);
      }
    }
    return fd;
  };

  // One Extend+ job: the staged clip, its quote and the part of it to take.
  const extendPlusBody = (meta, quoteByStage, name) => {
    const quote = quoteByStage.get(meta.stage_id);
    if (!quote?.quote_id) throw new Error(`A fresh quote is unavailable for ${name}.`);
    return { stage_id: meta.stage_id, quote_id: quote.quote_id, ...cfgs.video.parametersFor(meta) };
  };

  const make = async () => {
    setMakeError('');
    for (const kind of targetKinds) {
      const invalid = cfgs[kind].validate();
      if (invalid) {
        setMakeError(invalid);
        return;
      }
    }
    if (fundingBlocked) {
      setMakeError(t('upload.chooseSource'));
      return;
    }
    setMakeBusy(true);
    setWaiting(false);
    setOptionsOpen(false);
    if (open?.redo) setOpen({ ...open, redo: false });
    let full = false;
    try {
      for (const kind of targetKinds) {
        if (full) break;
        const funding = fundings[kind];
        const freshQuotes = funding.paymentSource === 'credits' && funding.cloudRequired ? await funding.quoteState.refresh() : [];
        const quoteByStage = new Map(freshQuotes.map((quote) => [quote.stage_id, quote]));
        // One request per file; a failed one does not stop the rest.
        for (const item of targets.filter((entry) => entry.kind === kind)) {
          const extendPlus = kind === 'video' && cfgs.video.extendPlus;
          const started = { lastActionAt: Date.now(), convert: null, spatial: null, checked: false };
          try {
            const res = extendPlus
              ? await api.post('/api/extend-plus/jobs', extendPlusBody(metaOf(item), quoteByStage, item.name))
              : await api.form(`/api/${kind}/process`, processForm(kind, metaOf(item), quoteByStage, item.name, stereoOf(item), projectionOf(item)));
            patch(item.id, { ...started, render: { jobId: res.job_id, status: 'working', startedAt: Date.now(), ...(extendPlus ? { kind: 'extend_plus' } : {}) } });
          } catch (submissionError) {
            if (submissionError?.code === 'QUEUE_FULL') {
              full = true;
              setWaiting(true);
              break;
            }
            setMakeError(billingErrorMessage(submissionError, t('upload.cloudFailed')));
            patch(item.id, { ...started, checked: true, render: { jobId: null, status: 'failed', startedAt: Date.now() } });
          }
        }
        if (funding.cloudRequired) await refreshWallet();
      }
    } catch (requestError) {
      setMakeError(billingErrorMessage(requestError, t('upload.billingFailed')));
    } finally {
      setMakeBusy(false);
    }
  };

  useEffect(() => {
    if (waiting && !makeBusy && !makeMode && targets.length) make();
    // Runs when a job ends, with that render's targets and settings.
  }, [settled]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Make 3D ──
  const startConvert = async () => {
    setConvertError('');
    setConvertBusy(true);
    try {
      const res = await api.post('/api/stereo/convert', { kind: cover.kind, ...spatialSource(cover) });
      patch(cover.id, { lastActionAt: Date.now(), convert: { jobId: res.job_id, status: 'working', startedAt: Date.now() } });
    } catch (requestError) {
      setConvertError(billingErrorMessage(requestError, t('upload.make3dFailed')));
    } finally {
      setConvertBusy(false);
    }
  };

  // ── Depth version (spatial 3D) of the open post: only a 2D post gets one ──
  const posting = !!cover && !makeMode && !cover.posted && openItems.every((item) => postSource(item, asIs(item)));
  // Videos get one only when the server says so (features.spatial_video): a CPU host is far too slow for them.
  const spatialShown = posting && !!features.spatial_default && openItems.every((item) => !stereoOf(item) && !item.convert && postProjectionOf(item) === 'flat'
    && (item.kind === 'image' || !!features.spatial_video));
  // Made only once asked for: the ADD DEPTH button marks every file of the open post.
  const spatialWanted = openItems.some((item) => item.depth);
  const spatialSlots = spatialShown && spatialWanted ? openItems : [];
  const spatialPending = spatialSlots.some((item) => !['done', 'failed', 'skipped'].includes(spatialOf(item)?.status));
  const spatialReady = spatialSlots.length > 0 && spatialSlots.every((item) => spatialOf(item)?.status === 'done');
  const spatialFailed = spatialSlots.filter((item) => spatialOf(item)?.status === 'failed');
  // A shape MAKE 3D does not take (not 1:1, 16:9 or 9:16) gets no depth version.
  const spatialSkipped = spatialSlots.filter((item) => spatialOf(item)?.status === 'skipped');
  const spatialNext = spatialSlots.find((item) => !spatialOf(item));
  const spatialRunning = items.some((item) => item.spatial?.status === 'running');
  // One depth job at a time: the next slide starts when the last one ends.
  useEffect(() => {
    if (!spatialNext || spatialRunning || spatialStarting.current) return;
    spatialStarting.current = true;
    const source = spatialSource(spatialNext);
    const key = source.job_id || source.stage_id;
    api.post('/api/stereo/convert', { kind: spatialNext.kind, depth_pack: true, ...source }).then(
      (res) => {
        spatialStarting.current = false;
        patch(spatialNext.id, { spatial: res.status === 'skipped'
          ? { source: key, status: 'skipped', error: res.message }
          : { source: key, jobId: res.job_id, status: 'running' } });
      },
      (requestError) => {
        spatialStarting.current = false;
        patch(spatialNext.id, { spatial: { source: key, status: 'failed', error: billingErrorMessage(requestError, t('upload.depthFailed')) } });
      },
    );
  }, [spatialNext, spatialRunning, patch]);

  // ── Post ──
  const draft = group ? open.draft : cover?.draft;
  const setDraft = (next) => (group ? setOpen({ ...open, draft: next }) : patch(cover.id, { draft: next }));
  const converting = openItems.some((item) => item.convert?.status === 'working');
  const postDisabled = blocked.length > 0 || !posting || !draft?.title.trim() || publishing || converting || spatialPending;

  const post = async () => {
    setPostError('');
    setPublishing(true);
    try {
      const body = publishBody(openItems, draft, spatialReady ? spatialSlots.map((item) => spatialOf(item).jobId) : null);
      const res = await api.post('/api/uploads/publish', body);
      openItems.forEach((item) => patch(item.id, { posted: res, checked: false, lastActionAt: Date.now() }));
    } catch (e) {
      setPostError(e.message);
    } finally {
      setPublishing(false);
    }
  };

  const checkedReady = byShelf.ready.filter((item) => item.checked);
  const groupBlock = checkedReady.length < 2 ? '' : groupProblem(checkedReady);
  const postAsOne = () => {
    setPostError('');
    setOpen({ ids: checkedReady.map((item) => item.id), view: checkedReady[0].id, redo: false, draft: checkedReady[0].draft });
  };
  const reorder = (ids) => {
    if (ids.length < 2) {
      const only = items.find((item) => item.id === ids[0]);
      if (only) openItem(only);
      else setOpen(null);
      return;
    }
    setOpen({ ...open, ids, view: ids.includes(open.view) ? open.view : ids[0] });
  };
  const moveSlide = (index, delta) => {
    const target = index + delta;
    if (target < 0 || target >= open.ids.length) return;
    const ids = open.ids.slice();
    [ids[index], ids[target]] = [ids[target], ids[index]];
    reorder(ids);
  };

  // ── Options and the Make button ──
  const keepShape = targetKinds.length > 0 && targetKinds.every((kind) => cfgs[kind].upscaleOnly);
  const extendPlusMake = targetKinds.includes('video') && cfgs.video.extendPlus;
  const creditsSuffix = totalCredits ? t('upload.creditsSuffix', { count: totalCredits }) : '';
  const fillKey = targets.length > 1 ? (quoteStale ? 'upload.retryFillN' : 'upload.fillN') : (quoteStale ? 'upload.retryFill' : 'upload.fill');
  const makeLabel = (extendPlusMake
    ? t(quoteStale ? 'upload.retryMake4k' : 'upload.make4k')
    : allMatch || keepShape ? t(quoteStale ? 'upload.retryUpscale' : 'upload.upscale') : t(fillKey, { count: targets.length })) + creditsSuffix;
  const makeButton = (
    <Button
      variant="primary"
      className="sx-studio-render"
      disabled={blocked.length > 0 || fundingBlocked || makeBusy || !targets.length || nothingToDo}
      disabledReasons={[
        blocked.length && t('upload.probeBlocked', { label: blocked[0].label }),
        !blocked.length && fundingBlocked && t('upload.choosePay'),
        !targets.length && t('upload.tickFiles'),
        nothingToDo && t('upload.pickShape'),
      ]}
      loading={makeBusy}
      onClick={make}
    >
      <SquareIcon /> {makeLabel}
    </Button>
  );
  const makeErrorBox = makeError ? (
    <div className="sx-error-box" role="alert">
      <div className="sx-error-title">{t('upload.couldNotStart')}</div>
      <div>{makeError}</div>
    </div>
  ) : null;
  // Original / Extend or a quality picked in the file dialog. Original with no upscale
  // posts the upload as it is; any other pick keeps the options open to make it.
  const pickFor = (kind) => (mode, engine) => {
    const original = mode === MODES[1] && engine === '';
    // A file that already has its shape goes back to its post form; the options the
    // other files of its kind use stay as they were.
    if (original && open.redo && shelf(cover) === 'ready') {
      setOpen({ ...open, redo: false });
      return;
    }
    // Extend on a wide or tall file starts at 1:1: its own nearest shape would leave
    // nothing to fill. A shape the person already picked stays.
    if (mode === MODES[0] && !cfgs[kind].shape && cfgs[kind].shapeFor(flatMeta(cover.meta)) !== '1:1') cfgs[kind].setShape('1:1');
    cfgs[kind].setMode(mode);
    cfgs[kind].setEngine(engine);
    setOpen({ ...open, redo: !original });
  };
  const optionsFor = (kind, onPick) => (
    <>
      <OptionsPanel
        onPick={onPick}
        cfg={cfgs[kind]}
        funding={{ ...fundings[kind], setPaymentSource }}
        probes={probes}
        allMatch={allMatch}
        shape={shownShape(kind)}
      />
      {makeButton}
      {makeErrorBox}
    </>
  );
  const shownKind = targetKinds.includes(optionsKind) ? optionsKind : targetKinds[0];

  const watch = (item, slot, job, extra) => (
    <JobWatcher
      key={job.jobId}
      jobId={job.jobId}
      kind={job.kind || item.kind}
      onProgress={(state) => setProgress((all) => ({ ...all, [job.jobId]: state }))}
      {...extra}
      onSettled={(state) => {
        setSettled((count) => count + 1);
        // A lost job (its id 404s) may never have charged or refunded: say only that it is gone.
        if (job.kind === 'extend_plus' && state?.status === 'failed') setMakeError(state.lost ? state.message : extendPlusFailedMessage());
        const lost = state?.lost ? { lost: true } : {};
        if (slot === 'spatial') {
          patch(item.id, (current) => ({ spatial: { ...current.spatial, status: state?.status === 'complete' ? 'done' : 'failed', ...lost } }));
          return;
        }
        if (state?.status !== 'complete') patch(item.id, (current) => ({ [slot]: { ...current[slot], status: state?.status || 'failed', ...lost } }));
        refreshWallet({ silent: true });
        // The server now knows whether the result reached the cloud, and until when it is kept.
        reload();
      }}
    />
  );
  const onResult = (item, slot) => ({
    onDone: (result) => patch(item.id, (current) => ({ lastActionAt: Date.now(), [slot]: { ...current[slot], status: 'ready', result } })),
  });

  const tile = (item, extra) => (
    <MediaTile key={item.id} item={item} target={asIs(item)} now={now} retention={retention} progress={progress[item.render?.jobId]} onOpen={openItem} {...extra} />
  );
  const check = (item, checked) => patch(item.id, { checked });
  const discardable = (item) => (!item.render && !item.posted ? (target) => remove(target.id) : undefined);

  return (
    <div
      className="sx-upload-media"
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault();
        onFiles(e.dataTransfer.files);
      }}
    >
      <Hero title={t('upload.title')} style={{ marginBottom: 4 }} />
      <div className="sx-media-bar">
        <Tabs tabs={TABS} value={tab} onChange={setTab} ariaLabel={t('upload.views')} className="sx-media-tabs" />
        {tab === 'gallery' ? (
          <div className="sx-media-sort" role="group" aria-label={t('upload.sort')}>
            <IconButton label={t('upload.sortAdded')} aria-pressed={sort === 'added'} onClick={() => setSort('added')}><ClockIcon /></IconButton>
            <IconButton label={t('upload.sortAction')} aria-pressed={sort === 'last_action'} onClick={() => setSort('last_action')}><ActivityIcon /></IconButton>
          </div>
        ) : null}
        <label className="sx-media-add sx-btn sx-primary" title={t('upload.addMedia')}>
          <IndustrialUploadIcon className="sx-media-icon" /> {t('upload.add')}
          <input
            type="file"
            accept={ACCEPT}
            multiple
            aria-label={t('upload.addMedia')}
            onChange={(e) => {
              const files = Array.from(e.target.files || []);
              e.target.value = '';
              onFiles(files);
            }}
          />
        </label>
      </div>

      {blocked.length ? (
        <BlockingBanner title={t('upload.envNotReady')} lines={blocked.map(probeLine)} />
      ) : null}
      {pickError ? (
        <div className="sx-error-box" role="alert">
          <div className="sx-error-title">{t('upload.notAdded')}</div>
          <div>{pickError}</div>
        </div>
      ) : null}
      {adding.length ? (
        <ul className="sx-media-grid" aria-label={t('upload.beingAdded')} aria-busy="true">
          {adding.map((row) => <AddingTile key={row.key} {...row} />)}
        </ul>
      ) : null}

      {!items.length && !adding.length ? (
        <div className="sx-media-empty">
          <p className="sx-media-empty-line">{t('upload.empty')}</p>
          <UploadZone accept={ACCEPT} multiple onFiles={onFiles} caption={t('upload.zoneCaption')} />
        </div>
      ) : tab === 'gallery' ? (
        <ul className="sx-media-grid" aria-label={t('upload.allMedia')}>{sortItems(items, sort).map((item) => tile(item))}</ul>
      ) : (
        <>
          {byShelf.needs.length ? (
            <section className="sx-media-shelf" aria-labelledby="shelf-needs">
              <header className="sx-media-shelf-head">
                <h2 id="shelf-needs">{t('upload.toMake')} <span>{byShelf.needs.length}</span></h2>
                {makeMode ? null : makeButton}
                <IconButton label={t('upload.options')} onClick={() => setOptionsOpen(true)} disabled={!targets.length}><SlidersIcon /></IconButton>
              </header>
              {makeMode || optionsOpen ? null : makeErrorBox}
              {waiting ? <p className="sx-media-staging" role="status">{t('upload.waiting')}</p> : null}
              <ul className="sx-media-grid">
                {byShelf.needs.map((item) => tile(item, { price: item.checked ? priceOf(item) : null, onCheck: item.live ? check : undefined, onDiscard: discardable(item) }))}
              </ul>
            </section>
          ) : null}
          {byShelf.working.length + byShelf.ready.length ? (
            <section className="sx-media-shelf" aria-labelledby="shelf-ready">
              <header className="sx-media-shelf-head">
                <h2 id="shelf-ready">{t('upload.readyToPost')} <span>{byShelf.ready.length}</span></h2>
                {checkedReady.length > 1 ? (
                  <Button variant="primary" onClick={postAsOne} disabled={!!groupBlock} disabledReasons={[groupBlock]}>
                    <StackIcon /> {t('upload.postAsOne', { count: checkedReady.length })}
                  </Button>
                ) : null}
              </header>
              <ul className="sx-media-grid">
                {byShelf.working.map((item) => tile(item))}
                {byShelf.ready.map((item) => tile(item, { onCheck: check, onDiscard: discardable(item) }))}
              </ul>
            </section>
          ) : null}
          {byShelf.posted.length ? (
            <details className="sx-media-shelf sx-media-posted">
              <summary>{t('upload.posted')} <span>{byShelf.posted.length}</span></summary>
              <ul className="sx-media-grid">{byShelf.posted.map((item) => tile(item))}</ul>
            </details>
          ) : null}
        </>
      )}

      {items.map((item) => [
        item.render?.status === 'working' && item.render.jobId ? watch(item, 'render', item.render, onResult(item, 'render')) : null,
        item.convert?.status === 'working' ? watch(item, 'convert', item.convert, onResult(item, 'convert')) : null,
        item.spatial?.status === 'running' ? watch(item, 'spatial', item.spatial) : null,
      ])}

      {optionsOpen && !open && targets.length ? (
        <Dialog className="sx-modal-backdrop" aria-label={t('upload.options')} onClose={() => setOptionsOpen(false)} busy={makeBusy}>
          <div className="sx-media-dialog sx-media-options-dialog">
            <header className="sx-media-dialog-head">
              <span className="sx-media-dialog-title">{t('upload.options')}</span>
              <IconButton label={t('settings.close')} data-dialog-close onClick={() => setOptionsOpen(false)}><CloseIcon /></IconButton>
            </header>
            <div className="sx-media-side">
              {targetKinds.length > 1 ? (
                <Segmented options={KIND_TABS} value={KIND_TABS[KINDS.indexOf(shownKind)]} onChange={(value) => setOptionsKind(KINDS[KIND_TABS.indexOf(value)])} ariaLabel={t('upload.optionsFor')} />
              ) : null}
              {optionsFor(shownKind)}
            </div>
          </div>
        </Dialog>
      ) : null}

      {cover ? (
        <MediaDialog
          items={openItems}
          view={open.view}
          onView={(view) => setOpen({ ...open, view })}
          onMove={moveSlide}
          onRemove={(index) => reorder(open.ids.filter((_, position) => position !== index))}
          onClose={() => setOpen(null)}
          onStep={!group && items.length > 1 ? step : undefined}
          makeMode={makeMode}
          options={makeMode ? optionsFor(cover.kind, pickFor(cover.kind)) : null}
          progress={progress}
          cfg={cfgs[cover.kind]}
          draft={draft}
          onDraft={setDraft}
          onStereo={(change) => openItems.forEach((item) => patch(item.id, change))}
          onRedo={!group && cover.live && !cover.posted && shelf(cover) === 'ready' && !converting ? () => setOpen({ ...open, redo: true }) : undefined}
          onRedoBack={open.redo && shelf(cover) === 'ready' ? () => setOpen({ ...open, redo: false }) : undefined}
          onPick={pickFor(cover.kind)}
          extendPlusOn={!!features.extend_plus}
          // A failed Make of this file (one already in its shape is not in the options any more).
          makeError={cover.render?.status === 'failed' ? makeErrorBox : null}
          canConvert={!!features.stereo_convert && !group && !stereoOf(cover) && postProjectionOf(cover) === 'flat'}
          convertBusy={convertBusy || blocked.length > 0}
          convertError={convertError}
          onConvert={startConvert}
          onDropConvert={() => patch(cover.id, { convert: null })}
          spatial={{
            shown: spatialShown,
            on: spatialWanted,
            ready: spatialReady,
            onAdd: () => openItems.forEach((item) => patch(item.id, { depth: true })),
            onRemove: () => openItems.forEach((item) => patch(item.id, { depth: false })),
            failed: spatialFailed.length > 0,
            errors: spatialFailed.map((item) => spatialOf(item).error).filter(Boolean),
            skipped: spatialSkipped.length > 0,
          }}
          postDisabled={postDisabled}
          postReasons={[!draft?.title.trim() && t('upload.titleNeeded')]}
          publishing={publishing}
          postError={postError}
          onPost={post}
          user={user}
        />
      ) : null}
    </div>
  );
}
