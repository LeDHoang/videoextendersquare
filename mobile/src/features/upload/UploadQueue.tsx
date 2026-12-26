import { router, usePathname } from 'expo-router';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { useEffect, useRef, useSyncExternalStore } from 'react';

import { useSession } from '@/session';
import { haptic, useToast } from '@/ui';

import { remove, sweep, sweepPieces } from './files';
import { line, watchLine } from './line';
import { lostPick } from './pick';
import { queue, type QueueState } from './queue';
import { shareOf, statusOf } from './status';

export const useUploads = (): QueueState => useSyncExternalStore(queue.subscribe, queue.state, queue.state);
export const useLine = () => useSyncExternalStore(line.subscribe, line.state, line.state);

const share = () => {
  const { posts, sent } = queue.state();
  const all = shareOf(posts.flatMap((post) => post.files).filter((file) => file.phase !== 'ready'), sent);
  return all === null ? null : Math.round(all * 100) / 100;
};
const waiting = () => {
  const { posts, sent } = queue.state();
  return posts.filter((post) => statusOf(post, sent, 'ok').needsPerson).length;
};

/** For the Upload tab: how far the files under way are, from 0 to 1 (null: none), and how many posts wait for the person. */
export function useUploadProgress(): { share: number | null; waiting: number } {
  return { share: useSyncExternalStore(queue.subscribe, share, share), waiting: useSyncExternalStore(queue.subscribe, waiting, waiting) };
}

let swept = false;

async function start(account: string | null) {
  if (!swept) sweepPieces();
  await queue.open(account);
  if (account) {
    const lost = await lostPick(account, undefined);
    if (lost?.files.length) {
      // Another account signed in meanwhile: these are not its files.
      if (queue.state().account !== account) lost.files.forEach((file) => remove(file.uri));
      else if (!lost.post || !queue.addFiles(lost.post, lost.files)) queue.add(lost.files);
    }
  }
  if (swept) return;
  swept = true;
  sweep(await queue.needed());
}

/** Runs the uploads of whoever is signed in. Mount it once, inside the SessionProvider. It draws nothing. */
export function UploadQueue() {
  const { user, status } = useSession();
  const account = user?.id ?? null;
  const toast = useToast();
  useEffect(watchLine, []);

  const known = status !== 'loading';
  useEffect(() => {
    // What a start could not read or sweep, the next one will.
    if (known) start(account).catch(() => {});
  }, [account, known]);

  // The system ends a request soon after the screen locks.
  const { share: sending } = useUploadProgress();
  const isSending = sending !== null;
  useEffect(() => {
    if (!isSending) return;
    activateKeepAwakeAsync('upload').catch(() => {});
    return () => void deactivateKeepAwake('upload').catch(() => {});
  }, [isSending]);

  const { posts } = useUploads();
  const path = usePathname();
  const preparing = useRef<string[]>([]);
  useEffect(() => {
    const done = posts.find((post) => post.live === 'live' && preparing.current.includes(post.key));
    preparing.current = posts.filter((post) => post.live !== 'live').map((post) => post.key);
    if (!done) return;
    haptic('success');
    // Its own page says so itself.
    if (path !== `/upload/${done.key}`) toast(`“${done.form.title.trim()}” is live.`, { label: 'See it', onPress: () => router.push(`/reels/${done.postId}`) });
  }, [posts, toast, path]);

  const making = useRef<string[]>([]);
  useEffect(() => {
    const ended = posts.find(({ key, render }) => making.current.includes(key) && (render?.phase === 'ready' || render?.phase === 'failed'));
    making.current = posts.filter(({ render }) => render?.phase === 'asking' || render?.phase === 'working').map((post) => post.key);
    if (!ended) return;
    const isMade = ended.render!.phase === 'ready';
    haptic(isMade ? 'success' : 'error');
    const page = `/upload/${ended.key}` as const;
    toast(isMade ? 'Your AI version is ready.' : 'Your AI version did not work.', path === page ? undefined : { label: 'See it', onPress: () => router.push(page) });
  }, [posts, toast, path]);

  return null;
}
