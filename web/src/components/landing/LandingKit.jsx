import { useEffect, useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client.js';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { SHARE_HEADING } from '../../pages/landingText.js';
import { stereoCropClass } from '../../utils/mediaFormat.js';
import { reelPath } from '../../utils/profileLinks.js';
import { Button } from '../ui/controls.jsx';

/* Building blocks of the home, About and search landing pages. Styles: "Landing pages" in global.css. */

const ART = '/assets/landing';
const REELS_SHOWN = 6;

const D_SAV360 = (
  <>
    <a href="https://zenodo.org/records/19052701">D-SAV360</a>, University of Zaragoza,{' '}
    <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>
  </>
);

/* 360° stills made from two public reels on ECHO (web/public/assets/landing/LICENSE.md). */
export const TOWER = {
  frame: `${ART}/tower-360.webp`, still: `${ART}/tower-view.webp`, yaw: 88, pitch: 7, fov: 65,
  alt: 'A road through a green mountain valley, next to a round stone tower', credit: <>Video: {D_SAV360}</>,
};
export const ROCKET = {
  frame: `${ART}/rocket-360.webp`, still: `${ART}/rocket-view.webp`, yaw: -22, pitch: 8, fov: 60,
  alt: 'On a rocket test stand in Mississippi, next to an orange rocket stage', credit: 'Video: NASA',
};

export function LandingHead({ title, intro, children }) {
  return (
    <header className="sx-ld-head">
      <h1>{title}</h1>
      <div>
        <p className="sx-ld-intro">{intro}</p>
        {children}
      </div>
    </header>
  );
}

function PostButton() {
  const { user } = useAuth();
  return <Button as={Link} to={user ? '/upload' : '/signup?next=%2Fupload'} variant="primary" size="lg">Post your video</Button>;
}

/* The two ways on from every landing page: post, or watch first. */
export function LandingActions() {
  return (
    <div className="sx-ld-actions">
      <PostButton />
      <Button as={Link} to="/reels" size="lg">Watch reels</Button>
    </div>
  );
}

/* A heading on the left, its text on the right, then an optional picture across the page. */
export function LandingRow({ title, paragraphs = [], children }) {
  const id = useId();
  return (
    <section className="sx-ld-row" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      <div className="sx-ld-text">{paragraphs.map((text) => <p key={text}>{text}</p>)}</div>
      {children}
    </section>
  );
}

export function LandingFaq({ faq }) {
  const id = useId();
  return (
    <section className="sx-ld-row" aria-labelledby={id}>
      <h2 id={id}>Questions</h2>
      <dl className="sx-ld-faq">
        {faq.map(([question, answer]) => (
          <div key={question}>
            <dt>{question}</dt>
            <dd>{answer}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

const GUIDES = [
  ['share', '/share-vr180-360-video', SHARE_HEADING, 'Which files work, and how to post one.'],
  ['social', '/vr-social-media', 'VR social media', 'What it is, and what you can do here.'],
  ['about', '/about', 'About ECHO', 'What the app does, and for whom.'],
  ['/vr180-videos', '/vr180-videos', 'VR180 videos', 'Watch them all, in a browser or in VR.'],
  ['/360-videos', '/360-videos', '360° videos', 'Beaches, rockets, storms and more.'],
  ['guides', '/guides', 'Guides', 'Smaller files, and videos that look flat.'],
  ['pricing', '/pricing', 'Pricing', 'Posting is free. The AI tools cost credits.'],
  ['explore', '/explore', 'Explore reels', 'Find reels by place and by tag.'],
];

/* The close of every page: one last way to post, then the guides (less the one being read). */
export function LandingEnd({ page }) {
  return (
    <aside className="sx-ld-end" aria-label="More about ECHO">
      <div className="sx-ld-close">
        <div>
          <h2>Post your first VR180 or 360° video</h2>
          <p>It is free. You get one link that opens on a phone, a laptop or a Meta Quest.</p>
          <PostButton />
        </div>
        <img src={`${ART}/maze-view.webp`} alt="Curving white walls of an outdoor maze under a blue sky" width="1200" height="800" loading="lazy" />
      </div>
      <p className="sx-ld-credit">Picture: {D_SAV360}</p>
      <nav className="sx-ld-guides" aria-label="Guides">
        {GUIDES.filter(([key]) => key !== page).map(([key, to, title, text]) => (
          <Link key={key} to={to}><b>{title}</b><span>{text}</span></Link>
        ))}
      </nav>
    </aside>
  );
}

/* What a 360° file holds, and the part of it people see at one time. */
export function FrameToView() {
  return (
    <div className="sx-ld-frame">
      <figure>
        <img src={`${ART}/tower-frame.webp`} alt="A whole 360° frame, stretched flat, with one part outlined in red" width="1280" height="640" loading="lazy" />
        <figcaption>What your camera saves</figcaption>
      </figure>
      <figure>
        <img src={`${ART}/tower-square.webp`} alt="The outlined part as a normal picture: a round stone tower with a wooden door" width="800" height="800" loading="lazy" />
        <figcaption>What people see</figcaption>
      </figure>
      <p className="sx-ld-credit">Video: {D_SAV360}</p>
    </div>
  );
}

const SCREENS = [
  ['laptop', 1120, 700, 'Laptop', 'Drag the view', 'A reel on a laptop: the pointer drags the view from a stone tower to the mountains'],
  ['phone', 420, 840, 'Phone', 'Swipe the view', 'The same reel on a phone: a finger swipes the view around'],
  ['headset', 960, 620, 'Meta Quest', 'Turn your head', 'The same reel in a headset: the view turns with the head, and is much wider'],
];

/* The same reel on the three screens people open it on, as silent loops of looking around in each. */
export function OneLink() {
  const rowRef = useRef(null);
  const [playing, setPlaying] = useState(() => !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const clips = [...rowRef.current.querySelectorAll('video')];
    // Loads the clips only when they are on screen, and rests them when they are not.
    const watcher = window.IntersectionObserver && new IntersectionObserver(([entry]) => {
      for (const clip of clips) {
        if (!playing || !entry.isIntersecting) clip.pause();
        // A phone in low power mode refuses to autoplay: the button then says "Play".
        else clip.play().catch((error) => { if (error.name === 'NotAllowedError') setPlaying(false); });
      }
    });
    watcher?.observe(rowRef.current);
    return () => watcher?.disconnect();
  }, [playing]);
  return (
    <div className="sx-ld-screens" ref={rowRef}>
      {/* The headset's outline, with room for the nose. */}
      <svg width="0" height="0" aria-hidden="true">
        <clipPath id="sx-ld-visor" clipPathUnits="objectBoundingBox">
          <path d="M.13 0H.87C.96 0 1 .08 1 .24V.68C1 .9 .95 1 .86 1H.67C.61 1 .59 .94 .57 .89 .55 .84 .53 .82 .5 .82S.45 .84 .43 .89C.41 .94 .39 1 .33 1H.14C.05 1 0 .9 0 .68V.24C0 .08 .04 0 .13 0Z" />
        </clipPath>
      </svg>
      {SCREENS.map(([name, width, height, title, how, label]) => (
        <figure key={name}>
          <div className={`sx-ld-device is-${name}`}>
            <span>
              <video src={`${ART}/tower-${name}.mp4`} poster={`${ART}/tower-${name}.webp`} width={width} height={height} aria-label={label} preload="none" muted loop playsInline />
            </span>
          </div>
          <figcaption><b>{title}</b>{how}</figcaption>
        </figure>
      ))}
      <p className="sx-ld-credit">
        <button type="button" onClick={() => setPlaying(!playing)}>{playing ? 'Pause' : 'Play'}</button>
        Video: {D_SAV360}
      </p>
    </div>
  );
}

const FILES = [
  ['frame-360', 1200, 600, 'A 360° 2D frame: one wide, stretched picture'],
  ['frame-360-tb', 900, 900, 'A 360° 3D frame: two wide pictures, one above the other'],
  ['frame-180-sbs', 1200, 600, 'A VR180 3D frame: two square pictures next to each other'],
];

/* One real frame of each common VR file, with the text that says which view to pick. */
export function FileGuide({ captions }) {
  return (
    <div className="sx-ld-files">
      {FILES.map(([name, width, height, alt], index) => (
        <figure key={name}>
          <img src={`${ART}/${name}.webp`} alt={alt} width={width} height={height} loading="lazy" />
          <figcaption>{captions[index]}</figcaption>
        </figure>
      ))}
      <p className="sx-ld-credit">
        Videos: NASA; {D_SAV360}
      </p>
    </div>
  );
}

function reelFormat(reel) {
  const view = { equirect360: '360°', equirect180: 'VR180' }[reel.projection] || '';
  const depth = (reel.stereo_layout || 'mono') === 'mono' ? '' : '3D';
  return [view, depth].filter(Boolean).join(' ');
}

/* Reels as posters with their name and maker. */
export function ReelCards({ reels, label }) {
  return (
    <ul className="sx-ld-reels" aria-label={label}>
      {reels.map((reel) => (
        <li key={reel.post_id}>
          <Link to={reelPath(reel.post_id)}>
            <span className={'sx-ld-poster' + (reel.projection?.startsWith('equirect') ? ' is-wide' : '')}>
              <img src={reel.poster_url} alt="" className={stereoCropClass(reel)} loading="lazy" />
              {reelFormat(reel) ? <span className="sx-ld-format">{reelFormat(reel)}</span> : null}
            </span>
            <b>{reel.title || 'A reel'}</b>
            {reel.creator?.username ? <span>@{reel.creator.username}</span> : null}
          </Link>
        </li>
      ))}
    </ul>
  );
}

/* The newest public reels. The page reads fine without them, so a failed request shows nothing. */
export function LatestReels() {
  const [reels, setReels] = useState([]);
  useEffect(() => {
    let alive = true;
    api.get('/api/reels', { codec: 'all', limit: 24 })
      .then((body) => {
        if (alive) setReels((body?.videos || []).filter((reel) => reel.post_id && reel.poster_url).slice(0, REELS_SHOWN));
      })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  return reels.length ? <ReelCards reels={reels} label="Latest reels" /> : null;
}
