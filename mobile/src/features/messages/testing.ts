import type { Conversation, Message, Person } from './types';

// Sample data for the tests of this folder.

export const ME = 'me';
export const ana: Person = { id: 'ana', username: 'ana', display_name: 'Ana', avatar_url: null };

/** A message sent `at` seconds into the conversation. */
export function message(id: string, at: number, over: Partial<Message> = {}): Message {
  const text = over.text ?? id;
  return {
    id, conversation_id: 'c1', sender_id: ana.id, kind: 'text', content: { text }, text, post_id: null, post: null,
    pack_id: null, pack: null, attachment_unavailable: false, encryption_unavailable: false, deleted: false,
    can_delete: false, can_report: true, read_by_recipient: false,
    created_at: new Date(Date.UTC(2026, 0, 1) + at * 1000).toISOString().replace('Z', '+00:00'), ...over,
  };
}

export function conversation(over: Partial<Conversation> = {}): Conversation {
  return {
    id: 'c1', state: 'active', box: 'inbox', requester_id: ME, is_request: false, can_accept: false, can_decline: false,
    participant: ana, blocked: false, can_message: true, unread_count: 0, last_message: null,
    updated_at: '2026-01-01T00:00:00+00:00', ...over,
  };
}
