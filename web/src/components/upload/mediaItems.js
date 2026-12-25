import { eyeTooSmall, fisheyeFrameOk, stereoCandidate, suggestedStereo } from '../../utils/mediaFormat.js';
import { matchesTarget } from '../../utils/cloudBilling.js';

// The Upload page's media list. One item is one file the person added, with the
// jobs made from it: `render` (filled or upscaled), `convert` (MAKE 3D) and `spatial`
// (the depth version published beside a 2D post). Everything here is pure.
//
// item: { id, kind, name, addedAt, lastActionAt, meta, live, stagedAt, file, url,
//         thumb, stereoPick, projectionPick, fisheye, checked, draft, render, convert, spatial, posted }
// job:  { jobId, status: 'working' | 'ready' | 'failed' | 'cancelled', result,
//         state, startedAt, kept, expiresAt }

export const TITLE_MAX = 100;
export const CAPTION_MAX = 2200;
export const TAGS_MAX = 5;
// One post is either a single video or 1–10 images, never both.
export const MAX_POST_IMAGES = 10;
// HEIC / HEIF, MPO, JPS, MKV, WMV and Insta360 INSP / INSV are converted when staged (server/stage_convert.py).
// HEIC stays out of the picker's list on an iPhone or iPad, so iOS keeps handing
// over a JPEG; a computer's picker lists it, since nothing there converts it.
// A dropped HEIC is taken everywhere (kindOf).
const PICKED = '.png,.jpg,.jpeg,.webp,.mpo,.jps,.insp,.mp4,.mov,.avi,.webm,.mkv,.wmv,.insv';

export function acceptFor(nav) {
  // iPadOS Safari reports a Mac; its touch screen gives it away.
  const ios = /iPhone|iPad|iPod/.test(nav?.userAgent || '') || (nav?.platform === 'MacIntel' && nav?.maxTouchPoints > 1);
  return ios ? PICKED : `${PICKED},.heic,.heif`;
}

export const ACCEPT = acceptFor(globalThis.navigator);

const IMAGE_EXTS = ['png', 'jpg', 'jpeg', 'webp', 'heic', 'heif', 'mpo', 'jps', 'insp'];
const VIDEO_EXTS = ['mp4', 'mov', 'avi', 'webm', 'mkv', 'wmv', 'insv'];

export function kindOf(name) {
  const ext = (name || '').split('.').pop().toLowerCase();
  if (IMAGE_EXTS.includes(ext)) return 'image';
  if (VIDEO_EXTS.includes(ext)) return 'video';
  return null;
}

export const isSquareMeta = (meta) => !!meta && (meta.orientation === 'SQUARE' || (!!meta.width && meta.width === meta.height));
// Stereo layout a staged upload could hold: the server's detection block, or
// the frame geometry for older stage responses.
export const metaStereoCandidate = (meta) => meta?.stereo?.candidate || stereoCandidate(meta?.width, meta?.height);
export const metaStereoDetected = (meta) => !!(meta?.stereo?.detected && metaStereoCandidate(meta));
// The 3D layout the VR view picker starts on: the server's verdict when it
// looked at the halves of this frame (a 2:1 / 1:2 frame, stereo.candidate set),
// else what the frame shape suggests for this view (a 360° square or 4:1 frame).
// Null when the eyes would be too small.
export function suggestedStereoOf(meta, projection) {
  if (!meta?.stereo?.candidate) return suggestedStereo(meta?.width, meta?.height, projection);
  const layout = metaStereoDetected(meta) ? metaStereoCandidate(meta) : null;
  return layout && !eyeTooSmall(layout, meta.width, meta.height) ? layout : null;
}
// Whether the file already has `target` ('1:1' | '16:9' | '9:16'; null: any shape).
const metaMatches = (meta, target) => (target === '1:1' && isSquareMeta(meta)) || matchesTarget(meta, target);
export const titleFromName = (name) => (name || '').replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').slice(0, TITLE_MAX);

export const emptyDraft = (title = '') => ({ title, caption: '', tags: [], location: { city: '', country: '', display_name: '' }, visibility: 'public', comments_enabled: true });

// An Insta360 recording kept as one file per lens: <name>_00_<n>.insv and
// <name>_10_<n>.insv. Only the camera's own software joins them well, so a
// picked pair is refused before upload, with the server's words
// (server/stage_labels.py). A lone _00_ file can hold both lenses in one
// video; the server checks its tracks.
const LENS_FILE = /^(.+)_(00|10)_(\d+)\.insv$/i;
export const LENS_FILES_REFUSED = "This is a raw camera file with one video per lens. Export it as a 360° MP4 from the camera's own app or editing software, then upload that file.";
export function pairLensFiles(files) {
  const lensKey = (file) => {
    const m = LENS_FILE.exec(file.name);
    return m && { recording: `${m[1]}_${m[3]}`.toLowerCase(), lens: m[2] };
  };
  const lenses = new Map();
  for (const file of files) {
    const key = lensKey(file);
    if (key) lenses.set(key.recording, (lenses.get(key.recording) || new Set()).add(key.lens));
  }
  const paired = (file) => {
    const key = lensKey(file);
    return !!key && lenses.get(key.recording).size === 2;
  };
  return {
    pairs: files.filter((file) => !paired(file)).map((file) => ({ file })),
    refused: files.filter(paired),
  };
}

export function stagedItem(file, meta, kind, now) {
  return {
    id: meta.stage_id,
    kind,
    name: file.name,
    addedAt: now,
    lastActionAt: now,
    meta,
    live: true,
    stagedAt: now,
    file,
    url: null,
    thumb: null,
    stereoPick: null,
    // Raw fisheye circles start on 180° (360° for a back-to-back camera
    // pair) with the conversion ticked.
    projectionPick: meta.fisheye360 ? 'equirect360' : meta.fisheye ? 'equirect180' : null,
    fisheye: !!(meta.fisheye || meta.fisheye360),
    // FULL from the stage when the eyes are whole photos (an MPO pair).
    stereoHalf: meta.stereo_half ?? null,
    checked: true,
    draft: emptyDraft(titleFromName(file.name)),
    render: null,
    convert: null,
    spatial: null,
    posted: null,
  };
}

// The 3D layout an as-is upload is published with, or null: the person's pick
// in the VR view picker ('mono' for 2D), else the suggested one. A made result
// keeps the layout it was upscaled in; an extended one is flat.
export function stereoOf(item) {
  if (item.render?.status === 'ready') return item.render.result?.upscaled ? item.render.result.stereo_layout || null : null;
  if (!item.live) return null;
  const layout = item.stereoPick ?? suggestedStereoOf(item.meta, projectionOf(item));
  return layout === 'sbs' || layout === 'tb' ? layout : null;
}

// An Apple spatial video is staged as its left | right copy (meta.width x height);
// meta.spatial.base is the file as uploaded, one eye. Extend, upscale, the quote
// and a 2D post use that file, so they read its frame.
export function flatMeta(meta) {
  const base = meta?.spatial?.converted ? meta.spatial.base : null;
  if (!base) return meta;
  const { width, height } = base;
  return { ...meta, ...base, orientation: width > height ? 'LANDSCAPE' : height > width ? 'PORTRAIT' : 'SQUARE' };
}
// The frame `item` posts or is made from: its 3D frame, else the one a 2D post reads.
export const metaOf = (item) => (item.meta && !stereoOf(item) ? flatMeta(item.meta) : item.meta);

// How a file is shown in VR: the person's pick, else the file's spherical
// metadata, else flat. A MAKE 3D result is always flat.
// Which eye a 3D file holds first: the uploader's pick, else the detected label.
export function eyeOrderOf(item) {
  return item.eyeOrderPick || item.meta?.geometry?.eye_order || 'lr';
}

export function projectionOf(item) {
  if (item.convert?.status === 'ready') return 'flat';
  return item.projectionPick || item.meta?.projection?.projection || 'flat';
}

// A 180° or 360° file keeps its panorama only in its own shape: it posts as it
// is, or upscaled under Original. Extend, a depth version or MAKE 3D would break it.
export const isSpherical = (item) => projectionOf(item) !== 'flat';

// A ready Extend+ result: a 180° file made from a flat upload, which is still the
// one a redo starts from (projectionOf stays the upload's view).
export const isExtendPlusResult = (item) => item.render?.status === 'ready' && item.render.kind === 'extend_plus';
// How a post of this item is shown in VR: an Extend+ result is 180°, anything else as projectionOf.
export const postProjectionOf = (item) => (isExtendPlusResult(item) ? 'equirect180' : projectionOf(item));
// The shape `item` must already have to post as it is (see postSource), with its kind's options.
// A 180°/360° or 3D file keeps its shape: as it is, or upscaled whole once a quality is picked.
export const asIsTargetOf = (item, cfg) => (isSpherical(item) || stereoOf(item) ? (cfg.noUpscale ? null : false) : cfg.asIsShapeFor(metaOf(item)));

// What a post of this item points at, or null while it still needs to be made.
// `target` is the shape a live upload must already have to post as it is
// (null: any shape; false: none, an upscale is picked).
export function postSource(item, target = '1:1') {
  if (item.convert?.status === 'ready') return { job_id: item.convert.jobId, stereo_layout: item.convert.result?.stereo_layout };
  if (item.render?.status === 'ready') return { job_id: item.render.jobId };
  if (item.live && item.meta && target !== false && (stereoOf(item) || metaMatches(metaOf(item), target))) return { stage_id: item.meta.stage_id };
  return null;
}

// An upload the server no longer holds (it expired, or the server restarted),
// with nothing made from it: it can only be added again.
export const isGone = (item) => !item.live && !item.posted && !['ready', 'working'].includes(item.render?.status) && item.convert?.status !== 'ready';

// Why the 3D row is off for these files, or '' when it is not.
export function noStereoReason(items) {
  if (items.some(isGone)) return `${items.length > 1 ? 'A' : 'This'} file is no longer on the server. Add it again to post it in 3D.`;
  if (items.some((item) => !item.live || item.render?.status === 'ready')) return 'Only a file posted as it is or upscaled can be 3D.';
  return '';
}

export function shelfOf(item, target = '1:1') {
  if (item.posted) return 'posted';
  if (item.render?.status === 'working') return 'working';
  return postSource(item, target) ? 'ready' : 'needs';
}

// The file a spatial (depth) version is made from: the made result, else the upload.
export const spatialSource = (item) => (item.render?.status === 'ready' ? { job_id: item.render.jobId } : { stage_id: item.id });
export function spatialOf(item) {
  const source = spatialSource(item);
  return item.spatial && item.spatial.source === (source.job_id || source.stage_id) ? item.spatial : null;
}

// Why these items cannot be one post, or ''.
export function groupProblem(items) {
  const videos = items.filter((item) => item.kind === 'video').length;
  if (videos && videos < items.length) return 'Images and videos can’t be posted together.';
  if (videos) return 'A video can only be posted on its own.';
  if (items.length > MAX_POST_IMAGES) return `A post holds at most ${MAX_POST_IMAGES} images (you picked ${items.length}).`;
  if (items.some((item) => item.convert)) return 'An image made 3D is posted on its own.';
  // Converted alone (server/routers/uploads.py _check_fisheye); its circles must not post raw as 180° / 360°.
  const fisheyeItem = items.length > 1 && items.find((item) => item.fisheye && ['equirect180', 'equirect360'].includes(projectionOf(item)));
  if (fisheyeItem) return `A fisheye photo is converted to ${projectionOf(fisheyeItem) === 'equirect360' ? '360°' : '180°'} on its own: post it without other photos, or untick it.`;
  if (new Set(items.map((item) => `${projectionOf(item)} ${stereoOf(item) || 'mono'}`)).size > 1) return 'Images in one post need the same VR view.';
  return '';
}

// The body of POST /api/uploads/publish. `items` are in post order (the first is
// the cover) and all ready to post; `spatialJobIds` is every slide's depth version, or null.
export function publishBody(items, draft, spatialJobIds) {
  const [cover, ...rest] = items;
  const source = postSource(cover, null);
  const extras = rest.map((item) => postSource(item, null));
  const stereo = stereoOf(cover);
  const projection = postProjectionOf(cover);
  const location = draft.location;
  return {
    kind: cover.kind,
    title: draft.title.trim(),
    caption: draft.caption,
    tags: draft.tags,
    location: {
      city: location?.city || '',
      country: location?.country || '',
      display_name: location?.display_name || '',
      lat: location?.lat ?? null,
      lon: location?.lon ?? null,
      osm_id: location?.osm_id ?? null,
    },
    visibility: draft.visibility || 'public',
    comments_enabled: draft.comments_enabled !== false,
    ...source,
    ...(!extras.length ? {}
      : extras.every((extra) => extra.stage_id)
        ? { extra_stage_ids: extras.map((extra) => extra.stage_id) }
        : { extra_items: extras.map((extra) => (extra.stage_id ? { stage_id: extra.stage_id } : { job_id: extra.job_id })) }),
    ...(stereo && (source.stage_id || source.job_id === cover.render?.jobId) ? { stereo_layout: stereo } : {}),
    // The half / full call, only when the uploader made one for a flat 3D post.
    ...(stereo && projection === 'flat' && (cover.stereoHalf === true || cover.stereoHalf === false) && (source.stage_id || source.job_id === cover.render?.jobId)
      ? { stereo_half: cover.stereoHalf } : {}),
    ...(projection !== 'flat' ? { projection } : {}),
    // An upload's own eye order; a render is made left eye first.
    ...(stereo && source.stage_id ? { eye_order: eyeOrderOf(cover) } : {}),
    // A raw fisheye file (two circles, SBS or TB; or one the server found, 2D;
    // or a back-to-back pair, as 360° 2D), sent only when ticked: as uploaded
    // or upscaled, on its own.
    ...(cover.fisheye && !extras.length && (source.stage_id || source.job_id) && (
      projection === 'equirect180'
        ? (stereo || cover.meta?.fisheye) && fisheyeFrameOk(cover.meta?.width, cover.meta?.height, stereo || 'mono')
        : projection === 'equirect360' && !stereo && fisheyeFrameOk(cover.meta?.width, cover.meta?.height, '360')
    ) ? { fisheye: true } : {}),
    // All slides or none: a failed spatial job publishes the post 2D only.
    ...(spatialJobIds ? { spatial_job_ids: spatialJobIds } : {}),
  };
}

// Rows that are a tile of their own: a made square, or an Extend+ 180° result.
const TILE_ROLES = new Set(['square', 'ext180']);
const ROW_STATUS = { working: 'working', ready: 'ready', failed: 'failed', cancelled: 'cancelled' };

function jobFromRow(row) {
  return {
    jobId: row.job_id,
    // An Extend+ job is followed and cancelled on its own routes, even after a reload.
    ...(row.role === 'ext180' ? { kind: 'extend_plus' } : {}),
    status: ROW_STATUS[row.status] || 'failed',
    startedAt: Date.parse(row.created_at),
    kept: row.kept,
    expiresAt: row.expires_at ? Date.parse(row.expires_at) : null,
    // media_url is the browser-playable copy (the H.264 preview of a video).
    result: row.status === 'ready'
      ? {
        download_url: row.download_url,
        preview_url: row.media_url,
        // The 4K master of an Extend+ result: the headset plays it, a download gives it.
        master_url: row.master_url,
        // Its codec and size, for the player's decoder check (utils/masterPlayable.js).
        ...(row.role === 'ext180' ? { master_codec: 'hevc', master_width: 3840, master_height: 3840, width: 3840, height: 3840 } : {}),
        ...(row.role === '3d' ? { stereo_layout: 'sbs' } : {}),
        // An upscaled 3D upload keeps its layout.
        ...(row.role === 'square' && row.stereo_layout ? { stereo_layout: row.stereo_layout, upscaled: true } : {}),
      }
      : null,
  };
}

// A job this page started and still knows more about than the row does.
function keepLocal(local, row) {
  if (!local) return null;
  if (local.jobId === row.job_id) {
    // This page found the job gone (useSSE.js); a row still saying working would only spin again.
    if (local.lost) return local;
    return local.status === 'ready' ? { ...jobFromRow(row), status: 'ready', result: local.result || jobFromRow(row).result } : local.status === 'working' ? local : null;
  }
  return (local.startedAt || 0) > Date.parse(row.created_at) ? local : null;
}

// Fold GET /api/uploads/mine into the list. A `square` row is a tile (one per
// upload: a redo replaces the earlier result). A `3d` or `spatial` row is never
// a tile: it attaches to the item it was made from. A failed row only marks an
// item that is still here. Items restored from this device's storage are
// dropped when the server holds neither their upload nor a result of it.
export function mergeServerRenders(items, rows, stages) {
  const stageById = new Map(stages.map((stage) => [stage.stage_id, stage]));
  // A restored converted upload (HEIC, MPO, JPS, MKV) shows again from the server's copy.
  const revived = (item, stage) => ({
    ...item,
    live: !!stage,
    stagedAt: stage ? Date.parse(stage.staged_at) : item.stagedAt,
    url: stage && item.meta?.preview_url ? item.meta.preview_url : item.url,
  });
  const byId = new Map(items.map((item) => [item.id, item.restored ? revived(item, stageById.get(item.id)) : item]));
  const ordered = [...rows].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const touch = (item, row) => ({
    ...item,
    lastActionAt: Math.max(item.lastActionAt || 0, Date.parse(row.updated_at)),
    ...(row.post_id && !item.posted ? { posted: { post_id: row.post_id } } : {}),
  });

  for (const row of ordered.filter((entry) => TILE_ROLES.has(entry.role))) {
    const id = row.source_stage_id || row.job_id;
    const existing = byId.get(id);
    if (!existing && row.status !== 'ready' && row.status !== 'working') continue;
    const base = existing || {
      id,
      kind: row.kind,
      name: row.filename || 'Untitled',
      addedAt: Date.parse(row.created_at),
      lastActionAt: 0,
      meta: null,
      live: false,
      stagedAt: null,
      file: null,
      url: null,
      thumb: null,
      checked: false,
      draft: emptyDraft(titleFromName(row.filename || '')),
      // A 180° / 360° upscale made on another device keeps its view.
      projectionPick: row.projection && row.projection !== 'flat' ? row.projection : null,
      render: null,
      convert: null,
      spatial: null,
      posted: null,
    };
    const render = keepLocal(base.render, row) || jobFromRow(row);
    byId.set(id, touch({ ...base, render, thumb: row.thumb_url || base.thumb }, row));
  }

  for (const row of ordered.filter((entry) => !TILE_ROLES.has(entry.role))) {
    const owner = [...byId.values()].find((item) => (
      (row.source_job_id && item.render?.jobId === row.source_job_id) || (row.source_stage_id && item.id === row.source_stage_id)
    ));
    if (!owner) continue;
    const source = row.source_job_id || row.source_stage_id;
    if (row.role === '3d') {
      if (row.status !== 'ready' && row.status !== 'working') continue;
      byId.set(owner.id, touch({ ...owner, convert: keepLocal(owner.convert, row) || jobFromRow(row) }, row));
    } else if (owner.spatial?.lost && owner.spatial.jobId === row.job_id) {
      continue;
    } else if (!owner.spatial || owner.spatial.jobId === row.job_id || owner.spatial.source !== source) {
      const status = row.status === 'ready' ? 'done' : row.status === 'working' ? 'running' : 'failed';
      byId.set(owner.id, touch({ ...owner, spatial: { source, jobId: row.job_id, status } }, row));
    }
  }

  return [...byId.values()].filter((item) => !item.restored || item.live || item.render || item.posted);
}

export function sortItems(items, mode) {
  const key = mode === 'added' ? 'addedAt' : 'lastActionAt';
  return [...items].sort((a, b) => (b[key] || 0) - (a[key] || 0));
}

// How long the server still keeps this item's file: { ms, fraction } (fraction
// of its whole window left), or null for a posted item (kept for good) and for
// one whose limits are not known.
export function timeLeft(item, retention, now) {
  if (item.posted || !retention) return null;
  const job = item.convert?.status === 'ready' ? item.convert : item.render?.status === 'ready' ? item.render : null;
  let ends;
  let total;
  if (job) {
    if (!job.expiresAt) return null;
    ends = job.expiresAt;
    total = (job.kept ? retention.result_seconds : retention.stage_seconds) * 1000;
  } else if (item.live && item.stagedAt) {
    total = retention.stage_seconds * 1000;
    ends = item.stagedAt + total;
  } else {
    return null;
  }
  const ms = Math.max(0, ends - now);
  return { ms, fraction: total > 0 ? Math.min(1, ms / total) : 0 };
}

export function formatLeft(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes >= 48 * 60) return `${Math.floor(minutes / 1440)} days left`;
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h ${minutes % 60} min left`;
  return `${minutes} min left`;
}

// What this device remembers of an unposted item between visits.
export function storedItem(item) {
  return {
    id: item.id,
    kind: item.kind,
    name: item.name,
    addedAt: item.addedAt,
    lastActionAt: item.lastActionAt,
    meta: item.meta,
    stagedAt: item.stagedAt,
    thumb: item.thumb,
    stereoPick: item.stereoPick,
    stereoHalf: item.stereoHalf,
    projectionPick: item.projectionPick,
    eyeOrderPick: item.eyeOrderPick,
    fisheye: item.fisheye,
    draft: item.draft,
  };
}

export function restoredItem(stored) {
  const { stereoOn, ...rest } = stored;
  return {
    ...rest,
    // Drafts saved before the VR view picker kept 3D off as stereoOn: false.
    stereoPick: stereoOn === false && !stored.stereoPick ? 'mono' : stored.stereoPick ?? null,
    restored: true,
    live: false,
    file: null,
    url: null,
    checked: false,
    render: null,
    convert: null,
    spatial: null,
    posted: null,
  };
}
