import { useRef, useState } from 'react';
import useAutoLoadMore from './useAutoLoadMore.js';

// The later pages of a tag or place feed. `data` is the feed's reply ({ videos, next_cursor, … }) and
// `fetchPage(cursor)` asks for one more page of it. Returns the load-more row's ref, handler and state.
export default function useMoreReels(data, setData, visible, fetchPage) {
  const [loadingMore, setLoadingMore] = useState(false);
  const fetchingRef = useRef(null);

  const loadMore = async () => {
    const cursor = data?.next_cursor;
    if (!cursor || fetchingRef.current === cursor) return;
    fetchingRef.current = cursor;
    setLoadingMore(true);
    try {
      const next = await fetchPage(cursor);
      setData((current) => {
        if (current?.next_cursor !== cursor) return current;
        const seen = new Set(current.videos.map((video) => video.path));
        return {
          ...current,
          next_cursor: next.next_cursor,
          videos: [...current.videos, ...(next.videos || []).filter((video) => !seen.has(video.path))],
        };
      });
    } catch {
      /* Keep the loaded reels; LOAD MORE REELS stays to retry. */
    } finally {
      if (fetchingRef.current === cursor) fetchingRef.current = null;
      setLoadingMore(false);
    }
  };

  const moreRef = useAutoLoadMore(visible ? data?.next_cursor ?? null : null, loadMore);
  return { loadingMore, loadMore, moreRef };
}
