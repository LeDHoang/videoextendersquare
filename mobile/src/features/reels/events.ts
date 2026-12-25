import AsyncStorage from '@react-native-async-storage/async-storage';

import { ApiError, api } from '@/api/client';

// What the viewer did, for the recommendations. The server takes one event a call, so they wait here and go out
// together. The list is kept on the phone until the server has answered: without a network, or when the app is closed,
// they go later. The server drops a repeated `client_event_id`.

type Body = Record<string, unknown> & { client_event_id: string; client_occurred_at: string };
type Entry = {
  path: string;
  body: Body;
  /** The account it belongs to, null for a visitor; missing until the session is known. */
  who?: string | null;
  parked?: boolean;
};

const KEY = 'echo.events';
const WAIT_MS = 5000;
const FULL = 10;
/** Weeks without a network would fill the phone: the oldest go first. */
const KEEP = 500;
const LONGEST_WAIT_MS = 5 * 60_000;

let entries: Entry[] = [];
let owner: string | null | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let sending = false;
let failures = 0;

const loaded = AsyncStorage.getItem(KEY)
  .then((saved) => {
    // Parked entries of the last run belong to an app that never came back.
    if (saved) entries = [...(JSON.parse(saved) as Entry[]).map((entry) => ({ ...entry, parked: false })), ...entries];
  })
  .catch(() => {});

function save() {
  void loaded.then(() => AsyncStorage.setItem(KEY, JSON.stringify(entries))).catch(() => {});
}

function later(wait: number) {
  timer ??= setTimeout(flush, wait);
}

const ready = () => entries.filter((entry) => (entry.who === undefined || entry.who === owner) && !entry.parked);

/** Queues an event. `parked`: hold it until `discard`, or until the next start of the app. Returns its id. */
export function record(path: string, body: Record<string, unknown>, parked = false): string {
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  entries.push({ path, body: { ...body, client_event_id: id, client_occurred_at: new Date().toISOString() }, who: owner, parked });
  entries = entries.slice(-KEEP);
  save();
  if (!parked) {
    if (ready().length >= FULL && !failures) void flush();
    else later(WAIT_MS);
  }
  return id;
}

/** Takes an event out: it was sent, or it was parked and the viewer returned. */
export function discard(id: string) {
  entries = entries.filter((entry) => entry.body.client_event_id !== id);
  save();
}

/** The account is deleted: what it did and was not sent yet goes too. */
export function forgetEvents(who: string) {
  entries = entries.filter((entry) => entry.who !== who);
  save();
}

/** Events go out in the name of the account that is signed in, so those of another account wait for it. */
export function setEventOwner(id: string | null) {
  if (owner === id) return;
  owner = id;
  later(WAIT_MS);
}

/** Sends what waits, in order. */
export async function flush(): Promise<void> {
  clearTimeout(timer);
  timer = undefined;
  await loaded;
  if (sending || owner === undefined) return;
  sending = true;
  for (let entry = ready()[0]; entry; entry = ready()[0]) {
    const { path, body } = entry;
    try {
      await api.post(path, body);
      failures = 0;
    } catch (error) {
      const { status, retryAfter } = error instanceof ApiError ? error : new ApiError('', 0);
      if (status === 0 || status === 429 || status >= 500) {
        // An event that came in meanwhile asked for a sooner try.
        clearTimeout(timer);
        timer = undefined;
        later(Math.max((retryAfter ?? 0) * 1000, Math.min(LONGEST_WAIT_MS, WAIT_MS * 2 ** failures++)));
        break;
      }
      // Refused for good: the reel is gone, say. Sending it again cannot help.
      if (__DEV__) console.warn(`Event refused (${status}): ${path}`);
    }
    discard(body.client_event_id);
  }
  sending = false;
}
