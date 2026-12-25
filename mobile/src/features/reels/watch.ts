import { discard, record } from './events';
import type { PostedReel } from './feed';

/** Where the reel was shown. */
export type Place = { index: number; packId?: string };

const VIEW_MS = { video: 3000, image: 2000 };
const replayed = new Set<string>();

/** The fields every event of a reel carries. */
function eventOf(reel: PostedReel, packId?: string) {
  return {
    post_id: reel.post_id,
    pack_id: packId ?? null,
    source: packId ? 'pack' : 'reels',
    recommendation_impression_id: reel.recommendation?.impression_id ?? null,
  };
}

export function recordReelEvent(type: string, reel: PostedReel, packId?: string, context = {}) {
  record('/api/events', { event_type: type, ...eventOf(reel, packId), context });
}

/**
 * One showing of one reel, as the web player measures it (`startViewTracking` in ui/assets/reels.html): an impression at
 * the start, a view after three seconds of a video or two of a photo, and at the end `complete` or `skip`.
 */
export class Watch {
  private ms = 0;
  private last = Date.now();
  private viewed = false;
  private done = false;
  private parkedId: string | null = null;

  constructor(
    private reel: PostedReel,
    private place: Place,
    private clock: { time: number; duration: number },
  ) {
    recordReelEvent('impression', reel, place.packId, {
      index: place.index,
      position: reel.recommendation?.position ?? place.index,
      media_type: reel.media_type,
    });
  }

  /** Call it a few times a second, with whether the reel runs right now. */
  tick(playing: boolean) {
    const now = Date.now();
    if (playing && !this.done) this.ms += now - this.last;
    this.last = now;
    if (this.ms >= VIEW_MS[this.reel.media_type]) this.view(false);
  }

  /** The reel ran to its end. When it goes on in a loop, that counts once as a replay. */
  complete() {
    if (this.done) {
      const key = this.reel.recommendation?.impression_id ?? this.reel.post_id;
      if (!replayed.has(key)) recordReelEvent('replay', this.reel, this.place.packId);
      replayed.add(key);
      return;
    }
    this.view(true);
    this.end('complete', 'media_ended');
    this.done = true;
  }

  /** The viewer went on before the end. `reason` says why: some are no judgement of the reel. */
  leave(reason: string) {
    this.resume();
    if (this.ms > 0 && !this.done) this.end('skip', reason);
    this.done = true;
  }

  /** The app went to the background and may be closed there: what was seen so far is kept for that case. */
  park() {
    if (this.ms > 0 && !this.done) this.parkedId ??= this.end('skip', 'background', true);
  }

  /** The time away is not watch time. */
  resume() {
    this.last = Date.now();
    if (this.parkedId) discard(this.parkedId);
    this.parkedId = null;
  }

  private view(completed: boolean) {
    if (this.viewed) return;
    this.viewed = true;
    const { post_id, ...fields } = eventOf(this.reel, this.place.packId);
    record(`/api/posts/${encodeURIComponent(post_id)}/view`, {
      ...fields, ...this.measures(), completed, context: { media_type: this.reel.media_type },
    });
  }

  private end(type: 'complete' | 'skip', reason: string, parked = false): string {
    return record(
      '/api/events',
      {
        event_type: type,
        ...eventOf(this.reel, this.place.packId),
        ...this.measures(),
        completed: type === 'complete',
        navigation_reason: reason,
        context: { qualified_view_sent: this.viewed, media_type: this.reel.media_type },
      },
      parked,
    );
  }

  private measures() {
    const watched = Math.round(this.ms);
    const duration = Math.round(this.clock.duration * 1000);
    return {
      watch_ms: watched,
      foreground_ms: watched,
      duration_ms: duration || null,
      watch_ratio: duration ? Math.min(4, watched / duration) : null,
      position_ms: this.reel.media_type === 'image' ? null : Math.round(this.clock.time * 1000),
    };
  }
}
