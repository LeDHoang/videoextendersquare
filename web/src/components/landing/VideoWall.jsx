import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { formatDuration, stereoCropClass, stereoLayout } from '../../utils/mediaFormat.js';
import { reelPath } from '../../utils/profileLinks.js';

const HOVER_MS = 150; // a pointer that only passes over a tile loads nothing

/** Tiles come in tens: one large on the left with four small, then two small, a large on the right, two small. */
export function isLarge(index, count, more) {
  const inTen = index % 10;
  const start = inTen === 0 ? index : inTen === 7 ? index - 2 : -1;
  return start >= 0 && (more || count - start >= 5);
}

/* One video. Under a mouse it plays, and moving the mouse across it turns the view all the way round. */
function Tile({ reel, large }) {
  const [playing, setPlaying] = useState(false);
  const [ready, setReady] = useState(false);
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const start = (event) => {
    if (event.pointerType !== 'mouse' || !reel.preview_url) return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    timer.current = setTimeout(() => setPlaying(true), HOVER_MS);
  };
  const look = (event) => {
    if (event.pointerType !== 'mouse') return;
    const box = event.currentTarget.getBoundingClientRect();
    event.currentTarget.style.setProperty('--look', `${((event.clientX - box.left) / box.width) * 100}%`);
  };
  const stop = (event) => {
    clearTimeout(timer.current);
    setPlaying(false);
    setReady(false);
    event.currentTarget.style.removeProperty('--look');
  };
  const length = formatDuration(reel.duration_ms);
  return (
    <li className={large ? 'is-large' : undefined}>
      <Link to={reelPath(reel.post_id)} onPointerEnter={start} onPointerMove={look} onPointerLeave={stop}>
        <span className="sx-ld-tile">
          <img src={reel.poster_url} alt="" className={stereoCropClass(reel)} loading="lazy" />
          {playing ? (
            <video
              src={reel.preview_url}
              className={`${stereoCropClass(reel)}${ready ? ' is-ready' : ''}`}
              onPlaying={() => setReady(true)}
              autoPlay
              muted
              loop
              playsInline
              aria-hidden="true"
            />
          ) : null}
          {stereoLayout(reel) !== 'mono' ? <span className="sx-ld-format">3D</span> : null}
          {length ? <span className="sx-ld-length">{length}</span> : null}
        </span>
        <b>{reel.title || 'A reel'}</b>
        {reel.creator?.username ? <span>@{reel.creator.username}</span> : null}
      </Link>
    </li>
  );
}

export default function VideoWall({ reels, more, label }) {
  return (
    <ul className="sx-ld-wall" aria-label={label}>
      {reels.map((reel, index) => <Tile key={reel.post_id} reel={reel} large={isLarge(index, reels.length, more)} />)}
    </ul>
  );
}
