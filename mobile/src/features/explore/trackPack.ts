import { api } from '@/api/client';

/** Counts that a pack was seen or opened. Nobody waits for it, and a lost one does not matter. */
export function trackPack(event: 'pack_impression' | 'pack_open', packId: string, source: string) {
  const id = `${event}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  api.post('/api/events', { event_type: event, pack_id: packId, source, client_event_id: id }).catch(() => {});
}
