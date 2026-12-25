import type { Comment } from '@/api/types';
import { thread } from './thread';

const comment = (id: string, parent_id: string | null = null) => ({ id, parent_id }) as Comment;
const shown = (pages: Comment[][]) => thread(pages).map(({ id, isReply }) => (isReply ? `  ${id}` : id));

test('answers stand under their comment, over the pages too', () => {
  expect(shown([[comment('a'), comment('b'), comment('a1', 'a')], [comment('c'), comment('a2', 'a')]])).toEqual(['a', '  a1', '  a2', 'b', 'c']);
});

test('an answer whose comment is gone stands by itself, and a comment that comes twice stands once', () => {
  expect(shown([[comment('a'), comment('x1', 'x')], [comment('a')]])).toEqual(['a', 'x1']);
});
