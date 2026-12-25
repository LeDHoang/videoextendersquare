import { useEffect, useEffectEvent, useRef, type RefObject } from 'react';
import { AppState } from 'react-native';
import { api } from '@/api/client';
import { useSession } from '@/session';
import { record } from './events';
import type { PostedReel } from './feed';
import type { Stage } from './ReelPage';

/** The server takes one write every five seconds. */
const SAVE_EVERY_MS = 10_000;

type Playing = {
  packId?: string;
  /** Null: the pack is over. */
  reel: PostedReel | null;
  index: number;
  count: number;
  /** It goes on where the viewer stopped the last time. */
  resumed: boolean;
  stage: RefObject<Stage | null>;
};

/** Counts the play of a Reel Pack, and keeps the viewer's place in it on the server. */
export function usePack({ packId, reel, index, count, resumed, stage }: Playing) {
  const { user } = useSession();
  const event = useEffectEvent((type: string, context = {}) => {
    record('/api/events', { event_type: type, pack_id: packId, post_id: reel?.post_id ?? null, source: 'pack', context: { pack_item_id: reel?.pack_item_id ?? null, ...context } });
  });
  const saved = useRef('');
  const save = useEffectEvent(() => {
    if (!packId || !user) return;
    const body = reel
      ? { current_item_id: reel.pack_item_id, position_ms: Math.round((stage.current?.time() ?? 0) * 1000), phase: 'playing' }
      : { current_item_id: null, position_ms: 0, phase: 'complete' };
    // Paused: the server has this place.
    const place = JSON.stringify(body);
    if (place === saved.current) return;
    saved.current = place;
    // The next save makes up for one that fails.
    api.put(`/api/packs/${encodeURIComponent(packId)}/progress`, body).catch(() => {
      saved.current = '';
    });
  });

  useEffect(() => {
    if (packId) event(resumed ? 'pack_resume' : 'pack_start');
  }, [packId, resumed]);

  const itemId = reel?.pack_item_id;
  const resumedAt = useRef(resumed ? itemId : null);
  useEffect(() => {
    if (!packId) return;
    if (itemId) event('pack_item_view', { index });
    else event('pack_complete', { reel_count: count });
    // The place it goes on from is the one the server has.
    if (itemId !== resumedAt.current) save();
    resumedAt.current = null;
    if (!itemId) return;
    const timer = setInterval(() => save(), SAVE_EVERY_MS);
    const app = AppState.addEventListener('change', (state) => {
      if (state === 'background') save();
    });
    return () => {
      clearInterval(timer);
      app.remove();
    };
  }, [packId, itemId, index, count]);
}
