import type { InfiniteData } from '@tanstack/react-query';

import type { MessagePage, MessagesBootstrap, UnreadCounts } from '@/api/types';

export type { Conversation, ConversationWith, Message } from '@/api/types';

export type Box = 'inbox' | 'requests';
export type BoxPage = Pick<MessagesBootstrap, 'conversations' | 'next_cursor'>;
export type BoxData = InfiniteData<BoxPage, string | null>;

export type ThreadPage = Pick<MessagePage, 'conversation' | 'messages' | 'next_before'>;

export type Unread = UnreadCounts & { event_cursor: number };

export type MessageEventType =
  | 'message.created' | 'message.deleted' | 'conversation.read'
  | 'request.accepted' | 'request.declined' | 'conversation.blocked';

/** What a person can write. Reels and packs are sent from the share sheet. */
export type MessageBody =
  | { kind: 'text'; text: string }
  | { kind: 'emote'; emote: string }
  | { kind: 'gif'; gif_url: string; gif_preview_url: string; gif_title: string };
