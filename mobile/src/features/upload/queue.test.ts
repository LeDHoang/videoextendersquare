import AsyncStorage from '@react-native-async-storage/async-storage';

import { ApiError, api } from '@/api/client';

import { cut } from './errors';
import { createQueue, publishBody, STORE, type Queue } from './queue';
import { local, stage, uploadFile } from './testing';
import * as transport from './transport';
import type { Choice, LocalFile, PublishBody } from './types';

const mockGone = new Set<string>();
const mockRemoved: string[] = [];
jest.mock('./transport');
jest.mock('./files', () => ({
  exists: (uri: string) => !mockGone.has(uri),
  sizeOf: () => 2_500_000,
  remove: (uri: string) => void mockRemoved.push(uri),
  current: (uri: string) => uri,
}));
jest.mock('expo-network', () => ({ addNetworkStateListener: () => ({ remove() {} }), getNetworkStateAsync: async () => ({ isConnected: true }) }));

const SIZE = 2_500_000;
const video = (over: Partial<LocalFile> = {}) => local({ key: 'v1', uri: 'file:///v1.mov', size: SIZE, ...over });
const photo = (key: string) => local({ key, uri: `file:///${key}.heic`, name: 'IMG_0001.heic', size: SIZE, kind: 'image' });

/** The ECHO server as this feature sees it: what it keeps in memory, and the posts, which outlive a restart. */
class Server {
  uploads = new Map<string, { name: string; size: number; received: number }>();
  work = new Map<string, { filename: string; asked: number }>();
  stages = new Map<string, string>();
  posts: (PublishBody & { id: string; files: string[]; asked: number })[] = [];
  jobs: { id: string; stage: string; quote: string; asked: number; status?: string; sent: unknown }[] = [];
  opened = 0;
  private ids = 0;
  private id = (prefix: string) => `${prefix}${(this.ids += 1)}`;

  restart() {
    [this.uploads, this.work, this.stages].forEach((memory) => memory.clear());
  }
  private upload(id: string) {
    const upload = this.uploads.get(id);
    if (!upload) throw new ApiError('No such upload', 404);
    return upload;
  }
  open({ name, size }: { name: string; size: number }) {
    const upload_id = this.id('u');
    this.opened += 1;
    this.uploads.set(upload_id, { name, size, received: 0 });
    return { upload_id, part_max: 16 << 20 };
  }
  write(id: string, offset: number, length: number) {
    const upload = this.upload(id);
    if (offset > upload.received) throw new ApiError('gap', 409, undefined, null, { received: upload.received });
    upload.received = offset + length;
    return { received: upload.received };
  }
  claim(kind: string, id: string) {
    const { name, size, received } = this.upload(id);
    if (received < size) throw new ApiError('The upload is not finished', 409, undefined, null, { received });
    this.uploads.delete(id);
    const stage_id = this.id('s');
    if (kind === 'video') this.work.set(stage_id, { filename: name, asked: 0 });
    this.stages.set(stage_id, name);
    return kind === 'video' ? { stage_id, processing: true } : stage({ stage_id, filename: name });
  }
  read(stage_id: string) {
    const work = this.work.get(stage_id);
    if (!work) throw new ApiError('No such upload', 404);
    return (work.asked += 1) < 2 ? { stage_id, processing: true } : stage({ stage_id, filename: work.filename, duration: 2 });
  }
  mine() {
    return {
      items: this.jobs.map(({ id, stage, asked, status }) => ({ job_id: id, role: 'square', source_stage_id: stage, status: status ?? (asked < 3 ? 'working' : 'ready'), media_url: `/api/video/jobs/${id}/download` })),
      processing: [...this.work].filter(([, { asked }]) => asked < 2).map(([stage_id, { filename }]) => ({ stage_id, filename })),
      stages: [...this.stages].map(([stage_id, filename]) => ({ stage_id, filename })),
    };
  }
  /** Starts a job, which spends the quote. */
  start(stage: string, quote: string, sent: unknown) {
    if (!this.stages.has(stage)) throw new ApiError('Invalid or expired stage_id', 400);
    if (this.jobs.some((job) => job.quote === quote)) throw new ApiError('Quote has already been used or expired', 409, 'INVALID_QUOTE');
    const id = this.id('j');
    this.jobs.push({ id, stage, quote, asked: 0, sent });
    return { job_id: id };
  }
  job(id: string) {
    const job = this.jobs.find((other) => other.id === id);
    if (!job) throw new ApiError('Job not found', 404);
    return { status: job.status ?? ((job.asked += 1) < 3 ? 'running' : 'complete'), progress: 0.4 };
  }
  publish(body: PublishBody) {
    let post = this.posts.find(({ stage_id, job_id }) => stage_id === body.stage_id && job_id === body.job_id);
    if (!post) {
      const files = body.job_id ? [body.job_id] : [body.stage_id!, ...(body.extra_stage_ids ?? [])].map((id) => this.stages.get(id));
      if (files.some((file) => !file)) throw new ApiError('Invalid or expired stage_id', 400);
      this.posts.push((post = { ...body, id: this.id('p'), files: files as string[], asked: 0 }));
    }
    return { post_id: post.id, processing: body.kind === 'video', meta: { poster_url: null } };
  }
  look(id: string) {
    const post = this.posts.find((other) => other.id === id);
    if (!post) throw new ApiError('Not found', 404);
    return { post: (post.asked += 1) < 2 ? { status: 'processing', processing: true, poster_url: null } : { poster_url: '/p.jpg' } };
  }
}

let server: Server;
/** Every request passes here. It counts them, and `trouble` may strike at one. */
let count = 0;
let trouble: (request: number, handle: () => unknown) => unknown = (_, handle) => handle();
const request = async (handle: () => unknown): Promise<never> => (await trouble((count += 1), handle)) as never;

beforeEach(async () => {
  jest.useFakeTimers();
  server = new Server();
  count = 0;
  trouble = (_, handle) => handle();
  mockGone.clear();
  mockRemoved.length = 0;
  await AsyncStorage.clear();
  jest.spyOn(api, 'post').mockImplementation((path, body) => 
    request(() => {
      if (path === '/api/uploads/parts') return server.open(body as never);
      if (path === '/api/extend-plus/jobs') return server.start((body as { stage_id: string }).stage_id, (body as { quote_id: string }).quote_id, body);
      if (path.endsWith('/cancel')) return (server.jobs.find(({ id }) => path.includes(id))!.status = 'cancelled');
      return server.publish(body as never);
    }),
  );
  jest.spyOn(api, 'put').mockImplementation((path) => request(() => server.write(path.match(/parts\/(\w+)/)![1], Number(path.split('offset=')[1]), 0)));
  jest.spyOn(api, 'form').mockImplementation((path, form) => 
    request(() => (path.endsWith('/process') ? server.start(String(form.get('stage_id')), String(form.get('quote_id')), Object.fromEntries(form as never)) : server.claim(path.split('/')[2], String(form.get('upload_id'))))),
  );
  jest.spyOn(api, 'get').mockImplementation((path) =>
    request(() => (path === '/api/uploads/mine' ? server.mine() : path.includes('/jobs/') ? server.job(path.split('/').at(-1)!) : path.startsWith('/api/posts/') ? server.look(path.split('/')[3]) : server.read(path.split('/').at(-1)!))),
  );
  jest.mocked(transport.sendPiece).mockImplementation(async (path, _file, start, length) => {
    try {
      const answer = await request(() => server.write(path.match(/parts\/(\w+)/)![1], start, length));
      return { status: 200, body: JSON.stringify(answer) };
    } catch (error) {
      const { status, detail, message } = error as ApiError;
      if (status === 0) throw error;
      return { status, body: JSON.stringify({ detail: detail ?? message }) };
    }
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const minutes = (count: number) => jest.advanceTimersByTimeAsync(count * 60_000);
const FORM = { title: ' Night train ', caption: 'Rain #neon', place: 'Hanoi' };

/** Picks the files, fills in the form and presses Post at once, as an impatient person does. */
async function postNow(queue: Queue, files: LocalFile[]) {
  await queue.open('me');
  const key = queue.add(files);
  await queue.setForm(key, FORM);
  await queue.post(key);
  return key;
}
const only = (queue: Queue) => queue.state().posts[0];

it('sends, publishes and follows a video until it is live, then deletes the copy', async () => {
  const queue = createQueue();
  await postNow(queue, [video()]);
  await minutes(1);
  expect(server.posts).toHaveLength(1);
  expect(server.posts[0]).toMatchObject({ kind: 'video', title: 'Night train', caption: 'Rain #neon', location: { city: 'Hanoi' }, visibility: 'public', files: ['v1-IMG_0001.mov'] });
  expect(only(queue)).toMatchObject({ phase: 'posted', live: 'live', posterUrl: '/p.jpg' });
  expect(mockRemoved).toEqual(['file:///v1.mov']);
});

it('says that nobody can comment only when the person chose so', async () => {
  const queue = createQueue();
  await queue.open('me');
  const key = queue.add([video()]);
  const ready = { ...only(queue), files: [uploadFile({ result: stage() })] };
  expect(publishBody(ready)).not.toHaveProperty('comments_enabled');
  await queue.setForm(key, { noComments: true });
  expect(publishBody({ ...ready, form: only(queue).form })).toMatchObject({ comments_enabled: false });
});

it('sends photos one after the other and keeps their order', async () => {
  const queue = createQueue();
  await postNow(queue, [photo('a'), photo('b'), photo('c')]);
  await minutes(1);
  expect(server.posts.map(({ files }) => files)).toEqual([['a-IMG_0001.heic', 'b-IMG_0001.heic', 'c-IMG_0001.heic']]);
  expect(server.opened).toBe(3);
});

/** Runs the whole way once, to know how many requests there are to strike at. */
async function requests(files: LocalFile[]): Promise<number> {
  const queue = createQueue();
  await postNow(queue, files);
  await minutes(1);
  expect(server.posts).toHaveLength(1);
  await queue.open(null);
  await AsyncStorage.clear();
  server = new Server();
  const total = count;
  count = 0;
  return total;
}

const cases: [string, LocalFile[], string[]][] = [
  ['a video', [video()], ['v1-IMG_0001.mov']],
  ['two photos', [photo('a'), photo('b')], ['a-IMG_0001.heic', 'b-IMG_0001.heic']],
];

describe.each(cases)('%s is posted exactly once', (_name, files, names) => {
  const check = (queue: Queue, what: string) => {
    expect([what, server.posts.map((post) => post.files)]).toEqual([what, [names]]);
    expect([what, only(queue)?.live, only(queue)?.form.title]).toEqual([what, 'live', FORM.title]);
  };

  it.each(['before the server gets it', 'after the server did its work'])('when any request is cut %s', async (when) => {
    const total = await requests(files);
    for (let at = 1; at <= total; at += 1) {
      server = new Server();
      count = 0;
      await AsyncStorage.clear();
      trouble = (number, handle) => {
        if (number !== at) return handle();
        if (when.startsWith('after')) handle();
        throw cut();
      };
      const queue = createQueue();
      await postNow(queue, files);
      await minutes(3);
      check(queue, `request ${at} of ${total}`);
      // Only an upload whose id was lost, or a photo whose findings were lost, goes up a second time.
      if (files[0].kind === 'video' && at > 1) expect([at, server.opened]).toEqual([at, 1]);
      await queue.open(null);
    }
  });

  it.each(['before the server gets a request', 'after the server did its work'])('when the app is killed %s, at any request', async (when) => {
    const total = await requests(files);
    for (let at = 1; at <= total; at += 1) {
      server = new Server();
      count = 0;
      await AsyncStorage.clear();
      let stored: string | null = null;
      trouble = async (number, handle) => {
        if (number < at) return handle();
        if (number > at) return new Promise(() => {});
        if (when.startsWith('after')) handle();
        stored = await AsyncStorage.getItem(STORE + 'me');
        return new Promise(() => {});
      };
      const killed = createQueue();
      await postNow(killed, files);
      await minutes(1);
      await killed.open(null);
      expect(stored).not.toBeNull();
      await AsyncStorage.setItem(STORE + 'me', stored!);
      trouble = (_, handle) => handle();

      const queue = createQueue();
      await queue.open('me');
      // The very first request can come before the person has pressed Post.
      if (only(queue).phase === 'editing') {
        await queue.setForm(only(queue).key, FORM);
        await queue.post(only(queue).key);
      }
      await minutes(3);
      check(queue, `request ${at} of ${total}`);
      await queue.open(null);
    }
  });

  it.each(['before the server gets a request', 'after the server did its work'])('when the server restarts %s, at any request', async (when) => {
    const total = await requests(files);
    for (let at = 1; at <= total; at += 1) {
      server = new Server();
      count = 0;
      await AsyncStorage.clear();
      trouble = (number, handle) => {
        if (number !== at) return handle();
        if (when.startsWith('after')) handle();
        server.restart();
        throw new ApiError('Bad gateway', 502);
      };
      const queue = createQueue();
      await postNow(queue, files);
      await minutes(3);
      check(queue, `request ${at} of ${total}`);
      await queue.open(null);
    }
  });
});

describe('a draft', () => {
  it('comes back with its text, and goes up again when the server lost its files meanwhile', async () => {
    const first = createQueue();
    await first.open('me');
    await first.setForm(first.add([video()]), { title: 'Later' });
    await minutes(1);
    expect(only(first).files[0].phase).toBe('ready');
    expect(server.posts).toEqual([]);
    await first.open(null);
    server.restart();

    const queue = createQueue();
    await queue.open('me');
    await minutes(1);
    expect(only(queue)).toMatchObject({ phase: 'editing', form: { title: 'Later' }, files: [{ phase: 'ready' }] });
    expect(server.opened).toBe(2);
    await queue.post(only(queue).key);
    await minutes(1);
    expect(server.posts).toHaveLength(1);
  });

  it('says when its file is gone from the phone', async () => {
    const queue = createQueue();
    await queue.open('me');
    mockGone.add('file:///v1.mov');
    queue.add([video()]);
    await minutes(1);
    expect(only(queue).files[0].phase).toBe('gone');
    expect(server.opened).toBe(0);
  });

  it('stays with its account', async () => {
    const queue = createQueue();
    await queue.open('me');
    queue.add([video()]);
    await queue.open('somebody else');
    expect(queue.state().posts).toEqual([]);
    await minutes(1);
    expect(server.posts).toEqual([]);
    await queue.open('me');
    await minutes(1);
    expect(only(queue).files[0].phase).toBe('ready');
  });
});

it('does not send again what the storage of the server got whole before the app was killed', async () => {
  const saved = { key: 'p', files: [{ ...video(), phase: 'sending', uploadId: 'u9', received: 0, stageId: null, result: null, restarts: 0, problem: null, final: false }], form: { title: 'x', caption: '', tags: [], place: '', visibility: 'public' }, view: null, phase: 'queued' };
  await AsyncStorage.setItem(`${STORE}me`, JSON.stringify([saved]));
  // The server counts the bytes that went past it, and not those in its storage.
  server.uploads.set('u9', { name: 'v1-IMG_0001.mov', size: SIZE, received: SIZE });
  const pieces = jest.mocked(transport.sendPiece).mock;
  pieces.calls.length = 0;
  const queue = createQueue();
  await queue.open('me');
  await minutes(1);
  expect(pieces.calls).toEqual([]);
  expect(jest.mocked(api.put)).not.toHaveBeenCalled();
  expect(server.posts).toHaveLength(1);
});

it('follows a post that was saved between its two steps', async () => {
  const queue = createQueue();
  await postNow(queue, [video()]);
  await minutes(0.05);
  for (let tries = 0; tries < 60 && only(queue).phase !== 'posted'; tries += 1) await minutes(0.02);
  expect(only(queue)).toMatchObject({ phase: 'posted', live: 'preparing' });
});

it('takes no more files for a post that went out or was deleted', async () => {
  const queue = createQueue();
  const key = await postNow(queue, [photo('a')]);
  expect(queue.addFiles(key, [photo('b')])).toBe(false);
  queue.discard(key);
  expect(queue.addFiles(key, [photo('b')])).toBe(false);
  await minutes(1);
  expect(server.posts).toEqual([]);
});

it('sends one file at a time, also for several posts', async () => {
  const queue = createQueue();
  await queue.open('me');
  queue.add([video({ key: 'one' })]);
  queue.add([video({ key: 'two' })]);
  const pieces = jest.mocked(transport.sendPiece).mock;
  pieces.calls.length = 0;
  await minutes(1);
  const order = pieces.calls.map(([, { key }]) => key);
  expect(order).toEqual(['one', 'one', 'two', 'two']);
});

it('holds the post when the server is not sure how it plays, until the person has said it', async () => {
  const queue = createQueue();
  jest.spyOn(server, 'read').mockImplementation((stage_id) => stage({ stage_id, width: 2000, height: 1000, stereo: { candidate: 'sbs', detected: false, method: null } }) as never);
  const key = await postNow(queue, [video()]);
  await minutes(1);
  expect(server.posts).toEqual([]);
  expect(only(queue).phase).toBe('queued');
  await queue.setView(key, { projection: 'flat', stereo: 'sbs' });
  await minutes(1);
  expect(server.posts[0]).toMatchObject({ stereo_layout: 'sbs', eye_order: 'lr' });
});

describe('a refusal', () => {
  const refuse = (path: RegExp, error: ApiError) => {
    const post = jest.mocked(api.post).getMockImplementation()!;
    jest.mocked(api.post).mockImplementation((to, ...rest) => (path.test(to) ? Promise.reject(error) : post(to, ...rest)));
    return () => jest.mocked(api.post).mockImplementation(post);
  };

  it('of a word puts the person back in the form, at the field, and the corrected post goes out once', async () => {
    const queue = createQueue();
    const allow = refuse(/publish/, new ApiError('No.', 422, 'CONTENT_NOT_ALLOWED', 'title'));
    const key = await postNow(queue, [video()]);
    await minutes(1);
    expect(only(queue)).toMatchObject({ phase: 'editing', body: null, problem: { field: 'title', message: expect.stringContaining('not allowed') } });
    allow();
    await queue.setForm(key, { title: 'Better' });
    await queue.post(key);
    await minutes(1);
    expect(server.posts.map(({ title }) => title)).toEqual(['Better']);
    expect(server.opened).toBe(1);
  });

  it('of the hourly limit keeps the file for another try', async () => {
    const queue = createQueue();
    const allow = refuse(/parts/, new ApiError('Too many requests. Try again shortly.', 429, 'RATE_LIMITED'));
    const key = await postNow(queue, [video()]);
    await minutes(1);
    expect(only(queue).files[0]).toMatchObject({ phase: 'failed', problem: expect.stringContaining('an hour') });
    allow();
    await queue.retry(key);
    await minutes(1);
    expect(server.posts).toHaveLength(1);
  });

  it('for maintenance keeps the file for another try', async () => {
    const queue = createQueue();
    const claim = jest.mocked(api.form).getMockImplementation()!;
    jest.mocked(api.form).mockRejectedValue(new ApiError('Paused', 503, 'PROCESSING_PAUSED'));
    const key = await postNow(queue, [photo('a')]);
    await minutes(1);
    expect(only(queue).files[0]).toMatchObject({ phase: 'failed', final: false, problem: expect.stringContaining('paused for maintenance') });
    jest.mocked(api.form).mockImplementation(claim);
    await queue.retry(key);
    await minutes(1);
    expect(server.posts).toHaveLength(1);
  });

  it('of a file the server crashes on is final after one more try', async () => {
    const queue = createQueue();
    jest.mocked(api.form).mockRejectedValue(new ApiError('Internal Server Error', 500));
    await postNow(queue, [photo('a')]);
    await minutes(5);
    expect(only(queue).files[0]).toMatchObject({ phase: 'failed', problem: expect.stringContaining('could not read') });
    expect(server.opened).toBe(2);
  });

  it('for lack of a session changes nothing, and the post goes out after sign-in', async () => {
    const queue = createQueue();
    const allow = refuse(/publish/, new ApiError('Sign in to continue.', 401, 'AUTH_REQUIRED'));
    await postNow(queue, [video()]);
    await minutes(1);
    expect(only(queue).phase).toBe('publishing');
    await queue.open(null);
    allow();
    await queue.open('me');
    await minutes(1);
    expect(server.posts).toHaveLength(1);
  });
});

it('stops sending and deletes the copy when the post is discarded', async () => {
  const queue = createQueue();
  await queue.open('me');
  const key = queue.add([video()]);
  trouble = () => new Promise(() => {});
  await minutes(0.1);
  queue.discard(key);
  await minutes(1);
  expect(queue.state().posts).toEqual([]);
  expect(mockRemoved).toEqual(['file:///v1.mov']);
  expect(await AsyncStorage.getItem(STORE + 'me')).toBeNull();
  trouble = (_, handle) => handle();
  queue.add([video({ key: 'next' })]);
  await minutes(1);
  expect(only(queue).files[0].phase).toBe('ready');
});

describe('an AI version', () => {
  const extend: Choice = { way: 'extend', shape: '1:1', sharper: false, start: 0, seconds: 2 };
  /** A draft whose file the server has. */
  async function draft(): Promise<[Queue, string]> {
    const queue = createQueue();
    await queue.open('me');
    const key = queue.add([video()]);
    await queue.setForm(key, FORM);
    await minutes(0.5);
    expect(only(queue).files[0].phase).toBe('ready');
    return [queue, key];
  }
  const kept = (queue: Queue) => ({ phase: only(queue).render?.phase, problem: only(queue).render?.problem });

  it('is made, shown and posted in the place of the file', async () => {
    const [queue, key] = await draft();
    await queue.make(key, extend, 'q1');
    await minutes(1);
    expect(server.jobs).toHaveLength(1);
    expect(server.jobs[0].sent).toMatchObject({ payment_source: 'credits', quote_id: 'q1', target_aspect: '1:1', upscale_engine: 'none' });
    expect(only(queue).render).toMatchObject({ phase: 'ready', url: `/api/video/jobs/${server.jobs[0].id}/download` });
    expect(server.posts).toEqual([]);
    await queue.post(key);
    await minutes(1);
    expect(server.posts).toHaveLength(1);
    expect(server.posts[0]).toMatchObject({ job_id: server.jobs[0].id, title: 'Night train' });
    expect(server.posts[0]).not.toHaveProperty('stage_id');
    expect(server.posts[0]).not.toHaveProperty('projection');
  });

  it('of Extend+ takes only the part of the clip, and plays as 180°', async () => {
    const [queue, key] = await draft();
    await queue.make(key, { ...extend, way: 'extendPlus', start: 0.5, seconds: 1 }, 'q1');
    await minutes(1);
    expect(server.jobs[0].sent).toEqual({ stage_id: only(queue).files[0].stageId, quote_id: 'q1', trim_start: 0.5, trim_duration: 1 });
    await queue.post(key);
    await minutes(1);
    expect(server.posts[0]).toMatchObject({ job_id: server.jobs[0].id, projection: 'equirect180' });
  });

  /** From the press on the price to the post. */
  async function madeAndPosted(queue: Queue, key: string) {
    await queue.make(key, extend, 'q1');
    await minutes(2);
    if (only(queue).render?.phase === 'ready') await queue.post(key);
    await minutes(2);
  }

  it.each(['before the server gets it', 'after the server did its work'])('is paid once and posted once when any request is cut %s', async (when) => {
    const [first, firstKey] = await draft();
    const before = count;
    await madeAndPosted(first, firstKey);
    const total = count - before;
    expect(total).toBeGreaterThan(5);
    await first.open(null);
    for (let at = 1; at <= total; at += 1) {
      server = new Server();
      await AsyncStorage.clear();
      const [queue, key] = await draft();
      count = 0;
      trouble = (number, handle) => {
        if (number !== at) return handle();
        if (when.startsWith('after')) handle();
        throw cut();
      };
      await madeAndPosted(queue, key);
      expect([at, server.jobs.length, server.posts.map(({ job_id }) => job_id)]).toEqual([at, 1, [server.jobs[0].id]]);
      trouble = (_, handle) => handle();
      await queue.open(null);
    }
  });

  it.each(['before the server gets a request', 'after the server did its work'])('is paid once when the app is killed %s, at any request', async (when) => {
    for (let at = 1; at <= 5; at += 1) {
      server = new Server();
      await AsyncStorage.clear();
      const [killed, key] = await draft();
      let stored: string | null = null;
      count = 0;
      trouble = async (number, handle) => {
        if (number < at) return handle();
        if (number > at) return new Promise(() => {});
        if (when.startsWith('after')) handle();
        stored = await AsyncStorage.getItem(STORE + 'me');
        return new Promise(() => {});
      };
      await killed.make(key, extend, 'q1');
      await minutes(1);
      await killed.open(null);
      await AsyncStorage.setItem(STORE + 'me', stored!);
      trouble = (_, handle) => handle();
      const queue = createQueue();
      await queue.open('me');
      await minutes(2);
      expect([at, server.jobs.length, only(queue).render?.phase]).toEqual([at, 1, 'ready']);
      await queue.open(null);
    }
  });

  it('finds the job when its answer was lost and the list was behind', async () => {
    const [queue, key] = await draft();
    const mine = server.mine.bind(server);
    let looks = 0;
    jest.spyOn(server, 'mine').mockImplementation(() => ((looks += 1) < 3 ? { ...mine(), items: [] } : mine()));
    count = 0;
    trouble = (number, handle) => {
      if (number !== 1) return handle();
      handle();
      throw cut();
    };
    await queue.make(key, extend, 'q1');
    await minutes(2);
    expect(server.jobs).toHaveLength(1);
    expect(only(queue).render?.phase).toBe('ready');
  });

  it.each([
    [new ApiError('Insufficient credits', 402, 'INSUFFICIENT_CREDITS'), 'You do not have enough credits for this.'],
    [new ApiError('Paused', 503, 'EXTEND_PLUS_PAUSED'), 'Extend+ is paused for now. No credits were spent.'],
    [new ApiError('Service Unavailable', 503, 'JOB_ENQUEUE_FAILED'), 'ECHO could not start this. Try again in a few minutes.'],
  ])('that the server refuses says why, and is not asked for again by itself', async (error, problem) => {
    const [queue, key] = await draft();
    const start = jest.spyOn(server, 'start').mockImplementation(() => {
      throw error;
    });
    await queue.make(key, extend, 'q1');
    await minutes(2);
    expect(kept(queue)).toEqual({ phase: 'failed', problem });
    expect(start).toHaveBeenCalledTimes(1);
    // A failed one never goes out as if it were the original.
    await queue.post(key);
    await minutes(1);
    expect(server.posts).toEqual([]);
  });

  it('that fails or gets lost can be made again as a new job', async () => {
    const [queue, key] = await draft();
    await queue.make(key, extend, 'q1');
    await minutes(0.02);
    server.jobs[0].status = 'failed';
    await minutes(1);
    expect(kept(queue)).toEqual({ phase: 'failed', problem: expect.stringContaining('come back to you') });
    await queue.make(key, extend, 'q2');
    await minutes(1);
    expect(server.jobs).toHaveLength(2);
    expect(only(queue).render).toMatchObject({ phase: 'ready', jobId: server.jobs[1].id });
  });

  it('leaves the draft when the person stops it', async () => {
    const [queue, key] = await draft();
    await queue.make(key, extend, 'q1');
    await minutes(0.02);
    await queue.cancelRender(key);
    await minutes(1);
    expect(only(queue)).toMatchObject({ phase: 'editing', render: null });
    await queue.post(key);
    await minutes(1);
    expect(server.posts[0].stage_id).toBe(only(queue).files[0].stageId);
  });

  it('is stopped with the draft that is deleted', async () => {
    const [queue, key] = await draft();
    await queue.make(key, extend, 'q1');
    await minutes(0.02);
    queue.discard(key);
    await minutes(1);
    expect(server.jobs[0].status).toBe('cancelled');
  });

  it('is kept when the server forgets the file it was made from', async () => {
    const [first, key] = await draft();
    await first.make(key, extend, 'q1');
    await minutes(1);
    await first.open(null);
    server.stages.clear();
    const queue = createQueue();
    await queue.open('me');
    await minutes(1);
    expect(server.opened).toBe(1);
    await queue.post(key);
    await minutes(1);
    expect(server.posts[0]).toMatchObject({ job_id: server.jobs[0].id });
  });

  it('that the server no longer has is not posted, and the draft stays', async () => {
    const [queue, key] = await draft();
    await queue.make(key, extend, 'q1');
    await minutes(1);
    jest.spyOn(server, 'publish').mockImplementation(() => {
      throw new ApiError('job_id has no completed result', 400);
    });
    await queue.post(key);
    await minutes(1);
    expect(only(queue).phase).toBe('editing');
    expect(kept(queue)).toEqual({ phase: 'failed', problem: expect.stringContaining('no longer has the AI version') });
  });
});
