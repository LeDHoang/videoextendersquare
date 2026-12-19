import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_LOST_MESSAGE, useSSE } from './useSSE.js';

// A stream that never opens: the hook falls back to polling the snapshot.
class DeadEventSource {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.closed = false;
    DeadEventSource.instances.push(this);
    setTimeout(() => this.onerror?.(new Event('error')), 0);
  }
  addEventListener() {}
  close() { this.closed = true; this.readyState = 2; }
}
DeadEventSource.OPEN = 1;

const answer = (status, body = {}) => Promise.resolve({ ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) });
const tick = async (ms) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

describe('useSSE', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    DeadEventSource.instances = [];
    vi.stubGlobal('EventSource', DeadEventSource);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reports a job the server no longer knows (404 three times) as lost, and stops asking', async () => {
    const fetchMock = vi.fn(() => answer(404, { detail: 'Not found' }));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useSSE('/api/video/jobs/j1/stream'));
    await tick(0);
    expect(result.current.job).toBeNull();
    await tick(3000 + 1500);
    expect(result.current.job).toBeNull();
    await tick(1500);
    expect(result.current.job).toMatchObject({ status: 'failed', lost: true, message: JOB_LOST_MESSAGE });
    expect(DeadEventSource.instances[0].closed).toBe(true);
    const asked = fetchMock.mock.calls.length;
    await tick(15000);
    expect(fetchMock.mock.calls.length).toBe(asked);
  });

  it('keeps polling through server errors: only a 404 means lost', async () => {
    const fetchMock = vi.fn(() => answer(502));
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useSSE('/api/video/jobs/j1/stream'));
    await tick(30000);
    expect(result.current.job).toBeNull();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(10);
  });

  it('a snapshot in between resets the count', async () => {
    let calls = 0;
    const fetchMock = vi.fn(() => {
      calls += 1;
      return calls === 2 ? answer(200, { status: 'running', progress: 0.5 }) : answer(404);
    });
    vi.stubGlobal('fetch', fetchMock);
    const { result } = renderHook(() => useSSE('/api/video/jobs/j1/stream'));
    await tick(3000 + 1500 * 3);
    expect(result.current.job).toMatchObject({ status: 'running' });
    await tick(1500);
    expect(result.current.job).toMatchObject({ status: 'failed', lost: true });
  });
});
