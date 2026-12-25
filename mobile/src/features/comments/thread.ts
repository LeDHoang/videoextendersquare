import type { Comment } from '@/api/types';

/** Oldest first, each answer under the comment it belongs to. An answer whose comment is gone stands by itself. */
export function thread(pages: Comment[][]): (Comment & { isReply: boolean })[] {
  // An own comment is added at the end at once, and comes again with its page.
  const comments = [...new Map(pages.flat().map((comment) => [comment.id, comment])).values()];
  const known = new Set(comments.map((comment) => comment.id));
  const isReply = (comment: Comment) => comment.parent_id !== null && known.has(comment.parent_id);
  return comments
    .filter((comment) => !isReply(comment))
    .flatMap((comment) => [
      { ...comment, isReply: false },
      ...comments.filter((other) => other.parent_id === comment.id).map((other) => ({ ...other, isReply: true })),
    ]);
}
