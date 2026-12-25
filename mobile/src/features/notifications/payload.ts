import { safeNext } from '@/lib/links';

type Request = { content: { data?: Record<string, unknown> | null }; trigger?: unknown };

/** What the server put into a notification: `{ type: 'message' | 'request' | 'notice', conversation_id }`, ids only. */
export function conversationOf({ content }: Request): string | null {
  const id = content.data?.conversation_id;
  return typeof id === 'string' && id ? id : null;
}

/** The screen a tap opens. Null for a notification this version does not know. */
export function pathOf(request: Request): string | null {
  const type = request.content.data?.type;
  if (type === 'notice') return '/notices';
  if (type !== 'message' && type !== 'request') return null;
  const id = conversationOf(request);
  return id ? safeNext(`/messages/${encodeURIComponent(id)}`) : '/messages';
}
