import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { sendFile } from '../api/sendFile.js';
import { billingErrorMessage } from '../utils/billingErrors.js';
import { assertUploadSize } from '../utils/uploadLimits.js';
import { useMediaLibrary } from '../components/upload/useMediaLibrary.js';
import { NAV } from '../components/layout/nav.js';
import { LENS_FILES_REFUSED, kindOf, pairLensFiles, stagedItem } from '../components/upload/mediaItems.js';

// Uploads live above the pages, so one keeps going, and lands in the media
// list, while the person browses elsewhere. A reload still ends it: the
// browser drops the request and the picked file, so the page asks first.

const UploadsContext = createContext(null);

export function UploadsProvider({ children }) {
  const library = useMediaLibrary();
  const { items, patch, add } = library;
  // Files on their way in: { key, name, kind, phase: 'upload' | 'process' | 'done', share }.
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
      setPickError(`Unsupported file type: ${unsupported.name}. Use PNG/JPG/WEBP/HEIC/MPO/JPS or MP4/MOV/AVI/WEBM/MKV/WMV.`);
      return [];
    }
    // One time for the whole pick, so the files keep the order they were picked in.
    const addedAt = Date.now();
    const { pairs, refused } = pairLensFiles(list);
    if (refused.length) setPickError(LENS_FILES_REFUSED);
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
        const meta = await sendFile(kind === 'image' ? '/api/image/upload' : '/api/video/upload', { file }, kind, onProgress(key));
        // Shown with the rest of the pick, when all of it is in.
        setPhase(key, 'done');
        // A converted upload (HEIC, MPO, JPS, MKV) is shown from the server's copy.
        return { ...stagedItem(file, meta, kind, addedAt), url: meta.preview_url || URL.createObjectURL(file) };
      } catch (e) {
        errors.push(`Could not add ${file.name}: ${billingErrorMessage(e)}`);
        setAdding((rows) => rows.filter((row) => row.key !== key));
        return null;
      }
    }))).filter(Boolean);
    const keys = new Set(entries.map(({ key }) => key));
    setAdding((rows) => rows.filter((row) => !keys.has(row.key)));
    if (errors.length) setPickError([...(refused.length ? [LENS_FILES_REFUSED] : []), ...errors].join(' '));
    if (!staged.length) return [];
    // New files arrive checked; earlier checks are cleared so an action covers what was just added.
    itemsNow.current.forEach((item) => item.checked && patch(item.id, { checked: false }));
    add(staged);
    return staged;
  }, [add, patch]);

  // Leaving or reloading the site mid-upload ends it, so the browser asks first.
  const busy = adding.some((row) => row.phase !== 'done');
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
    () => ({ library, adding, pickError, setPickError, addFiles }),
    [library, adding, pickError, addFiles],
  );
  return <UploadsContext.Provider value={value}>{children}</UploadsContext.Provider>;
}

export function useUploads() {
  const value = useContext(UploadsContext);
  if (!value) throw new Error('useUploads needs an UploadsProvider');
  return value;
}

/** Uploads still running, shown on every page but Upload: a link back to them. */
export function UploadsBanner() {
  const { adding } = useUploads();
  const location = useLocation();
  const running = adding.filter((row) => row.phase !== 'done');
  if (!running.length || location.pathname.startsWith('/upload')) return null;
  const sending = running.filter((row) => row.phase === 'upload');
  const share = sending.length ? Math.round((sending.reduce((sum, row) => sum + row.share, 0) / sending.length) * 100) : null;
  const files = running.length === 1 ? '1 file' : `${running.length} files`;
  const title = share === null ? `Processing ${files}…` : `Uploading ${files}`;
  const names = running.length === 1 ? running[0].name : `${running[0].name} and ${running.length - 1} more`;
  return (
    <div className="sx-upload-bar" role="status">
      <span className="sx-upload-bar-icon" aria-hidden="true">
        <NAV.upload.Icon className="sx-upload-bar-svg" />
      </span>
      <div className="sx-upload-bar-body">
        <div className="sx-upload-bar-head">
          <strong>{title}</strong>
          {share === null ? null : <span className="sx-upload-bar-share">{share}%</span>}
        </div>
        <div className="sx-upload-bar-sub">
          <span className="sx-upload-bar-name">{names}</span>
          <span> · Keep this tab open, browsing is fine.</span>
        </div>
        <div
          className={`sx-upload-bar-track${share === null ? ' sx-busy' : ''}`}
          role="progressbar"
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={share === null ? undefined : share}
        >
          <span style={share === null ? undefined : { width: `${share}%` }} />
        </div>
      </div>
      <Link className="sx-upload-bar-link" to="/upload">View uploads</Link>
    </div>
  );
}
