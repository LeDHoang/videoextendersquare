import { ana, conversation, ME, message } from '../testing';
import type { Message } from '../types';
import type { OutboxEntry } from './outbox';
import { addOlder, covers, deleteMessage, joinThread, markReadUpTo, threadRows, type Thread } from './thread';

const thread = (messages: Message[], before: string | null = null): Thread => ({ conversation: conversation(), messages, before });
const ids = (value: Thread) => value.messages.map((row) => row.id);
const history = Array.from({ length: 12 }, (_, at) => message(`m${String(at).padStart(2, '0')}`, at));
/** The newest `size` messages at the moment when `count` messages existed. */
const newest = (count: number, size = 4) => thread(history.slice(Math.max(0, count - size), count), count > size ? `before-${count - size}` : null);

test('a new page is joined to what is loaded, in order and without duplicates', () => {
  const joined = joinThread(newest(6), newest(8));
  expect(ids(joined)).toEqual(['m02', 'm03', 'm04', 'm05', 'm06', 'm07']);
  expect(joined.before).toBe('before-2');
});

test('the order in which answers arrive does not matter, and joining again changes nothing', () => {
  // Every order of four overlapping answers, some of them old by the time they arrive.
  const pages = [newest(5), newest(6), newest(8), newest(9)];
  const orders = pages.flatMap((a) => pages.flatMap((b) => pages.flatMap((c) => pages.map((d) => [a, b, c, d]))))
    .filter((order) => new Set(order).size === pages.length);
  expect(orders).toHaveLength(24);
  for (const order of orders) {
    const joined = order.reduce<Thread | undefined>(joinThread, undefined)!;
    // Nothing is lost at the new end, nothing is doubled, and no gap is hidden.
    expect(joined.messages[joined.messages.length - 1]!.id).toBe('m08');
    expect(ids(joined)).toEqual(ids(thread(history.slice(history.indexOf(joined.messages[0]!), 9))));
    expect(joined.before).toBe(`before-${history.indexOf(joined.messages[0]!)}`);
    expect(joinThread(joined, order[3]!)).toEqual(joined);
  }
});

test('a hole between two pages is never shown: the older part goes, and scrolling back loads it again', () => {
  const joined = joinThread(newest(5), newest(12));
  expect(ids(joined)).toEqual(['m08', 'm09', 'm10', 'm11']);
  expect(joined.before).toBe('before-8');
  // An answer from before the hole arrives late and is ignored.
  expect(ids(joinThread(joined, newest(5)))).toEqual(ids(joined));
});

test('a message that was stored late lands in its place', () => {
  const late = thread([history[4]!, history[6]!, history[7]!], 'before-4');
  expect(ids(joinThread(late, newest(8)))).toEqual(['m04', 'm05', 'm06', 'm07']);
});

test('messages within one millisecond keep the server\'s order', () => {
  const at = (micro: string, id: string) => message(id, 0, { created_at: `2026-01-01T00:00:00.123${micro}+00:00` });
  expect(ids(joinThread(thread([at('100', 'z')]), thread([at('100', 'z'), at('900', 'a')])))).toEqual(['z', 'a']);
});

test('a whole read replaces what is older than its first message, and keeps what came in meanwhile', () => {
  const loaded = thread(history.slice(0, 10));
  const read = { ...thread([history[4]!, { ...history[5]!, deleted: true }, ...history.slice(6, 9)], 'before-4'), whole: true };
  const joined = joinThread(loaded, read);
  expect(ids(joined)).toEqual(ids(thread(history.slice(4, 10))));
  expect(joined).toMatchObject({ before: 'before-4', messages: [{}, { deleted: true }, {}, {}, {}, {}] });
  expect(joined).not.toHaveProperty('whole');
});

test('older pages go in front, once, and only where they were asked for', () => {
  const loaded = newest(12);
  const page = { conversation: conversation(), messages: history.slice(4, 8), next_before: 'before-4' };
  const longer = addOlder(loaded, page, 'before-8');
  expect(ids(longer)).toEqual(ids(thread(history.slice(4))));
  expect(longer.before).toBe('before-4');
  expect(addOlder(longer, page, 'before-8')).toBe(longer);
});

test('deleted and read are final, whichever answer is older', () => {
  const mine = message('mine', 1, { sender_id: ME });
  const loaded = thread([mine, message('hers', 2)]);
  const changed = markReadUpTo(deleteMessage(loaded, 'hers'), 'mine');
  expect(changed.messages.map((row) => [row.deleted, row.text, row.read_by_recipient])).toEqual([[false, 'mine', true], [true, '', false]]);
  expect(joinThread(changed, loaded).messages).toEqual(changed.messages);
});

test('a read mark covers the earlier messages, not the later ones or the other person\'s', () => {
  const loaded = thread([message('a', 1, { sender_id: ME }), message('b', 2), message('c', 3, { sender_id: ME }), message('d', 4, { sender_id: ME })]);
  expect(markReadUpTo(loaded, 'c').messages.map((row) => row.read_by_recipient)).toEqual([true, false, true, false]);
  expect(markReadUpTo(loaded, 'unknown')).toBe(loaded);
});

test('an unchanged message keeps its identity, so its row does not render again', () => {
  const loaded = newest(6);
  expect(joinThread(loaded, structuredClone(newest(6))).messages[0]).toBe(loaded.messages[0]);
});

test('an overtaken answer does not bring back an older state of the conversation', () => {
  const accepted = { ...thread([]), conversation: conversation({ state: 'active', updated_at: '2026-01-02T00:00:00+00:00' }) };
  const stale = { ...thread([]), conversation: conversation({ state: 'pending' }) };
  expect(joinThread(accepted, stale).conversation.state).toBe('active');
});

describe('rows', () => {
  const entry = (clientId: string, over: Partial<OutboxEntry> = {}): OutboxEntry => ({
    clientId, to: 'c1', body: { kind: 'text', text: clientId }, createdAt: '2026-01-01T00:00:00Z', status: 'sending', ...over,
  });

  test('messages on their way out come last, in the order they were written', () => {
    const rows = threadRows([message('a', 1)], [entry('one', { status: 'waiting' }), entry('two')], ME);
    expect(rows.map((row) => [row.key, row.status, row.message.text])).toEqual([['a', 'sent', 'a'], ['one', 'waiting', 'one'], ['two', 'sending', 'two']]);
  });

  test('a message shows once, under one key, from sending to delivered', () => {
    const sent = message('m1', 5, { sender_id: ME, text: 'one' });
    const seen = [
      threadRows([], [entry('one')], ME),
      // The list already has it, the answer to the request is lost or still on its way.
      threadRows([{ ...sent, client_id: 'one' }], [entry('one', { status: 'waiting' })], ME),
      threadRows([], [entry('one', { message: sent })], ME),
      threadRows([sent], [entry('one', { message: sent })], ME),
      threadRows([{ ...sent, client_id: 'one' }], [], ME),
    ];
    expect(seen.map((rows) => rows.map((row) => row.key))).toEqual([['one'], ['one'], ['one'], ['one'], ['one']]);
    expect(seen.map((rows) => rows[0]!.status)).toEqual(['sending', 'sent', 'sent', 'sent', 'sent']);
  });

  test('the thread covers a message that it contains, and one from before its loaded part', () => {
    const loaded = newest(12);
    expect(covers(loaded, entry('x', { message: history[9]! }))).toBe(true);
    expect(covers(loaded, entry('x', { message: history[2]! }))).toBe(true);
    expect(covers(thread([{ ...history[9]!, client_id: 'x' }]), entry('x', { status: 'waiting' }))).toBe(true);
    expect(covers(loaded, entry('x', { message: message('later', 99) }))).toBe(false);
    expect(covers(loaded, entry('x'))).toBe(false);
    expect(covers(loaded, entry('x', { to: 'c2', message: history[2]! }))).toBe(false);
  });
});

test('the sample person is the other one', () => expect(ana.id).not.toBe(ME));
