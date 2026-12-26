import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api/client.js';
import { reelPath } from '../../utils/profileLinks.js';
import { Button } from '../ui/controls.jsx';
import LookWindow from './LookWindow.jsx';

const picture = (scene, kind) => `/assets/landing/watch-${scene.id}-${kind}.webp`;

/* The opening of a watch page: one real frame, as wide as the page, to look around in, and a row of
   places to change it. Frames come from public reels (web/public/assets/landing/LICENSE.md). */
export default function WatchStage({ page }) {
  const [scene, setScene] = useState(page.scenes[0]);
  const [playable, setPlayable] = useState('');
  // The reel can be deleted, and only exists on production: link to it once the server knows it.
  useEffect(() => {
    let alive = true;
    api.get('/api/reels', { codec: 'all', post: scene.reel })
      .then((body) => { if (alive && body?.videos?.length) setPlayable(scene.reel); })
      .catch(() => {});
    return () => { alive = false; };
  }, [scene]);
  const [licence, licenceUrl] = scene.licence || [];
  return (
    <header className="sx-ld-stage">
      <div className="sx-ld-stage-view">
        <LookWindow
          key={scene.id}
          scene={{
            ...scene,
            frame: picture(scene, 'frame'),
            still: picture(scene, 'view'),
            half: page.media === 'vr180',
            credit: <>{scene.credit}{licence ? <>, <a href={licenceUrl}>{licence}</a></> : null}</>,
          }}
        />
        <div className="sx-ld-stage-text">
          <h1>{page.heading}</h1>
          <div>
            <p className="sx-ld-intro">{page.intro}</p>
            {playable === scene.reel ? <Button as={Link} to={reelPath(scene.reel)} variant="primary" size="lg">Play this video</Button> : null}
          </div>
        </div>
      </div>
      <div className="sx-ld-scenes" role="group" aria-label="Places to look around">
        {page.scenes.map((item) => (
          <button key={item.id} type="button" aria-pressed={item === scene} onClick={() => setScene(item)}>
            <img src={picture(item, 'thumb')} alt="" width="480" height="300" />
            <span>{item.name}</span>
          </button>
        ))}
      </div>
    </header>
  );
}
