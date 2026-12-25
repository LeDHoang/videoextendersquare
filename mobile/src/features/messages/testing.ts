import type { Conversation as Row, Message } from './types';

// Sample data for the tests of this folder.

export const ME = 'me';
export const ana: Row['participant'] = {
  id: 'ana', username: 'ana', display_name: 'Ana', avatar_url: null, avatar_color: '#334455', account_type: 'real', is_me: false, status: 'active',
};

/** A message sent `at` seconds into the conversation. */
export function message(id: string, at: number, over: Partial<Message> = {}): Message {
  const text = over.text ?? id;
  return {
    id, conversation_id: 'c1', sender_id: ana.id, kind: 'text', content: { text }, text, post_id: null, post: null,
    pack_id: null, pack: null, attachment_unavailable: false, encryption_unavailable: false, deleted: false,
    can_delete: false, can_report: true, read_by_recipient: false, client_id: null,
    created_at: new Date(Date.UTC(2026, 0, 1) + at * 1000).toISOString().replace('Z', '+00:00'), ...over,
  };
}

export function conversation(over: Partial<Row> = {}): Row {
  return {
    id: 'c1', kind: 'direct', state: 'active', box: 'inbox', requester_id: ME, is_request: false, can_accept: false, can_decline: false,
    participant: ana, blocked: false, can_message: true, unread_count: 0, last_message: null,
    created_at: '2026-01-01T00:00:00+00:00', updated_at: '2026-01-01T00:00:00+00:00', accepted_at: null, declined_at: null, ...over,
  };
}
