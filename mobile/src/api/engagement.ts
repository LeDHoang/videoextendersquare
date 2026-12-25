import { useMutation, type Query } from '@tanstack/react-query';

import { api } from '@/api/client';
import { queryClient, writeCached } from '@/api/query';
import type { FeedPage, FollowResult } from '@/api/types';

// Likes, saves, follows, blocks and reports. A change shows at once in every cached copy of the post,
// pack, comment or user, in whatever list it sits, and is taken back when the server refuses it.

type Node = Record<string, unknown>;
type Target = 'post' | 'pack' | 'comment';
type FeedPages = { pages: FeedPage[] };
type Toggle = {
  id: string;
  /** The state to reach, not "flip it": a double tap can only like. */
  on: boolean;
  /** `reel.recommendation.impression_id`, when the reel came from the feed. */
  impressionId?: string;
};

const FEED = '/api/reels/feed';
const PATHS: Record<Target, string> = { post: '/api/posts/', pack: '/api/packs/', comment: '/api/comments/' };

/** `useLike().mutate({ id: reel.post_id, on: true })`; `useLike('pack')` and `useLike('comment')` for the others. */
export function useLike(target: Target = 'post') {
  return useToggle(target, 'like', 'liked_by_me', 'likes', 'liked');
}

export function useSave(target: 'post' | 'pack' = 'post') {
  return useToggle(target, 'save', 'saved_by_me', 'saves', 'saved');
}

function useToggle(target: Target, action: 'like' | 'save', flag: string, count: string, state: string) {
  const set = (id: string, on: boolean, total?: number) =>
    edit((node) => {
      if (!isTarget(node, target, id) || (node[flag] === on && (total ?? node[count]) === node[count])) return node;
      const next = node[flag] === on ? Number(node[count]) : Number(node[count]) + (on ? 1 : -1);
      const viewer = node.viewer_state ? { viewer_state: { ...(node.viewer_state as Node), [state]: on } } : {};
      return { ...node, [flag]: on, [count]: Math.max(0, total ?? next), ...viewer };
    });
  return useMutation({
    scope: SCOPE,
    mutationFn: ({ id, on, impressionId }: Toggle) =>
      write<Record<string, number>>(on, `${PATHS[target]}${encodeURIComponent(id)}/${action}`, impressionId),
    onMutate: ({ id, on }) => {
      set(id, on);
      return takeTurn(`${action} ${id}`);
    },
    onSuccess: (answer, { id, on }, isLatest) => {
      if (isLatest()) set(id, on, answer[count]);
      if (action === 'save') stale('/api/users/me/');
    },
    onError: (_error, { id, on }, isLatest) => {
      if (isLatest?.()) set(id, !on);
    },
  });
}

type FollowChange = { username: string; on: boolean; impressionId?: string };

export function useFollow() {
  const set = (username: string, on: boolean, total?: number) =>
    edit((node) => {
      if (node.username === username && 'is_following' in node) {
        const step = node.is_following === on ? 0 : on ? 1 : -1;
        return { ...node, is_following: on, follower_count: Math.max(0, total ?? Number(node.follower_count) + step) };
      }
      const viewer = node.viewer_state as Node | undefined;
      if (viewer && 'following_creator' in viewer && (node.creator as Node | null)?.username === username) {
        return { ...node, viewer_state: { ...viewer, following_creator: on } };
      }
      return node;
    });
  return useMutation({
    scope: SCOPE,
    mutationFn: ({ username, on, impressionId }: FollowChange) =>
      write<FollowResult>(on, `/api/users/${encodeURIComponent(username)}/follow`, impressionId),
    onMutate: ({ username, on }) => {
      set(username, on);
      return takeTurn(`follow ${username}`);
    },
    onSuccess: (answer, { username, on }, isLatest) => {
      if (isLatest()) set(username, on, answer.follower_count);
      stale('/api/users/');
      // The feed that said "Follow someone" has something to show now. One that has reels does not jump.
      if (on) void queryClient.resetQueries({ predicate: isEmptyFollowing });
    },
    onError: (_error, { username, on }, isLatest) => {
      if (isLatest?.()) set(username, !on);
    },
  });
}

/** Blocking takes everything that person made out of the cached lists at once, as the app stores ask. */
export function useBlock() {
  return useMutation({
    scope: SCOPE,
    mutationFn: ({ username, on }: { username: string; on: boolean }) =>
      write<{ blocked: boolean; username: string }>(on, `/api/users/${encodeURIComponent(username)}/block`),
    onMutate: ({ username, on }) =>
      on
        ? edit((node) => (madeBy(node, username) ? GONE : node))
        : edit((node) => (node.username === username ? GONE : node), '/api/users/me/blocked'),
    onSuccess: (_answer, { on }) => {
      stale('/api/');
      // Unblocked, their things come back, also on the screen that shows now.
      if (!on) reloadShown();
    },
    onError: (_error, _change, undo) => undo?.(),
  });
}

/**
 * Changes a post, pack or comment in every cached answer, or with `null` takes it out of every cached list: after an
 * edit, a deletion or a report, so no list has to load again. A screen that shows the one post keeps it.
 */
export function patchCached(target: Target, id: string, change: object | null): void {
  edit((node) => {
    // The row of a pack goes with its post.
    if (!change && target === 'post' && 'position' in node && (node.post as Node | null)?.post_id === id) return GONE;
    if (!isTarget(node, target, id)) return node;
    return change ? { ...node, ...change } : GONE;
  });
}

export type Report = {
  target_type: 'user' | 'post' | 'pack' | 'comment' | 'message';
  target_id: string;
  reason:
    | 'child_safety'
    | 'intimate_image'
    | 'illegal'
    | 'spam'
    | 'harassment'
    | 'hate'
    | 'sexual'
    | 'violence'
    | 'impersonation'
    | 'privacy'
    | 'other';
  /** At most 500 characters. */
  details?: string;
};

export function useReport() {
  return useMutation({
    mutationFn: (report: Report) => api.post<{ report: { id: string }; duplicate: boolean }>('/api/reports', report),
  });
}

// One write after the other: like and unlike in quick succession must reach the server in that order.
const SCOPE = { id: 'engagement' };

function write<T>(on: boolean, path: string, impressionId?: string): Promise<T> {
  const headers = impressionId ? { 'X-Recommendation-Impression-Id': impressionId } : undefined;
  return on ? api.put<T>(path, undefined, { headers }) : api.delete<T>(path, undefined, { headers });
}

const turns = new Map<string, number>();

/** Only the last change to a thing may write its result: an earlier answer would undo what the user did since. */
function takeTurn(key: string): () => boolean {
  const mine = (turns.get(key) ?? 0) + 1;
  turns.set(key, mine);
  return () => turns.get(key) === mine;
}

/** Refetches what starts with `path` when it is next shown. What is on screen stays: a feed must not jump. */
/** Asks again for what is on screen and out of date. Only the reels do not jump. */
function reloadShown() {
  void queryClient.refetchQueries({ type: 'active', predicate: ({ queryKey, state }) => state.isInvalidated && queryKey[0] !== FEED });
}

/** After a change of how a post plays: its files and shape are others now, in every answer that holds it. */
export function reloadMedia(): void {
  stale('/api/');
  // A feed never loads again by itself.
  queryClient.removeQueries({ queryKey: [FEED], type: 'inactive' });
  reloadShown();
}

function stale(path: string) {
  void queryClient.invalidateQueries({ predicate: (query) => String(query.queryKey[0]).startsWith(path), refetchType: 'none' });
}

function isEmptyFollowing({ queryKey: [path, scope], state: { data } }: Query): boolean {
  return path === FEED && (scope as Node).surface === 'following' && !(data as FeedPages | undefined)?.pages.some((page) => page.items.length);
}

function isTarget(node: Node, target: Target, id: string): boolean {
  // Comments and messages carry a post_id too. Only a post and a pack have a viewer_state.
  if (target === 'comment') return node.id === id && 'liked_by_me' in node && !('viewer_state' in node);
  return node[target === 'post' ? 'post_id' : 'id'] === id && 'viewer_state' in node;
}

function madeBy(node: Node, username: string): boolean {
  return (
    (node.creator as Node | null | undefined)?.username === username ||
    ('is_following' in node && node.username === username) ||
    ('author_id' in node && node.author_name === username)
  );
}

const GONE = Symbol('gone');
type Change = (node: Node) => Node | typeof GONE;

/** Changes the cached answers, all of them or those whose key starts with `path`. Returns the way back. */
function edit(change: Change, path = ''): () => void {
  const undo: (() => void)[] = [];
  for (const query of queryClient.getQueryCache().getAll()) {
    const old = query.state.data;
    const data = String(query.queryKey[0]).startsWith(path) ? walk(old, change) : old;
    if (data === old || data === GONE) continue;
    const changed = writeCached(query, data);
    undo.push(() => {
      if (query.state.data === changed) writeCached(query, old);
      else query.invalidate();
    });
  }
  return () => undo.forEach((step) => step());
}

/** Applies `change` to every object, innermost first. Untouched parts keep their identity, so only changed rows render. */
function walk(value: unknown, change: Change): unknown {
  if (Array.isArray(value)) {
    const next = value.map((item) => walk(item, change));
    return next.some((item, index) => item !== value[index]) ? next.filter((item) => item !== GONE) : value;
  }
  if (value === null || typeof value !== 'object') return value;
  let node = value as Node;
  for (const [key, child] of Object.entries(node)) {
    const next = walk(child, change);
    // Only list entries go away: a screen that shows one post or profile keeps it until it is left.
    if (next !== child && next !== GONE) node = { ...node, [key]: next };
  }
  return change(node);
}
