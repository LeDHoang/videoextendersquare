// The player can start more than once in a window. An older copy kept by a long-lived one
// lacks turnCommentsOff: replace it.
window.ReelsFeedState = (window.ReelsFeedState && window.ReelsFeedState.turnCommentsOff && window.ReelsFeedState) || (function () {
  'use strict';

  function capture(state) {
    const source = state || {};
    return {
      videoData: Array.isArray(source.videoData) ? source.videoData.slice() : [],
      idx: Math.max(0, Number(source.idx) || 0),
      feedParams: { ...(source.feedParams || {}) },
      feedCursor: source.feedCursor || null,
      feedHasMore: !!source.feedHasMore,
      isAutoNext: !!source.isAutoNext,
      isMuted: !!source.isMuted,
      currentTime: Math.max(0, Number(source.currentTime) || 0),
      wasPlaying: !!source.wasPlaying,
    };
  }

  function locationParams(current, locationRow) {
    const params = current || {};
    return {
      surface: 'for_you',
      codec: params.codec || 'hevc',
      tunnel: params.tunnel || '',
      media: params.media || '',
      sort: 'recent_trending',
      window_days: 7,
      location: locationRow && locationRow.slug ? String(locationRow.slug) : '',
      limit: params.limit || 12,
    };
  }

  function fromPage(page, params, locationRow) {
    const payload = page || {};
    const items = Array.isArray(payload.items) ? payload.items.slice() : [];
    const cursor = payload.next_cursor || null;
    return {
      videoData: items,
      idx: 0,
      feedParams: { ...(params || {}), ...(payload.feed_params || {}) },
      feedCursor: cursor,
      feedHasMore: !!payload.has_more && !!cursor,
      activeLocationFeed: locationRow && locationRow.slug
        ? { slug: String(locationRow.slug), name: String(locationRow.name || locationRow.slug) }
        : null,
    };
  }

  function restore(snapshot) {
    if (!snapshot) return null;
    return capture(snapshot);
  }

  function nextGeneration(current) {
    return (Number(current) || 0) + 1;
  }

  function isCurrent(expected, current) {
    return Number(expected) === Number(current);
  }

  function commentsPath(item, params) {
    return '/api/posts/' + encodeURIComponent(item.post_id) + '/comments' + (params || '');
  }

  // The creator turned comments off: the server lists none until they are on again.
  function turnCommentsOff(item) {
    item.comments_enabled = false;
    item.comments = [];
    item.comments_next_cursor = null;
    item.comments_count = 0;
    return item;
  }

  // Puts a page (oldest first) after the comments already loaded and before the ones posted
  // since. While pages are missing the server's count stands; after the last the list is the count.
  function addCommentPage(item, page) {
    if (page && page.comments_enabled === false) return turnCommentsOff(item);
    if (page && page.comments_enabled) item.comments_enabled = true;
    const fetched = page && Array.isArray(page.comments) ? page.comments : [];
    const ids = new Set(fetched.map((comment) => comment && comment.id));
    const kept = (item.comments || []).filter((comment) => comment && !ids.has(comment.id));
    const first = fetched[0] && fetched[0].created_at;
    const posted = kept.filter((comment) => item.comments_next_cursor ? comment.created_at > first : true);
    item.comments = kept.filter((comment) => !posted.includes(comment)).concat(fetched, posted);
    item.comments_next_cursor = (page && page.next_cursor) || null;
    if (!item.comments_next_cursor) item.comments_count = item.comments.length;
    return item;
  }

  // Paged /api/reels rows carry comments_count, not comments: the first page is fetched once,
  // when the reel is viewed. A failed fetch marks the row (comments_failed) and is not retried
  // until the mark is cleared; a comment posted meanwhile is kept.
  const commentLoads = new WeakMap();
  function loadComments(item, request) {
    if (!item || item.comments !== undefined || item.comments_failed || !item.post_id) return null;
    if (!commentLoads.has(item)) {
      commentLoads.set(item, Promise.resolve()
        .then(() => request(commentsPath(item)))
        .then((page) => addCommentPage(item, page), () => {
          item.comments_failed = true;
          commentLoads.delete(item);
          return null;
        }));
    }
    return commentLoads.get(item);
  }

  // The next page of a long list; null when there is none. Rejects when the request fails,
  // and the same page can then be asked for again.
  const morePages = new WeakMap();
  function loadMoreComments(item, request, limit) {
    if (!item || !item.comments_next_cursor || !item.post_id) return null;
    if (!morePages.has(item)) {
      const params = '?cursor=' + encodeURIComponent(item.comments_next_cursor) + (limit ? '&limit=' + limit : '');
      morePages.set(item, Promise.resolve()
        .then(() => request(commentsPath(item, params)))
        .then((page) => addCommentPage(item, page))
        .finally(() => morePages.delete(item)));
    }
    return morePages.get(item);
  }

  // For the headset, whose panel has no load-more key and reads the list on every frame:
  // up to five long pages, started once per reel, whether or not they arrive.
  const restLoads = new WeakSet();
  function loadRestOfComments(item, request) {
    if (!item || !item.comments_next_cursor || restLoads.has(item)) return null;
    restLoads.add(item);
    return (async () => {
      for (let page = 0; page < 5 && item.comments_next_cursor; page += 1) {
        await loadMoreComments(item, request, 100);
      }
    })().catch(() => {});
  }

  // Asks for pages until one adds a reel not already queued, or the feed ends. A page can
  // add none: a cursor whose session expired restarts the feed, so its first page repeats
  // reels already queued. Gives up after maxPages, so a bad feed cannot loop.
  async function fetchNewItems(request, cursor, seenKeys, maxPages) {
    const additions = [];
    let next = cursor || null;
    let hasMore = !!next;
    for (let page = 0; page < (maxPages || 3) && hasMore && !additions.length; page += 1) {
      const body = (await request(next)) || {};
      (Array.isArray(body.items) ? body.items : []).forEach((item) => {
        const key = item && (item.post_id || item.path);
        if (!key || seenKeys.has(key)) return;
        seenKeys.add(key);
        additions.push(item);
      });
      next = body.next_cursor || null;
      hasMore = !!body.has_more && !!next;
    }
    return { additions, cursor: next, hasMore };
  }

  return { capture, locationParams, fromPage, restore, nextGeneration, isCurrent, loadComments, loadMoreComments, loadRestOfComments, turnCommentsOff, fetchNewItems };
})();
