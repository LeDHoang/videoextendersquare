import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { LandingEnd, LandingRow } from '../components/landing/LandingKit.jsx';
import VideoWall from '../components/landing/VideoWall.jsx';
import WatchStage from '../components/landing/WatchStage.jsx';
import { Button } from '../components/ui/controls.jsx';
import WATCH from '../content/watch.json';
import useMoreReels from '../hooks/useMoreReels.js';

const PAGE_SIZE = 48;

/* All public videos of one format. The server sends the same copy to crawlers (server/seo/pages.py _watch). */
export default function WatchPage({ path }) {
  const page = WATCH[path];
  const [topic, setTopic] = useState('');
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const fetchPage = (cursor) => api.get('/api/reels', { codec: 'all', media: page.media, limit: PAGE_SIZE, ...(topic ? { tag: topic } : {}), ...(cursor ? { cursor } : {}) });
  const load = () => {
    let alive = true;
    setData(null);
    setFailed(false);
    fetchPage().then((body) => { if (alive) setData(body); }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  };
  useEffect(load, [path, topic]); // eslint-disable-line react-hooks/exhaustive-deps
  const { loadingMore, loadMore, moreRef } = useMoreReels(data, setData, true, fetchPage);
  const reels = (data?.videos || []).filter((reel) => reel.post_id && reel.poster_url);
  return (
    <article className="sx-ld">
      <WatchStage page={page} />
      <section className="sx-ld-watch" aria-labelledby="sx-ld-wall" aria-busy={!data && !failed}>
        <div className="sx-ld-wall-head">
          <h2 id="sx-ld-wall">{page.wall}</h2>
          {page.topics ? (
            <div className="sx-ld-topics" role="group" aria-label="Topics">
              {[['All', ''], ...page.topics].map(([name, tag]) => (
                <button key={name} type="button" aria-pressed={tag === topic} onClick={() => setTopic(tag)}>{name}</button>
              ))}
            </div>
          ) : null}
        </div>
        {reels.length ? <VideoWall reels={reels} more={Boolean(data.next_cursor)} label={page.heading} /> : null}
        {data && !reels.length ? <p>No videos here yet.</p> : null}
        {failed ? <p>The videos did not load. <button type="button" className="sx-btn" onClick={load}>Try again</button></p> : null}
        {data?.next_cursor ? (
          <div className="sx-ld-more" ref={moreRef}>
            <Button onClick={loadMore} disabled={loadingMore}>{loadingMore ? 'Loading' : 'More videos'}</Button>
          </div>
        ) : null}
      </section>
      {page.sections.map(([title, paragraphs]) => <LandingRow key={title} title={title} paragraphs={paragraphs} />)}
      <LandingEnd page={path} />
    </article>
  );
}
