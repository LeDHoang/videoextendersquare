import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { sendFile, uploadResult } from '../api/sendFile.js';
import { useAuth } from './AuthContext.jsx';
import { billingErrorMessage } from '../utils/billingErrors.js';
import { assertUploadSize } from '../utils/uploadLimits.js';
import { useMediaLibrary } from '../components/upload/useMediaLibrary.js';
import { NAV } from '../components/layout/nav.js';
import { tNow, useT } from '../i18n/index.jsx';
import { lensFilesRefused, kindOf, pairLensFiles, stagedItem } from '../components/upload/mediaItems.js';

// Uploads live above the pages, so one keeps going, and lands in the media
// list, while the person browses elsewhere. A reload while its bytes are on
// their way ends it (the browser drops the request and the picked file), so
// the page asks first. Once sent, the server keeps the work: a reloaded page
// asks for what is still being read and adds it when done.

const UploadsContext = createContext(null);

// How often, off the Upload page, the server is asked whether running jobs ended.
export const JOB_CHECK_MS = 10_000;

export function UploadsProvider({ children }) {
  const library = useMediaLibrary();
  const { items, patch, add, reload } = library;
  const userId = useAuth().user?.id;
  const onUploadPage = useLocation().pathname.startsWith('/upload');
  // Files on their way in: { key, name, kind, phase: 'upload' | 'process' | 'done', share, kept }.
  // `kept`: the server lists its work, so a reload does not lose it.
  const [adding, setAdding] = useState([]);
  const [pickError, setPickError] = useState('');
  const itemsNow = useRef(items);
  itemsNow.current = items;

  // Sends picked files and adds them to the media list; resolves to the items added.
  const addFiles = useCallback(async (files, config) => {
    const list = Array.from(files || []);
    if (!list.length) return [];
    setPickError('');
    const unsupported = list.find((entry) => !kindOf(entry.name));
    if (unsupported) {
      setPickError(tNow('media.unsupported', { name: unsupported.name }));
      return [];
    }
    // One time for the whole pick, so the files keep the order they were picked in.
    const addedAt = Date.now();
    const { pairs, refused } = pairLensFiles(list);
    if (refused.length) setPickError(lensFilesRefused());
    if (!pairs.length) return [];
    const entries = pairs.map((entry, index) => ({ ...entry, key: `${addedAt}-${index}` }));
    const setPhase = (key, phase, share = 1) => setAdding((rows) => rows.map((row) => (row.key === key ? { ...row, phase, share } : row)));
    // Upload share first; once every byte is sent, the server converts and reads the file.
    const onProgress = (key) => (share) => setPhase(key, share < 1 ? 'upload' : 'process', share);
    setAdding((rows) => [...rows, ...entries.map(({ key, file }) => ({ key, name: file.name, kind: kindOf(file.name), phase: 'upload', share: 0 }))]);
    const errors = [];
    const staged = (await Promise.all(entries.map(async ({ file, key }) => {
      const kind = kindOf(file.name);
      try {
        assertUploadSize(file, kind, config);
        // A large file goes a piece at a time, so a slow line never cuts it.
        const kept = () => setAdding((rows) => rows.map((row) => (row.key === key ? { ...row, kept: true } : row)));
        const meta = await sendFile(kind === 'image' ? '/api/image/upload' : '/api/video/upload', { file }, kind, onProgress(key), kept);
        // Shown with the rest of the pick, when all of it is in.
        setPhase(key, 'done');
        // A converted upload (HEIC, MPO, JPS, MKV) is shown from the server's copy.
        return { ...stagedItem(file, meta, kind, addedAt), url: meta.preview_url || URL.createObjectURL(file) };
      } catch (e) {
        errors.push(tNow('media.addFailed', { name: file.name, error: billingErrorMessage(e) }));
        setAdding((rows) => rows.filter((row) => row.key !== key));
        return null;
      }
    }))).filter(Boolean);
    const keys = new Set(entries.map(({ key }) => key));
    setAdding((rows) => rows.filter((row) => !keys.has(row.key)));
    if (errors.length) setPickError([...(refused.length ? [lensFilesRefused()] : []), ...errors].join(' '));
    if (!staged.length) return [];
    // New files arrive checked; earlier checks are cleared so an action covers what was just added.
    itemsNow.current.forEach((item) => item.checked && patch(item.id, { checked: false }));
    add(staged);
    return staged;
  }, [add, patch]);

  // Uploads the server was still reading when this page loaded: followed, and added when done.
  const resume = useCallback((entries) => {
    const known = new Set(itemsNow.current.map((item) => item.id));
    entries.filter((entry) => !known.has(entry.stage_id)).forEach(async ({ stage_id: stageId, filename }) => {
      const key = `resume-${stageId}`;
      const name = filename || 'Video';
      setAdding((rows) => [...rows, { key, name, kind: 'video', phase: 'process', share: 1, kept: true }]);
      try {
        const meta = await uploadResult('/api/video/upload', stageId);
        // No picked file after a reload: the tile plays the server's copy.
        const item = stagedItem({ name }, meta, 'video', Date.now());
        add([{ ...item, file: null, checked: false, url: meta.preview_url || `/api/video/staged/${stageId}` }]);
      } catch (e) {
        setPickError(tNow('media.addFailed', { name, error: billingErrorMessage(e) }));
      } finally {
        setAdding((rows) => rows.filter((row) => row.key !== key));
      }
    });
  }, [add]);

  // Jobs still running (Extend, Extend+, MAKE 3D, spatial), as the server last said.
  const [jobs, setJobs] = useState([]);
  const resumed = useRef(false);
  const check = useCallback(async () => {
    const body = await reload();
    if (!body) return;
    setJobs(body.items.filter((row) => row.status === 'working'));
    if (!resumed.current) {
      resumed.current = true;
      resume(Array.isArray(body.processing) ? body.processing : []);
    }
  }, [reload, resume]);
  // Asked once a page loads, and on leaving Upload (which follows its own jobs) for what is still running.
  useEffect(() => {
    if (!userId) setJobs([]);
    else if (!(onUploadPage && resumed.current)) check();
  }, [userId, onUploadPage]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!userId || onUploadPage || !jobs.length) return undefined;
    const timer = setInterval(check, JOB_CHECK_MS);
    return () => clearInterval(timer);
  }, [userId, onUploadPage, jobs.length, check]);

  // Leaving or reloading the site before the server keeps the work ends the upload, so the browser asks first.
  const busy = adding.some((row) => row.phase !== 'done' && !row.kept);
  useEffect(() => {
    if (!busy) return undefined;
    const ask = (event) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [busy]);

  const value = useMemo(
    () => ({ library, adding, jobs, pickError, setPickError, addFiles }),
    [library, adding, jobs, pickError, addFiles],
  );
  return <UploadsContext.Provider value={value}>{children}</UploadsContext.Provider>;
}

export function useUploads() {
  const value = useContext(UploadsContext);
  if (!value) throw new Error('useUploads needs an UploadsProvider');
  return value;
}

const count = (n) => tNow(n === 1 ? 'media.oneFile' : 'media.files', { count: n });

// Up to two names, then how many more.
function namesOf(names) {
  if (names.length <= 2) return names.join(', ');
  return tNow('media.andMore', { names: names.slice(0, 2).join(', '), count: names.length - 2 });
}

/** Uploads and jobs still running, shown on every page but Upload: a link back to them.
 *  One line per stage (uploading, processing, making), each with its own files and track. */
export function UploadsBanner() {
  useT(); // redraws in a new language
  const { adding, jobs } = useUploads();
  const location = useLocation();
  const running = adding.filter((row) => row.phase !== 'done');
  if ((!running.length && !jobs.length) || location.pathname.startsWith('/upload')) return null;
  const sending = running.filter((row) => row.phase === 'upload');
  const reading = running.filter((row) => row.phase !== 'upload');
  const stages = [
    sending.length && {
      key: 'upload',
      title: tNow('media.uploadingN', { files: count(sending.length) }),
      names: sending.map((row) => row.name),
      share: Math.round((sending.reduce((sum, row) => sum + row.share, 0) / sending.length) * 100),
    },
    reading.length && { key: 'process', title: tNow('media.processingN', { files: count(reading.length) }), names: reading.map((row) => row.name), share: null },
    jobs.length && { key: 'make', title: tNow('media.makingN', { files: count(jobs.length) }), names: jobs.map((row) => row.filename || tNow('common.untitled')), share: null },
  ].filter(Boolean);
  const hint = running.some((row) => !row.kept) ? tNow('media.keepOpen') : tNow('media.keepsGoing');
  return (
    <div className="sx-upload-bar" role="status">
      <span className="sx-upload-bar-icon" aria-hidden="true">
        <NAV.upload.Icon className="sx-upload-bar-svg" />
      </span>
      <div className="sx-upload-bar-body">
        {stages.map((stage) => (
          <div key={stage.key} className="sx-upload-bar-stage">
            <div className="sx-upload-bar-head">
              <strong>{stage.title}</strong>
              <span className="sx-upload-bar-name">{namesOf(stage.names)}</span>
              {stage.share === null ? null : <span className="sx-upload-bar-share">{stage.share}%</span>}
            </div>
            <div
              className={`sx-upload-bar-track${stage.share === null ? ' sx-busy' : ''}`}
              role="progressbar"
              aria-label={stage.title}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={stage.share === null ? undefined : stage.share}
            >
              <span style={stage.share === null ? undefined : { width: `${stage.share}%` }} />
            </div>
          </div>
        ))}
        <div className="sx-upload-bar-sub">{hint}</div>
      </div>
      <Link className="sx-upload-bar-link" to="/upload">{tNow('media.viewUploads')}</Link>
    </div>
  );
}
