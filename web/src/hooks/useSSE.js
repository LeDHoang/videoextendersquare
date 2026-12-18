import { useEffect, useState } from 'react';

// Job states after which the server sends no further progress (server/sse.py).
export const TERMINAL_STATUSES = new Set(['complete', 'failed', 'cancelled']);

// A job the server no longer knows (its id 404s, as after a restart) never
// finishes: after this many 404s in a row it is reported failed, so its tile
// stops spinning and offers to make it again. One 404 alone is not enough.
export const JOB_LOST_AFTER_404S = 3;
export const JOB_LOST_MESSAGE = 'ECHO lost track of this job. Make it again.';
export const lostJob = () => ({ status: 'failed', lost: true, message: JOB_LOST_MESSAGE });

// Subscribe to a job's progress stream over SSE with immediate snapshot fetch
// and polling fallback. Returns {job, error}.
export function useSSE(url) {
  const [state, setState] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!url) return undefined;

    let isMounted = true;
    let es = null;
    let pollInterval = null;
    let reconnectTimer = null;
    let notFound = 0;

    // Snapshot endpoint (e.g. /api/video/jobs/:id)
    const snapshotUrl = url.replace(/\/stream\/?$/, '');

    const applyData = (data) => {
      if (!isMounted || !data) return;
      setState(data);
      setError(null);
      if (TERMINAL_STATUSES.has(data.status)) {
        if (es) es.close();
        clearTimeout(reconnectTimer);
        if (pollInterval) clearInterval(pollInterval);
      }
    };

    // Ask for the job's state. 5xx and network errors are retried by the
    // next poll; only repeated 404s mean the job is gone.
    const snapshot = () => fetch(snapshotUrl)
      .then((r) => {
        if (r.status === 404) {
          notFound += 1;
          if (notFound >= JOB_LOST_AFTER_404S) applyData(lostJob());
          return null;
        }
        notFound = 0;
        return r.ok ? r.json() : null;
      })
      .then((data) => {
        if (data) applyData(data);
      })
      .catch(() => {});

    // 1. Fetch initial snapshot immediately so UI doesn't wait on SSE connect
    snapshot();

    // 2. Open SSE stream
    try {
      es = new EventSource(url);

      const handleEvent = (ev) => {
        try {
          const raw = ev.data;
          const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
          applyData(data);
        } catch {
          /* ignore malformed frames */
        }
      };

      es.onmessage = handleEvent;
      es.addEventListener('progress', handleEvent);
      es.addEventListener('message', handleEvent);

      es.onopen = () => {
        if (isMounted) setError(null);
      };

      es.onerror = () => {
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => {
          if (!isMounted) return;
          // If SSE dropped, start fallback polling
          if (es.readyState !== EventSource.OPEN) {
            if (!pollInterval) {
              pollInterval = setInterval(snapshot, 1500);
            }
          }
        }, 3000);
      };
    } catch {
      // If EventSource fails to construct, start polling immediately
      pollInterval = setInterval(snapshot, 1500);
    }

    return () => {
      isMounted = false;
      clearTimeout(reconnectTimer);
      if (pollInterval) clearInterval(pollInterval);
      if (es) es.close();
    };
  }, [url]);

  return { job: state, error };
}