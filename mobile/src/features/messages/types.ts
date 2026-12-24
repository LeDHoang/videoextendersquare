import type { InfiniteData } from '@tanstack/react-query';

import type { Message as ServerMessage, MessagePage, MessagesBootstrap, UnreadCounts } from '@/api/types';

export type { Conversation } from '@/api/types';

/** `client_id` is the id the sender's app gave the message; only the sender gets it. */
export type Message = ServerMessage & { client_id?: string | null };

export type Box = 'inbox' | 'requests';
export type BoxPage = Pick<MessagesBootstrap, 'conversations' | 'next_cursor'>;
export type BoxData = InfiniteData<BoxPage, string | null>;

export type ThreadPage = Pick<MessagePage, 'conversation' | 'next_before'> & { messages: Message[] };

export type Unread = UnreadCounts & { event_cursor: number };

export type MessageEventType =
  | 'message.created' | 'message.deleted' | 'conversation.read'
  | 'request.accepted' | 'request.declined' | 'conversation.blocked';

/** What a person can write. Reels and packs are sent from the share sheet. */
export type MessageBody = { kind: 'text'; text: string } | { kind: 'emote'; emote: string };
