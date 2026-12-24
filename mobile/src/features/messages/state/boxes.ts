import type { Box, BoxData, Conversation } from '../types';
import { compareTimes, later } from './thread';

/** Puts one conversation in a loaded list, or takes it out when it belongs elsewhere. */
export function putConversation(data: BoxData, conversation: Conversation, box: Box): BoxData {
  let known = false;
  const pages = data.pages.map((page) => ({
    ...page,
    conversations: page.conversations.flatMap((row) => {
      if (row.id !== conversation.id) return [row];
      known = true;
      const next = later(row, conversation);
      return next.box === box ? [next] : [];
    }),
  }));
  // `conversationsOf` sorts, so any page will do.
  if (!known && conversation.box === box) pages[0]?.conversations.push(conversation);
  return { ...data, pages };
}

export function removeConversation(data: BoxData, conversationId: string): BoxData {
  return {
    ...data,
    pages: data.pages.map((page) => ({ ...page, conversations: page.conversations.filter((row) => row.id !== conversationId) })),
  };
}

/** The rows of a list, latest first. A conversation that moved up between two pages comes back twice from the server. */
export function conversationsOf(data: BoxData): Conversation[] {
  const rows = new Map<string, Conversation>();
  for (const row of data.pages.flatMap((page) => page.conversations)) {
    const known = rows.get(row.id);
    rows.set(row.id, known ? later(row, known) : row);
  }
  return [...rows.values()].sort((a, b) => compareTimes(b.updated_at, a.updated_at));
}
