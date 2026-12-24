import { createSseParser, type SseEvent } from './sse';

const STREAM = ': keep-alive\n\nid: 7\nevent: message.created\ndata: {"id":7}\n\nid: 8\nevent: conversation.read\ndata: {"id":8}\n\n'
  + 'event: reconnect\ndata: {"reason":"max-stream-lifetime"}\n\n';

const read = (chunks: string[]) => {
  const events: SseEvent[] = [];
  const feed = createSseParser((event) => events.push(event));
  chunks.forEach(feed);
  return events;
};

const EXPECTED = [
  { event: 'message.created', id: '7', data: '{"id":7}' },
  { event: 'conversation.read', id: '8', data: '{"id":8}' },
  { event: 'reconnect', id: '8', data: '{"reason":"max-stream-lifetime"}' },
];

test('events come out whole however the network cuts the stream', () => {
  expect(read([STREAM])).toEqual(EXPECTED);
  expect(read([...STREAM])).toEqual(EXPECTED);
  for (let at = 1; at < STREAM.length; at += 1) expect(read([STREAM.slice(0, at), STREAM.slice(at)])).toEqual(EXPECTED);
});

test('carriage returns end lines too, also when a chunk ends between \\r and \\n', () => {
  const crlf = STREAM.replace(/\n/g, '\r\n');
  for (let at = 1; at < crlf.length; at += 1) expect(read([crlf.slice(0, at), crlf.slice(at)])).toEqual(EXPECTED);
});

test('an event without its closing blank line is not delivered', () => {
  expect(read(['id: 9\nevent: message.created\ndata: {"id":9}\n'])).toEqual([]);
});

test('several data lines are one event', () => {
  expect(read(['data: a\ndata:b\n\n'])).toEqual([{ event: 'message', id: '', data: 'a\nb' }]);
});
