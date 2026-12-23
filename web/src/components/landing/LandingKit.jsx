import { useEffect, useId, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client.js';
import { useAuth } from '../../hooks/AuthContext.jsx';
import { SHARE_HEADING, SOCIAL_HEADING } from '../../pages/landingText.js';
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

/* The close of every page: the guides (less the one being read), and one last way to post. */
export function LandingEnd({ page }) {
  return (
    <aside className="sx-ld-end" aria-label="More about ECHO">
      <nav aria-label="Guides">
        {page === 'share' ? null : <Link to="/share-vr180-360-video">{SHARE_HEADING}</Link>}
        {page === 'social' ? null : <Link to="/vr-social-media">{SOCIAL_HEADING}</Link>}
        {page === 'about' ? null : <Link to="/about">About ECHO</Link>}
        <Link to="/pricing">Pricing</Link>
        <Link to="/explore">Explore reels</Link>
      </nav>
      <PostButton />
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

/* The same reel on the three screens people open it on. */
export function OneLink() {
  return (
    <div className="sx-ld-screens">
      <figure>
        <img src={`${ART}/tower-laptop.webp`} alt="The reel on a laptop" width="960" height="600" loading="lazy" />
        <figcaption>Laptop: drag the view</figcaption>
      </figure>
      <figure>
        <img src={`${ART}/tower-phone.webp`} alt="The same reel on a phone" width="420" height="840" loading="lazy" />
        <figcaption>Phone: swipe the view</figcaption>
      </figure>
      <figure>
        <img src={`${ART}/tower-headset.webp`} alt="The same reel in a headset, much wider" width="900" height="840" loading="lazy" />
        <figcaption>Meta Quest: turn your head</figcaption>
      </figure>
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
  if (reel.projection === 'equirect360') return '360°';
  if (reel.projection === 'equirect180') return 'VR180';
  return (reel.stereo_layout || 'mono') === 'mono' ? '' : '3D';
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
  if (!reels.length) return null;
  return (
    <ul className="sx-ld-reels" aria-label="Latest reels">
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
