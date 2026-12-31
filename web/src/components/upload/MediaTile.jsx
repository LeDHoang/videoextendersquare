import {
  AlertIcon, CheckIcon, CloudIcon, CubeIcon, DeviceIcon, IndustrialImageIcon, IndustrialUploadIcon, IndustrialVideoIcon, SendIcon, SquareIcon, TrashIcon,
} from '../icons/index.jsx';
import { formatLeft, isGone, shelfOf, stereoOf, timeLeft } from './mediaItems.js';
import { useT } from '../../i18n/index.jsx';

// How much of an item's storage window is left, as a ring that empties.
export function CountdownRing({ left }) {
  const label = formatLeft(left.ms);
  const r = 8;
  const around = 2 * Math.PI * r;
  return (
    <span className={`sx-media-ring ${left.fraction < 0.2 ? 'sx-low' : ''}`} role="img" aria-label={label} title={label}>
      <svg viewBox="0 0 20 20" aria-hidden="true">
        <circle cx="10" cy="10" r={r} className="sx-media-ring-track" />
        <circle cx="10" cy="10" r={r} className="sx-media-ring-left" strokeDasharray={`${around * left.fraction} ${around}`} transform="rotate(-90 10 10)" />
      </svg>
    </span>
  );
}

const ADDING = {
  upload: 'media.uploading',
  process: 'media.processing',
  done: 'media.added',
};

// A file on its way in, as a tile with the small ring of the corner badge: it fills as
// the file uploads, then turns while the server converts and reads it.
export function AddingTile({ name, kind, phase, share }) {
  const t = useT();
  const KindIcon = kind === 'video' ? IndustrialVideoIcon : IndustrialImageIcon;
  const pct = Math.round(share * 100);
  const r = 8;
  const around = 2 * Math.PI * r;
  const fraction = phase === 'upload' ? share : phase === 'process' ? 0.25 : 1;
  const word = phase === 'upload' ? `${pct}%` : phase === 'process' ? t('media.processingDots') : t('media.added');
  return (
    <li className={`sx-media-tile sx-adding sx-${phase}`} title={name}>
      <div className="sx-media-open">
        <KindIcon className="sx-media-placeholder" />
      </div>
      <div className="sx-media-marks">
        <span
          className="sx-media-badge sx-accent"
          role="progressbar"
          aria-label={`${t(ADDING[phase])} ${name}`}
          {...(phase === 'process' ? {} : { 'aria-valuenow': phase === 'upload' ? pct : 100, 'aria-valuemin': 0, 'aria-valuemax': 100 })}
        >
          <span className="sx-media-ring sx-media-adding-ring" aria-hidden="true">
            <svg viewBox="0 0 20 20">
              <circle cx="10" cy="10" r={r} className="sx-media-ring-track" />
              <circle cx="10" cy="10" r={r} className="sx-media-ring-left" strokeDasharray={`${around * fraction} ${around}`} transform="rotate(-90 10 10)" />
            </svg>
          </span>
          <span aria-hidden="true">{word}</span>
        </span>
      </div>
    </li>
  );
}

function Mark({ label, children }) {
  return <span className="sx-media-mark" role="img" aria-label={label} title={label}>{children}</span>;
}

const STATE = {
  needs: ['media.needs', SquareIcon, 'sx-warn'],
  working: ['media.working', SquareIcon, 'sx-accent'],
  ready: ['upload.readyToPost', CheckIcon, 'sx-ok', 'media.ready'],
  posted: ['upload.posted', SendIcon, 'sx-ink', 'upload.posted'],
};

// One file as a square tile: the picture on carbon, with chips for what it is and what it needs.
// `target`: the shape the file must already have to post as it is (null: any).
export default function MediaTile({ item, target = '1:1', now, retention, progress, price, onOpen, onCheck, onDiscard }) {
  const t = useT();
  const shelf = shelfOf(item, target);
  const [stateKey, StateIcon, stateTone, stateWordKey] = STATE[shelf];
  const stateLabel = t(stateKey);
  const stateWord = stateWordKey ? t(stateWordKey) : null;
  const stereo = stereoOf(item);
  const threeD = stereo || item.convert?.status === 'ready';
  const left = timeLeft(item, retention, now);
  // Gone from the server: only adding it again helps, so that is the one mark it shows.
  const gone = isGone(item);
  const failed = !gone && (item.render?.status === 'failed' || item.render?.status === 'cancelled');
  const unsaved = shelf !== 'posted' && item.render?.status === 'ready' && item.render.kept === false;
  const saved = !!item.render?.kept || shelf === 'posted';
  const KindIcon = item.kind === 'video' ? IndustrialVideoIcon : IndustrialImageIcon;
  // After a reload there is no local file, and without cloud storage no thumbnail:
  // fall back to the result's browser-playable copy.
  const resultUrl = item.render?.result?.preview_url;
  const picture = item.kind === 'image' ? item.url || item.thumb || resultUrl : item.thumb;
  const videoUrl = item.url || resultUrl;
  const pct = Math.round((progress?.progress || 0) * 100);
  const kindWord = item.kind === 'video' ? t('media.video') : t('media.image');
  const whereWord = saved ? t('media.cloud') : t('media.device');

  return (
    <li className={`sx-media-tile sx-${shelf}`}>
      <button type="button" className="sx-media-open" onClick={() => onOpen(item)} aria-label={t('media.open', { name: item.name })} title={item.name}>
        {picture ? (
          <img src={picture} alt="" className={stereo ? `sx-stereo-crop-${stereo}` : undefined} />
        ) : item.kind === 'video' && videoUrl ? (
          <video src={videoUrl} muted playsInline preload="metadata" />
        ) : (
          <KindIcon className="sx-media-placeholder" />
        )}
        {shelf === 'working' ? (
          <span className="sx-media-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={t('media.making', { name: item.name })}>
            <i style={{ width: `${pct}%` }} />
          </span>
        ) : null}
      </button>
      {onCheck ? (
        <input type="checkbox" className="sx-media-check" checked={!!item.checked} onChange={(e) => onCheck(item, e.target.checked)} aria-label={t('media.select', { name: item.name })} />
      ) : null}
      {onDiscard ? (
        <button type="button" className="sx-media-discard" onClick={() => onDiscard(item)} aria-label={t('media.discard', { name: item.name })} title={t('media.discardShort')}>
          <TrashIcon />
        </button>
      ) : null}
      <div className="sx-media-marks">
        {gone ? (
          <span className="sx-media-badge sx-danger" title={t('media.gone')}>
            <Mark label={t('media.gone')}><IndustrialUploadIcon /></Mark>
            <span aria-hidden="true">{t('media.addAgain')}</span>
          </span>
        ) : (
          <span className={`sx-media-badge ${stateTone}`} title={stateLabel}>
            <Mark label={stateLabel}><StateIcon /></Mark>
            {price != null ? <span className="sx-media-price" title={t('media.price')}>{t('media.cr', { count: price })}</span> : null}
            {stateWord ? <span aria-hidden="true">{stateWord}</span> : null}
            {shelf === 'working' ? <span aria-hidden="true">{pct}%</span> : null}
          </span>
        )}
        {failed ? <span className="sx-media-badge sx-danger"><Mark label={t('media.failed')}><AlertIcon /></Mark></span> : null}
        {unsaved ? <span className="sx-media-badge sx-danger"><Mark label={t('media.unsaved')}><AlertIcon /></Mark></span> : null}
        {threeD ? <span className="sx-media-badge sx-accent"><Mark label="3D"><CubeIcon /></Mark></span> : null}
        <span className="sx-media-spacer" />
        <span className="sx-media-chip" title={`${kindWord} · ${whereWord}${left ? ' · ' + formatLeft(left.ms) : ''}`}>
          <Mark label={kindWord}><KindIcon className="sx-media-icon" /></Mark>
          <Mark label={whereWord}>{saved ? <CloudIcon /> : <DeviceIcon />}</Mark>
          {left ? <CountdownRing left={left} /> : null}
        </span>
      </div>
    </li>
  );
}
