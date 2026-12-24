import { conversation } from '../testing';
import type { BoxData, Conversation } from '../types';
import { conversationsOf, putConversation, removeConversation } from './boxes';

const row = (id: string, day: number, over: Partial<Conversation> = {}) => conversation({ id, updated_at: `2026-01-0${day}T00:00:00+00:00`, ...over });
const data: BoxData = {
  pages: [{ conversations: [row('d', 8), row('c', 6)], next_cursor: 'x' }, { conversations: [row('b', 4), row('a', 2)], next_cursor: null }],
  pageParams: [null, 'x'],
};
const ids = (value: BoxData) => conversationsOf(value).map((item) => item.id);

test('a conversation with news moves to the top; one without keeps its place', () => {
  expect(ids(putConversation(data, row('b', 9, { unread_count: 1 }), 'inbox'))).toEqual(['b', 'd', 'c', 'a']);
  const read = putConversation(data, row('c', 6, { unread_count: 0 }), 'inbox');
  expect(ids(read)).toEqual(['d', 'c', 'b', 'a']);
  expect(data.pages[0]!.conversations).toHaveLength(2);
});

test('a new conversation appears in its own list only', () => {
  const request = row('new', 9, { box: 'requests' });
  expect(ids(putConversation(data, request, 'inbox'))).toEqual(['d', 'c', 'b', 'a']);
  expect(ids(putConversation(data, request, 'requests'))).toEqual(['new', 'd', 'c', 'b', 'a']);
});

test('an accepted request changes lists, a declined or blocked one leaves them', () => {
  expect(ids(putConversation(data, row('d', 9, { box: 'requests' }), 'inbox'))).toEqual(['c', 'b', 'a']);
  expect(ids(putConversation(data, row('d', 9, { box: null, state: 'declined' }), 'inbox'))).toEqual(['c', 'b', 'a']);
  expect(ids(removeConversation(data, 'b'))).toEqual(['d', 'c', 'a']);
});

test('an overtaken answer does not put an older state back', () => {
  expect(conversationsOf(putConversation(data, row('d', 7, { unread_count: 5 }), 'inbox'))[0]).toMatchObject({ id: 'd', unread_count: 0 });
  // Same time: the count from before the read mark is the older one.
  expect(conversationsOf(putConversation(data, row('d', 8, { unread_count: 5 }), 'inbox'))[0]).toMatchObject({ id: 'd', unread_count: 0 });
});

test('a conversation that two pages contain shows once, in its later state', () => {
  const twice: BoxData = { pages: [{ conversations: [row('b', 9)], next_cursor: 'x' }, data.pages[1]!], pageParams: [null, 'x'] };
  expect(conversationsOf(twice).map((item) => [item.id, item.updated_at?.slice(8, 10)])).toEqual([['b', '09'], ['a', '02']]);
});
