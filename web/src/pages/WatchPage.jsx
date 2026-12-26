import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client.js';
import { LandingEnd, LandingHead, LandingRow, ReelCards } from '../components/landing/LandingKit.jsx';
import { Button } from '../components/ui/controls.jsx';
import WATCH from '../content/watch.json';
import useMoreReels from '../hooks/useMoreReels.js';

const PAGE_SIZE = 48;

/* All public videos of one format. The server sends the same copy to crawlers (server/seo/pages.py _watch). */
export default function WatchPage({ path }) {
  const page = WATCH[path];
  const other = Object.keys(WATCH).find((key) => key !== path);
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const fetchPage = (cursor) => api.get('/api/reels', { codec: 'all', media: page.media, limit: PAGE_SIZE, ...(cursor ? { cursor } : {}) });
  const load = () => {
    let alive = true;
    setData(null);
    setFailed(false);
    fetchPage().then((body) => { if (alive) setData(body); }).catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  };
  useEffect(load, [path]); // eslint-disable-line react-hooks/exhaustive-deps
  const { loadingMore, loadMore, moreRef } = useMoreReels(data, setData, true, fetchPage);
  const reels = (data?.videos || []).filter((reel) => reel.post_id && reel.poster_url);
  return (
    <article className="sx-ld">
      <LandingHead title={page.heading} intro={page.intro}>
        <div className="sx-ld-actions">
          <Button as={Link} to={other} size="lg">{WATCH[other].heading}</Button>
        </div>
      </LandingHead>
      <div className="sx-ld-watch" aria-busy={!data && !failed}>
        {reels.length ? <ReelCards reels={reels} label={page.heading} /> : null}
        {failed ? <p>The videos did not load. <button type="button" className="sx-btn" onClick={load}>Try again</button></p> : null}
        {data?.next_cursor ? (
          <div className="sx-ld-more" ref={moreRef}>
            <Button onClick={loadMore} disabled={loadingMore}>{loadingMore ? 'Loading' : 'More videos'}</Button>
          </div>
        ) : null}
      </div>
      {page.sections.map(([title, paragraphs]) => <LandingRow key={title} title={title} paragraphs={paragraphs} />)}
      <LandingEnd page={path} />
    </article>
  );
}
