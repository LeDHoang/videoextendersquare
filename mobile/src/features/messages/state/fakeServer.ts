import { ApiError, api } from '@/api/client';

import type { SseEvent } from '../live/sse';
import { ana, conversation, ME, message } from '../testing';
import type { Conversation, Message, MessageEventType } from '../types';

const offline = () => new ApiError('Could not reach ECHO.', 0, 'NETWORK_ERROR');

type Row = Message & { client_id: string | null };

/** For tests: the message routes for two people, with the rules of the real server (server/routers/messages.py). */
export class FakeServer {
  rows: Row[] = [];
  events: SseEvent[] = [];
  state: Conversation['state'] = 'active';
  gone = false;
  read: Record<string, string> = { [ME]: '', [ana.id]: '' };
  /** What the network does. */
  online = true;
  loseAnswer = () => false;
  latency = () => 20;
  returnsClientId = true;
  listeners = new Set<{ deliver: (event: SseEvent) => void; cut: () => void }>();
  requests: string[] = [];
  private clock = 0;

  store(sender: string, text: string, clientId: string | null = null): Row {
    const known = clientId ? this.rows.find((row) => row.sender_id === sender && row.client_id === clientId) : undefined;
    if (known) return known;
    this.clock += 1;
    const row = { ...message(`m${String(this.clock).padStart(4, '0')}`, this.clock, { sender_id: sender, text }), client_id: clientId };
    this.rows.push(row);
    this.emit('message.created', row.id);
    return row;
  }

  emit(type: MessageEventType, messageId: string | null) {
    const id = this.events.length + 1;
    const event = { event: type, id: String(id), data: JSON.stringify({ id, type, conversation_id: 'c1', message_id: messageId }) };
    this.events.push(event);
    this.listeners.forEach((listener) => listener.deliver(event));
  }

  deleteRow(id: string) {
    this.rows = this.rows.map((row) => (row.id === id ? { ...row, deleted: true, kind: 'deleted', text: '', content: {} } : row));
    this.emit('message.deleted', id);
  }

  markRead(reader: string, messageId: string) {
    if (messageId <= this.read[reader]!) return;
    this.read[reader] = messageId;
    if (reader !== ME) this.emit('conversation.read', messageId);
  }

  unread() {
    return this.rows.filter((row) => row.sender_id !== ME && !row.deleted && row.id > this.read[ME]!).length;
  }

  private view({ client_id, ...row }: Row): Message {
    const mine = row.sender_id === ME;
    return { ...row, read_by_recipient: mine && row.id <= this.read[ana.id]!, client_id: mine && this.returnsClientId ? client_id : null };
  }

  private conversation(): Conversation {
    const last = this.rows[this.rows.length - 1];
    return conversation({
      state: this.state, box: this.state === 'active' ? 'inbox' : this.state === 'pending' ? 'requests' : null,
      unread_count: this.unread(), last_message: last ? this.view(last) : null, updated_at: last?.created_at ?? '2026-01-01T00:00:00+00:00',
    });
  }

  private answer(method: string, path: string, input: Record<string, unknown>): unknown {
    if (path === '/api/messages/unread-count') return { inbox: this.unread(), requests: 0, total: this.unread(), event_cursor: this.events.length };
    if (path === '/api/messages/bootstrap') {
      const row = this.conversation();
      return { conversations: !this.gone && row.box === input.box ? [row] : [], next_cursor: null };
    }
    if (this.gone) throw new ApiError('Conversation not found.', 404, 'CONVERSATION_NOT_FOUND');
    if (method === 'DELETE') {
      this.deleteRow(path.slice(path.lastIndexOf('/') + 1));
      return { ok: true };
    }
    if (path.endsWith('/read')) {
      this.markRead(ME, input.message_id as string);
      return { ok: true };
    }
    if (method === 'POST') return { message: this.view(this.store(ME, input.text as string, input.client_id as string)) };
    const until = input.before ? this.rows.findIndex((row) => row.id === input.before) : this.rows.length;
    const from = Math.max(0, until - Number(input.limit));
    return {
      conversation: this.conversation(),
      messages: this.rows.slice(from, until).map((row) => this.view(row)),
      next_before: from > 0 ? this.rows[from]!.id : null,
    };
  }

  /** One request: it can fail on the way there, or be handled and lose its answer on the way back. */
  private async request(method: string, path: string, input: Record<string, unknown> = {}): Promise<unknown> {
    this.requests.push(`${method} ${path}`);
    await new Promise((resolve) => setTimeout(resolve, this.latency()));
    if (!this.online) throw offline();
    const answer = structuredClone(this.answer(method, path, input));
    await new Promise((resolve) => setTimeout(resolve, this.latency()));
    if (!this.online || this.loseAnswer()) throw offline();
    return answer;
  }

  /** Puts this server behind the app's API client. */
  listen() {
    jest.spyOn(api, 'get').mockImplementation((path, params) => this.request('GET', path, params) as never);
    jest.spyOn(api, 'post').mockImplementation((path, body) => this.request('POST', path, body as Record<string, unknown>) as never);
    jest.spyOn(api, 'delete').mockImplementation((path) => this.request('DELETE', path) as never);
  }

  stream = (cursor: number, on: { onOpen: () => void; onEvent: (event: SseEvent) => void; signal: AbortSignal }) => new Promise<void>((resolve, reject) => {
    if (!this.online) return reject(offline());
    const listener = { deliver: on.onEvent, cut: () => { this.listeners.delete(listener); resolve(); } };
    on.signal.addEventListener('abort', listener.cut);
    on.onOpen();
    this.events.slice(cursor).forEach(on.onEvent);
    this.listeners.add(listener);
  });

  cutStreams() {
    [...this.listeners].forEach((listener) => listener.cut());
  }
}
