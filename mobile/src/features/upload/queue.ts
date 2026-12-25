import AsyncStorage from '@react-native-async-storage/async-storage';

import { api, type ApiError } from '@/api/client';
import { queryClient } from '@/api/query';
import type { PendingPost, PostCard } from '@/api/types';

import { FileGone, UNREADABLE, cut, fileProblem, isFinal, postProblem } from './errors';
import { exists, remove, current } from './files';
import { emptyForm } from './form';
import { pause, steady, whenFree } from './line';
import { sendFile } from './send';
import type { Form, LocalFile, PublishBody, Published, StageResult, UploadFile, UploadPost, View } from './types';
import { viewFields, viewOf, viewQuestion } from './view';

// The upload queue of the whole app. It sends one file at a time and publishes a post when its files are ready and the
// person has pressed Post. Every change is saved per account, so a killed app goes on where it stopped.

export type QueueState = {
  /** Whose uploads these are; null while nobody is signed in or they are still being read. */
  account: string | null;
  posts: UploadPost[];
  /** Bytes on their way per file, for the progress. Not saved. */
  sent: Record<string, number>;
};

export const STORE = 'echo.uploads.';
/** How often the server may lose a file (a deploy, two hours without a piece) before the person is asked. */
const RESTARTS = 3;
/** A photo is read inside the request that hands it over, and the server may first fetch it from its storage. */
const CLAIM_LIMIT_MS = 120_000;
const SESSION_WAIT_MS = 5000;
export const POLL = { firstMs: 500, everyMs: 2000, liveMs: 5000, liveLateMs: 30_000, lateAfter: 60 };

const SENDS: UploadFile['phase'][] = ['waiting', 'sending', 'claiming'];
const newKey = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const fresh = (file: LocalFile): UploadFile => ({ ...file, phase: 'waiting', uploadId: null, received: 0, stageId: null, result: null, restarts: 0, problem: null, final: false });

/** The name the server sees. The key makes it the only one, so a file can be found again when an answer was lost. */
export const remoteName = ({ key, name }: LocalFile) => `${key}-${name}`;

export function publishBody({ files, form, view }: UploadPost): PublishBody {
  const [cover, ...rest] = files.map((file) => file.result!);
  const { title, caption, tags, place, visibility, noComments } = form;
  return {
    kind: files[0].kind,
    stage_id: cover.stage_id,
    ...(rest.length ? { extra_stage_ids: rest.map((result) => result.stage_id) } : {}),
    title: title.trim(),
    caption,
    tags,
    visibility,
    ...(noComments ? { comments_enabled: false } : {}),
    ...(place.trim() ? { location: { city: place.trim() } } : {}),
    ...viewFields(cover, viewOf({ view, files })!, !rest.length),
  };
}

export type Queue = ReturnType<typeof createQueue>;

export function createQueue() {
  let state: QueueState = { account: null, posts: [], sent: {} };
  const listeners = new Set<() => void>();
  /** The work under way, by the key of its file or post. */
  const running = new Map<string, AbortController>();
  let lane: string | null = null;
  let writes: Promise<unknown> = Promise.resolve();
  let turn = 0;
  /** Uploads begun in an earlier run that were asked for as they are: the server's storage may have the whole file. */
  const askedFor = new Set<string>();

  function set(next: Partial<QueueState>) {
    state = { ...state, ...next };
    listeners.forEach((listener) => listener());
  }

  /** Stores the queue as it is now. */
  function save(): Promise<unknown> {
    const { account, posts } = state;
    if (!account) return writes;
    writes = writes.then(() => (posts.length ? AsyncStorage.setItem(STORE + account, JSON.stringify(posts)) : AsyncStorage.removeItem(STORE + account))).catch(() => {});
    return writes;
  }

  function setPosts(change: (posts: UploadPost[]) => UploadPost[]): Promise<unknown> {
    set({ posts: change(state.posts) });
    const saved = save();
    pump();
    return saved;
  }
  const setPost = (key: string, change: Partial<UploadPost>) => setPosts((posts) => posts.map((post) => (post.key === key ? { ...post, ...change } : post)));
  const setFile = (key: string, change: Partial<UploadFile>) =>
    setPosts((posts) =>
      posts.map((post) => (post.files.some((file) => file.key === key) ? { ...post, files: post.files.map((file) => (file.key === key ? { ...file, ...change } : file)) } : post)),
    );
  const postOf = (key: string) => state.posts.find((post) => post.key === key);
  const fileOf = (key: string) => state.posts.flatMap((post) => post.files).find((file) => file.key === key);

  function setSent(key: string, bytes: number) {
    set({ sent: { ...state.sent, [key]: bytes } });
  }

  /** Starts whatever can go on now. */
  function pump() {
    if (!state.account) return;
    for (const post of state.posts) {
      for (const file of post.files) {
        if (!lane && SENDS.includes(file.phase) && !running.has(file.key)) {
          lane = file.key;
          void run(file.key, sendStep);
        }
        if (file.phase === 'processing' && !running.has(file.key)) void run(file.key, readStep);
      }
      if (running.has(post.key)) continue;
      const ready = post.files.every((file) => file.phase === 'ready');
      if (post.phase === 'publishing' || (post.phase === 'queued' && ready && !viewQuestion(post))) void run(post.key, publishStep);
      if (post.phase === 'posted' && post.live === 'preparing') void run(post.key, followStep);
    }
  }

  async function run(key: string, step: (key: string, signal: AbortSignal) => Promise<unknown>) {
    const controller = new AbortController();
    const { signal } = controller;
    running.set(key, controller);
    // Lets the caller finish its own change first.
    await null;
    try {
      await step(key, signal);
    } catch (error) {
      const { status, code } = error as ApiError;
      // The session is gone. The client says so, and the queue closes; nothing of the file or the post changes.
      if (status === 401 || code === 'CSRF_FAILED') await pause(SESSION_WAIT_MS, signal).catch(() => {});
      else if (!signal.aborted) await failed(key, error);
    }
    if (running.get(key) !== controller) return;
    running.delete(key);
    if (lane === key) lane = null;
    pump();
  }

  /** What a refused file or post becomes. */
  async function failed(key: string, error: unknown) {
    if (postOf(key)) return void (await setPost(key, { phase: 'editing', body: null, problem: postProblem(error) }));
    if (error instanceof FileGone) return void (await setFile(key, { phase: 'gone' }));
    const { status } = error as ApiError;
    if (status === 404) return startOver(key, RESTARTS, 'ECHO lost this file on the way. Try again.');
    if (status === 500) return startOver(key, 1, UNREADABLE);
    await setFile(key, { phase: 'failed', problem: fileProblem(error), final: isFinal(error) });
  }

  /** The server does not have the file any more: send it from the start, unless that has happened `limit` times. */
  async function startOver(key: string, limit: number, problem: string) {
    const file = fileOf(key);
    if (!file) return;
    setSent(key, 0);
    const again = { uploadId: null, received: 0, stageId: null, result: null };
    if (!exists(file.uri)) await setFile(key, { ...again, phase: 'gone' });
    else if (file.restarts >= limit) await setFile(key, { ...again, phase: 'failed', problem, final: problem === UNREADABLE });
    else await setFile(key, { ...again, phase: 'waiting', restarts: file.restarts + 1 });
  }

  async function sendStep(key: string, signal: AbortSignal) {
    let file = fileOf(key)!;
    if (file.uploadId && !file.received && file.phase !== 'claiming' && !askedFor.has(file.uploadId)) {
      askedFor.add(file.uploadId);
      await setFile(key, { phase: 'claiming' });
      file = fileOf(key)!;
    }
    if (file.phase !== 'claiming') {
      if (!exists(file.uri)) throw new FileGone();
      void setFile(key, { phase: 'sending' });
      const uploadId = await sendFile(file, remoteName(file), file.uploadId, {
        signal,
        onOpen: async (id) => {
          askedFor.add(id);
          await setFile(key, { uploadId: id });
        },
        onReceived: (received) => {
          setSent(key, received);
          void setFile(key, { received });
        },
        onSent: (bytes) => setSent(key, bytes),
      });
      await setFile(key, { phase: 'claiming', uploadId, received: file.size });
      file = fileOf(key)!;
    }
    try {
      const answer = await claim(file, signal);
      if ('processing' in answer) await setFile(key, { phase: 'processing', uploadId: null, stageId: answer.stage_id });
      else await fileReady(key, answer);
    } catch (error) {
      const { status, detail } = error as ApiError;
      const received = status === 409 ? (detail as { received?: number } | null)?.received : undefined;
      if (received === undefined) throw error;
      await setFile(key, { phase: 'sending', received });
    }
  }

  const fileReady = (key: string, result: StageResult) => setFile(key, { phase: 'ready', uploadId: null, stageId: result.stage_id, result, restarts: 0 });

  /** Hands the whole upload over. A video is read afterwards; a photo is answered with what the server found. */
  async function claim(file: UploadFile, signal: AbortSignal): Promise<StageResult | { stage_id: string; processing: true }> {
    const form = new FormData();
    form.append('upload_id', file.uploadId!);
    if (file.kind === 'video') form.append('defer', '1');
    const ask = async () => {
      const limited = AbortSignal.any([signal, AbortSignal.timeout(CLAIM_LIMIT_MS)]);
      try {
        return await api.form<StageResult | { stage_id: string; processing: true }>(`/api/${file.kind}/upload`, form, { signal: limited });
      } catch (error) {
        throw limited.aborted && !signal.aborted ? cut() : error;
      }
    };
    try {
      return await steady(ask, signal);
    } catch (error) {
      if ((error as ApiError).status !== 404 || file.kind !== 'video') throw error;
      // The upload is used up: an earlier claim arrived, and its answer was lost. The server lists the video it reads.
      const { processing } = await steady(() => api.get<{ processing: { stage_id: string; filename: string | null }[] }>('/api/uploads/mine', {}, { signal }), signal);
      const mine = processing.find(({ filename }) => filename === remoteName(file));
      if (!mine) throw error;
      return { stage_id: mine.stage_id, processing: true };
    }
  }

  async function readStep(key: string, signal: AbortSignal) {
    const { stageId } = fileOf(key)!;
    for (let wait = POLL.firstMs; ; wait = POLL.everyMs) {
      await pause(wait, signal);
      await whenFree(signal);
      const answer = await steady(() => api.get<StageResult | { processing: true }>(`/api/video/upload/${stageId}`, {}, { signal }), signal);
      if (!('processing' in answer)) return fileReady(key, answer);
    }
  }

  async function publishStep(key: string, signal: AbortSignal) {
    const post = postOf(key)!;
    // The server knows a post by the stage id of its first file: the same body again gives the same post, however often
    // it is sent. So it is stored first, and repeated until there is an answer.
    const body = post.body ?? publishBody(post);
    await setPost(key, { phase: 'publishing', body, problem: null });
    let answer: Published;
    try {
      answer = await steady(() => api.post<Published>('/api/uploads/publish', body, { signal }), signal);
    } catch (error) {
      const { status } = error as ApiError;
      if ((status === 400 || status === 404) && (await dropLost([key], signal))) return void (await setPost(key, { phase: 'queued', body: null }));
      throw error;
    }
    await setLive(key, answer.processing ? 'preparing' : 'live', answer.meta, { phase: 'posted', body: null, postId: answer.post_id });
  }

  /** Files that the server read but no longer holds go up again. True when there were some. */
  async function dropLost(keys: string[], signal: AbortSignal): Promise<boolean> {
    const { stages } = await steady(() => api.get<{ stages: { stage_id: string }[] }>('/api/uploads/mine', {}, { signal }), signal);
    const held = new Set(stages.map((stage) => stage.stage_id));
    const lost = keys.flatMap((key) => postOf(key)?.files ?? []).filter((file) => file.phase === 'ready' && !held.has(file.stageId!));
    for (const file of lost) await startOver(file.key, RESTARTS, 'ECHO lost this file. Try again.');
    return lost.length > 0;
  }

  async function setLive(key: string, live: UploadPost['live'], card: PostCard | PendingPost, change: Partial<UploadPost> = {}) {
    await setPost(key, { ...change, live, posterUrl: card.poster_url });
    if (live === 'live') postOf(key)?.files.forEach((file) => remove(file.uri));
    // The own profile lists the post, first among those in preparation.
    void queryClient.invalidateQueries({ predicate: ({ queryKey: [path] }) => /^\/api\/(users\/[^/]+(\/posts)?|reels)$/.test(String(path)) });
  }

  async function followStep(key: string, signal: AbortSignal) {
    const { postId } = postOf(key)!;
    for (let asked = 0; ; asked += 1) {
      await pause(asked < POLL.lateAfter ? POLL.liveMs : POLL.liveLateMs, signal);
      await whenFree(signal);
      try {
        const { post } = await steady(() => api.get<{ post: PostCard | PendingPost }>(`/api/posts/${postId}`, {}, { signal }), signal);
        if ('processing' in post && post.processing) continue;
        return setLive(key, 'status' in post && post.status === 'failed' ? 'failed' : 'live', post);
      } catch (error) {
        // Deleted somewhere else.
        if ((error as ApiError).status === 404) return discard(key);
        if ((error as ApiError).status === 401) throw error;
      }
    }
  }

  /** Ends the work on a file or post at once, also when its request does not notice. */
  function stop(key: string) {
    running.get(key)?.abort();
    running.delete(key);
    if (lane === key) lane = null;
  }

  function drop(files: UploadFile[]) {
    for (const file of files) {
      stop(file.key);
      remove(file.uri);
    }
  }

  function discard(key: string) {
    const post = postOf(key);
    if (!post) return;
    stop(key);
    drop(post.files);
    void setPosts((posts) => posts.filter((other) => other.key !== key));
  }

  return {
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    /** Goes on with this account's uploads. Null when nobody is signed in: the work stops and stays saved. */
    async open(account: string | null) {
      const mine = (turn += 1);
      [...running.keys()].forEach(stop);
      set({ account: null, posts: [], sent: {} });
      if (!account) return;
      await writes;
      const stored = await AsyncStorage.getItem(STORE + account).catch(() => null);
      if (mine !== turn) return;
      // A post that went live is on the profile now.
      const kept = (JSON.parse(stored ?? '[]') as UploadPost[]).filter((post) => post.live !== 'live');
      const posts = kept.map((post) => ({ ...post, files: post.files.map((file) => ({ ...file, uri: current(file.uri) })) }));
      set({ account, posts, sent: Object.fromEntries(posts.flatMap((post) => post.files.map((file) => [file.key, file.received]))) });
      pump();
      // A deploy empties the server's memory of files that wait for their post: better found out now than at Post.
      const waiting = posts.filter((post) => post.phase === 'editing' || post.phase === 'queued').map((post) => post.key);
      if (posts.some((post) => waiting.includes(post.key) && post.files.some((file) => file.phase === 'ready'))) {
        const check = new AbortController();
        running.set('check', check);
        dropLost(waiting, check.signal).catch(() => {});
      }
    },

    /** Starts a post with these files and sends them. Returns its key. */
    add(files: LocalFile[]): string {
      const key = newKey();
      void setPosts((posts) => [{ key, files: files.map(fresh), form: emptyForm(), view: null, phase: 'editing', body: null, problem: null, postId: null, live: null, posterUrl: null }, ...posts]);
      return key;
    },
    /** False when the post went out or was deleted while the person was choosing. */
    addFiles(key: string, files: LocalFile[]): boolean {
      const post = postOf(key);
      if (post?.phase !== 'editing') return false;
      void setPost(key, { files: [...post.files, ...files.map(fresh)] });
      return true;
    },
    /** Other files in the place of all that the post has. */
    replaceFiles(key: string, files: LocalFile[]): boolean {
      const post = postOf(key);
      if (post?.phase !== 'editing') return false;
      drop(post.files);
      void setPost(key, { files: files.map(fresh), view: null });
      return true;
    },
    removeFile(key: string, fileKey: string) {
      const { files } = postOf(key)!;
      const kept = files.filter((file) => file.key !== fileKey);
      if (!kept.length) return discard(key);
      drop(files.filter((file) => file.key === fileKey));
      void setPost(key, { files: kept });
    },
    makeCover(key: string, fileKey: string) {
      const { files } = postOf(key)!;
      void setPost(key, { files: [...files.filter((file) => file.key === fileKey), ...files.filter((file) => file.key !== fileKey)] });
    },
    setForm: (key: string, change: Partial<Form>) => setPost(key, { form: { ...postOf(key)!.form, ...change }, problem: null }),
    setView: (key: string, view: View | null) => setPost(key, { view }),
    /** The person pressed Post. */
    post: (key: string) => setPost(key, { phase: 'queued', problem: null }),
    /** Back to the form, while it has not gone out. */
    hold: (key: string) => (postOf(key)?.phase === 'queued' ? setPost(key, { phase: 'editing' }) : undefined),
    /** Sends the files again that failed. */
    retry: (key: string) =>
      setPost(key, { files: postOf(key)!.files.map((file) => (file.phase === 'failed' ? { ...file, phase: 'waiting' as const, restarts: 0, problem: null } : file)) }),
    /** Forgets a post and deletes its copies on the phone. */
    discard,

    /** The picked files that the saved posts of every account still need. */
    async needed(): Promise<string[]> {
      await writes;
      const keys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith(STORE));
      const stored = await Promise.all(keys.map((key) => AsyncStorage.getItem(key)));
      return stored.flatMap((posts) => (JSON.parse(posts ?? '[]') as UploadPost[]).flatMap((post) => post.files.map((file) => file.uri)));
    },
  };
}

export const queue = createQueue();
