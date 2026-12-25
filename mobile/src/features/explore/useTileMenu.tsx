import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useState, type ReactElement } from 'react';

import { api } from '@/api/client';
import { patchCached, useSave } from '@/api/engagement';
import type { GridItem } from '@/features/explore/feedItems';
import { ShareSheet } from '@/features/share';
import { PostEditSheet } from '@/features/profile/PostEditSheet';
import { useRequireSignIn } from '@/session';
import { ConfirmDialog, Menu, ReportSheet, errorText, useToast, type MenuItem } from '@/ui';

/** What a long press on a tile offers. Render `menu` once, outside the list. */
export function useTileMenu(hideCreator = false): { openMenu: (item: GridItem) => void; menu: ReactElement | null } {
  const router = useRouter();
  const toast = useToast();
  const client = useQueryClient();
  const requireSignIn = useRequireSignIn();
  const [item, setItem] = useState<GridItem | null>(null);
  const [shown, setShown] = useState<'menu' | 'share' | 'edit' | 'delete' | 'report' | null>(null);
  const savePost = useSave();
  const savePack = useSave('pack');
  const close = () => setShown(null);

  const openMenu = (next: GridItem) => {
    setItem(next);
    setShown('menu');
  };
  if (!item) return { openMenu, menu: null };

  const isPack = item.kind === 'pack';
  const thing = isPack ? item.pack : item.post;
  const id = isPack ? item.pack.id : item.post.post_id;
  const title = thing.title || 'Untitled';
  const { username } = thing.creator;
  const isMine = thing.viewer_state.can_edit;
  const isSaved = thing.viewer_state.saved;
  const toggleSave = () => {
    if (!requireSignIn()) return;
    const change = { id, on: !isSaved };
    (isPack ? savePack : savePost).mutate(change, {
      onSuccess: () => toast(isSaved ? 'Removed from Saved.' : 'Saved.'),
      onError: (error) => toast(errorText(error)),
    });
  };
  const remove = async () => {
    await api.delete(`/api/posts/${encodeURIComponent(id)}`);
    patchCached('post', id, null);
    // The number of posts on the profile.
    void client.invalidateQueries({ queryKey: [`/api/users/${encodeURIComponent(username.toLowerCase())}`] });
    toast('Deleted.');
  };

  const items: MenuItem[] = [
    { label: isSaved ? 'Remove from Saved' : 'Save', icon: 'save', onPress: toggleSave },
  ];
  if (!isPack || item.pack.status !== 'draft') items.push({ label: 'Share', icon: 'share', onPress: () => setShown('share') });
  if (!hideCreator) items.push({ label: `Go to @${username}`, icon: 'profile', onPress: () => router.push({ pathname: '/profile/[username]', params: { username } }) });
  if (isMine && isPack) items.push({ label: 'Edit pack', icon: 'edit', onPress: () => router.push({ pathname: '/packs/[packId]/edit', params: { packId: id } }) });
  if (isMine && !isPack) {
    items.push({ label: 'Edit', icon: 'edit', onPress: () => setShown('edit') });
    items.push({ label: 'Delete', icon: 'trash', destructive: true, onPress: () => setShown('delete') });
  }
  if (!isMine) items.push({ label: 'Report', icon: 'report', onPress: () => setShown('report') });

  const menu = (
    <>
      <Menu open={shown === 'menu'} onClose={() => setShown((now) => (now === 'menu' ? null : now))} title={title} items={items} />
      <ShareSheet open={shown === 'share'} onClose={close} target={{ kind: item.kind, id, title }} />
      <ReportSheet
        open={shown === 'report'}
        onClose={close}
        subject={isPack ? 'this pack' : 'this reel'}
        target={{ target_type: isPack ? 'pack' : 'post', target_id: id }}
        path={`/${isPack ? 'packs' : 'reels'}/${encodeURIComponent(id)}`}
      />
      <ConfirmDialog
        open={shown === 'delete'}
        onClose={close}
        title="Delete this post?"
        body={`“${title}” goes off ECHO, with its likes and comments. This cannot be undone.`}
        confirmLabel="Delete"
        destructive
        onConfirm={remove}
      />
      {isMine && !isPack ? <PostEditSheet key={id} postId={id} open={shown === 'edit'} onClose={close} /> : null}
    </>
  );
  return { openMenu, menu };
}
