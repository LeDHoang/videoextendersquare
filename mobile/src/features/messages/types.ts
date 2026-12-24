import type { InfiniteData } from '@tanstack/react-query';

export type Person = {
  id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  verified?: boolean;
  status?: string;
};

/** The reel of a message, as the server's post card. Only what a message shows. */
export type SharedReel = {
  id: string;
  title: string;
  media_type: string;
  poster_url: string | null;
  preview_url: string | null;
  creator: { username: string; display_name?: string } | null;
};

export type SharedPack = {
  id: string;
  title: string;
  cover_url: string | null;
  cover_items?: { poster_url?: string | null; preview_url?: string | null }[];
  reel_count: number;
  playable_count?: number;
  creator: { username: string; display_name?: string } | null;
};

export type Message = {
  id: string;
  conversation_id: string;
  sender_id: string;
  kind: 'text' | 'emote' | 'gif' | 'reel' | 'pack' | 'deleted';
  content: { text?: string; emote?: string; url?: string; preview_url?: string; title?: string };
  text: string;
  post_id: string | null;
  post: SharedReel | null;
  pack_id: string | null;
  pack: SharedPack | null;
  attachment_unavailable: boolean;
  encryption_unavailable: boolean;
  deleted: boolean;
  can_delete: boolean;
  can_report: boolean;
  read_by_recipient: boolean;
  created_at: string;
  /** The id the sender's app gave the message. Only the sender gets it. */
  client_id?: string | null;
};

export type Box = 'inbox' | 'requests';

export type Conversation = {
  id: string;
  state: 'active' | 'pending' | 'declined';
  /** Which list shows it; null when neither does. */
  box: Box | null;
  requester_id: string;
  is_request: boolean;
  can_accept: boolean;
  can_decline: boolean;
  participant: Person;
  blocked: boolean;
  can_message: boolean;
  unread_count: number;
  last_message: Message | null;
  updated_at: string;
};

export type Unread = { inbox: number; requests: number; total: number; event_cursor: number };

export type BoxPage = { conversations: Conversation[]; next_cursor: string | null };
export type BoxData = InfiniteData<BoxPage, string | null>;

export type ThreadPage = { conversation: Conversation; messages: Message[]; next_before: string | null };

export type MessageEventType =
  | 'message.created' | 'message.deleted' | 'conversation.read'
  | 'request.accepted' | 'request.declined' | 'conversation.blocked';

export type MessageEvent = { id: number; type: MessageEventType; conversation_id: string | null; message_id: string | null };

/** What a person can write. Reels and packs are sent from the share sheet. */
export type MessageBody = { kind: 'text'; text: string } | { kind: 'emote'; emote: string };
