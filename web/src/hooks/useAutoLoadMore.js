import { useEffect, useRef, useState } from 'react';

// Loads the next page once the load-more row nears the viewport. The observer is rebuilt per page key, so a
// short page that leaves the row in view still asks for the one after; a failed load keeps the key, so it
// waits for the button instead of retrying in a loop. Without IntersectionObserver the button is the only way.
export default function useAutoLoadMore(pageKey, onLoad) {
  // A callback ref: the row can mount a render after the page key changes (the grid fills in an effect).
  const [el, setEl] = useState(null);
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  useEffect(() => {
    if (pageKey == null || !el || typeof IntersectionObserver !== 'function') return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onLoadRef.current();
      },
      { rootMargin: '800px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [pageKey, el]);
  return setEl;
}
