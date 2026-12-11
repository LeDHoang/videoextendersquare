// A reel's own address: /reels/<post id>, with any feed scope as the query.
export function reelPath(postId, params) {
  const query = new URLSearchParams(params || {}).toString();
  return '/reels/' + encodeURIComponent(postId) + (query ? '?' + query : '');
}

// The creator feed opens at the post; Reels defaults it to newest first, all codecs.
export function profilePostUrl(post, profileUsername, tab) {
  return reelPath(post.id, tab !== 'saved' ? { author: profileUsername } : null);
}
