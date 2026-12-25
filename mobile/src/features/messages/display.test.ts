import { dayLabel, inboxRows, linkParts, threadItems } from './display';
import type { OutboxEntry } from './state/outbox';
import type { ThreadRow } from './state/thread';
import { ana, conversation, ME, message } from './testing';

const NOW = new Date(2026, 0, 10, 12);
const row = (key: string, at: Date, over: Partial<ThreadRow['message']> = {}, status: ThreadRow['status'] = 'sent'): ThreadRow => (
  { key, status, message: message(key, 0, { created_at: at.toISOString(), ...over }) }
);
const at = (hour: number, minute = 0, day = 10) => new Date(2026, 0, day, hour, minute);
const mine = { sender_id: ME };

test('days have names, near ones their own', () => {
  expect(dayLabel(at(0), NOW)).toBe('Today');
  expect(dayLabel(at(23, 59, 9), NOW)).toBe('Yesterday');
  expect(dayLabel(at(12, 0, 5), NOW)).toMatch(/Monday/);
  expect(dayLabel(new Date(2025, 11, 31), NOW)).toMatch(/2025/);
});

test('newest first, a day above its first message, and one time under messages that belong together', () => {
  const items = threadItems([row('a', at(9, 0, 9)), row('b', at(9)), row('c', at(9, 2)), row('d', at(9, 3), mine), row('e', at(9, 20), mine)], ME, NOW);
  expect(items.map((item) => [item.key, item.day, Boolean(item.time), item.joined])).toEqual([
    ['e', undefined, true, false], ['d', undefined, true, false], ['c', undefined, true, true], ['b', 'Today', false, false], ['a', 'Yesterday', true, false],
  ]);
});

test('receipts stand under the newest message that arrived and the newest that was read', () => {
  const receipts = (...rows: ThreadRow[]) => threadItems(rows, ME, NOW).map((item) => item.receipt).reverse();
  const read = { ...mine, read_by_recipient: true };
  expect(receipts(row('a', at(9), read), row('b', at(9), read), row('c', at(9), mine), row('d', at(9), mine))).toEqual([undefined, 'Read', undefined, 'Sent']);
  expect(receipts(row('a', at(9), read), row('b', at(9)))).toEqual(['Read', undefined]);
  // The second waits behind the first, and one line says so for both.
  expect(receipts(row('a', at(9), mine), row('b', at(9), mine, 'waiting'), row('c', at(9), mine, 'sending'))).toEqual(['Sent', undefined, 'Waiting for a connection']);
});

describe('the list', () => {
  const entry = (over: Partial<OutboxEntry>): OutboxEntry => ({ clientId: 'x', to: 'c1', body: { kind: 'text', text: 'hi' }, createdAt: NOW.toISOString(), status: 'sending', ...over });
  const last = message('m1', 0, { text: 'hello' });

  test('shows the newest message, and one on its way out over it', () => {
    const rows = (outbox: OutboxEntry[], over = {}) => inboxRows([conversation({ last_message: { ...last, ...over } })], outbox, ME).map((one) => [one.preview, one.failed]);
    expect(rows([])).toEqual([['hello', false]]);
    expect(rows([], mine)).toEqual([['You: hello', false]]);
    expect(rows([entry({})])).toEqual([['You: hi', false]]);
    expect(rows([entry({ status: 'failed' })])).toEqual([['Not sent: hi', true]]);
    expect(rows([entry({ message: last })])).toEqual([['hello', false]]);
  });

  test('a first message that did not arrive yet has a row of its own, until the conversation is there', () => {
    const first = entry({ to: 'user:ana' });
    expect(inboxRows([], [first], ME)).toMatchObject([{ address: '@ana', person: { username: 'ana' }, preview: 'You: hi' }]);
    expect(inboxRows([conversation({ participant: ana })], [first], ME)).toMatchObject([{ address: 'c1', preview: 'You: hi' }]);
  });
});

test('links in a text end before the punctuation around them', () => {
  expect(linkParts('See https://a.b/c?d=1, and (https://e.f/g).')).toEqual(['See ', 'https://a.b/c?d=1', ', and (', 'https://e.f/g', ').']);
  expect(linkParts('no link')).toEqual(['no link']);
});
