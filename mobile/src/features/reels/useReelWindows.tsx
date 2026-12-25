import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import { useRef, useState, type RefObject } from 'react';
import { useBlock } from '@/api/engagement';
import { CommentsSheet, type CommentTarget } from '@/features/comments/CommentsSheet';
import { ShareSheet } from '@/features/share';
import { reelUrl } from '@/lib/links';
import { ConfirmDialog, Menu, ReportSheet, useToast, type MenuItem } from '@/ui';
import { flush, record } from './events';
import { dropFromFeeds, type PostedReel } from './feed';
import type { Stage, WindowName } from './ReelPage';
import { setPlayerSettings, usePlayerSettings } from './settings';
import { useAsk } from './useAsk';
import { recordReelEvent } from './watch';

type Shown = WindowName | 'report' | 'block';
type Options = {
  reels: PostedReel[];
  stage: RefObject<Stage | null>;
  packId?: string;
  /** The reel leaves the feed because the viewer does not want it. */
  onDismiss: (action: 'not_interested' | 'hide_creator') => void;
};

/**
 * The sheets and dialogs of the reel on screen. They stand beside the pager, not in the page: a reel that is reported or
 * blocked leaves the list while its window still closes. One window at a time: the next opens when the last is gone.
 */
export function useReelWindows({ reels, stage, packId, onDismiss }: Options) {
  const toast = useToast();
  const router = useRouter();
  const ask = useAsk();
  const block = useBlock();
  const settings = usePlayerSettings();
  const [shown, setShown] = useState<Shown | null>(null);
  const [opened, setReel] = useState<PostedReel | null>(null);
  /** The comment a report or a block is about; null: the reel. */
  const [comment, setComment] = useState<CommentTarget | null>(null);
  /** Where the reel stopped when the window opened. */
  const [moment, setMoment] = useState(0);
  const then = useRef<(() => void) | null>(null);

  const close = () => setShown(null);
  const closed = () => {
    const run = then.current;
    then.current = null;
    run?.();
  };
  const show = (name: Shown, about: PostedReel) => {
    if (name === 'share') recordReelEvent('share', about, packId);
    setReel(about);
    setMoment(stage.current?.time() ?? 0);
    setComment(null);
    setShown(name);
  };
  // Its likes and comments change while a window is open; once it has left the feed, the last copy stays.
  const reel = reels.find((one) => one.post_id === opened?.post_id) ?? opened;
  if (!reel) return { open: false, show, element: null };

  const { creator } = reel;
  const person = comment ? comment.author_name : (creator?.username ?? '');

  const dismiss = (action: 'not_interested' | 'hide_creator') => {
    record('/api/recommendations/feedback', { action, post_id: reel.post_id, recommendation_impression_id: reel.recommendation?.impression_id ?? null });
    // The next page should know.
    void flush();
    onDismiss(action);
    dropFromFeeds((other) => (action === 'hide_creator' ? other.creator?.id === creator?.id : other.post_id === reel.post_id));
    toast(action === 'hide_creator' ? `No more reels by @${creator?.username} in your feed.` : 'You will see fewer reels like this.');
  };

  const isMine = creator?.is_me ?? false;
  const items: MenuItem[] = [
    {
      label: 'Copy link',
      icon: 'link',
      onPress: () => void Clipboard.setStringAsync(reelUrl(reel.post_id)).then(() => toast('Link copied.')),
    },
    ...(isMine || packId ? [] : ([
      { label: 'Not interested', icon: 'show-fewer', hint: 'Shows fewer reels like this', onPress: () => dismiss('not_interested') },
      { label: `Hide @${creator?.username} from my feed`, icon: 'hide-creator', onPress: () => dismiss('hide_creator') },
    ] as MenuItem[])),
    { label: 'Go on to the next reel', icon: 'mode-auto', hint: 'When one ends. Off: it plays again', checked: settings.auto, onPress: () => setPlayerSettings({ auto: !settings.auto }) },
    ...(reel.captions_url ? [{ label: 'Captions', icon: 'captions', checked: settings.captions, onPress: () => setPlayerSettings({ captions: !settings.captions }) } as MenuItem] : []),
    ...(isMine ? [] : ([
      { label: 'Report this reel', icon: 'report', onPress: () => setShown('report') },
      { label: `Block @${creator?.username}`, icon: 'none', destructive: true, onPress: () => ask(reel.post_id) && setShown('block') },
    ] as MenuItem[])),
  ];

  /** Closes the comments first, then does the next thing. */
  const after = (next: () => void) => {
    then.current = next;
    close();
  };

  const element = (
    <>
      <Menu open={shown === 'menu'} onClose={close} title={reel.title || 'This reel'} items={items} />
      <CommentsSheet
        key={reel.post_id}
        open={shown === 'comments'}
        onClose={close}
        onClosed={closed}
        reel={reel}
        moment={moment}
        onJump={(seconds) => after(() => stage.current?.seek(seconds))}
        onPerson={(username) => after(() => router.push({ pathname: '/profile/[username]', params: { username } }))}
        onSignIn={() => after(() => ask(reel.post_id))}
        onReport={(about) => after(() => {
          setComment(about);
          setShown('report');
        })}
        onBlock={(about) => after(() => {
          setComment(about);
          setShown('block');
        })}
      />
      <ShareSheet open={shown === 'share'} onClose={close} target={{ kind: 'reel', id: reel.post_id, title: reel.title || 'A reel on ECHO' }} />
      <ReportSheet
        key={comment?.id ?? 'reel'}
        open={shown === 'report'}
        onClose={close}
        subject={comment ? 'this comment' : 'this reel'}
        target={comment ? { target_type: 'comment', target_id: comment.id } : { target_type: 'post', target_id: reel.post_id }}
        path={`/reels/${reel.post_id}`}
      />
      <ConfirmDialog
        open={shown === 'block'}
        onClose={close}
        title={`Block @${person}?`}
        body="You will not see each other's reels, comments and messages. You can undo this in Settings, under Blocked accounts."
        confirmLabel="Block"
        destructive
        onConfirm={async () => {
          onDismiss('hide_creator');
          await block.mutateAsync({ username: person, on: true });
          toast(`@${person} is blocked.`, { label: 'Undo', onPress: () => block.mutate({ username: person, on: false }) });
        }}
      />
    </>
  );
  return { open: shown !== null, show, element };
}
