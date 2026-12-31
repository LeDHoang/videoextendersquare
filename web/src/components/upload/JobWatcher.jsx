import { useEffect, useRef, useState } from 'react';
import { api } from '../../api/client.js';
import { JOB_LOST_AFTER_404S, TERMINAL_STATUSES, lostJob, useSSE } from '../../hooks/useSSE.js';
import { extendPlusFailedMessage } from '../../utils/billingErrors.js';
import { tNow } from '../../i18n/index.jsx';

const EXTEND_PLUS_POLL_MS = 5000;

// A running job's phase, from the worker's stage (server/extend_plus/dispatcher.py STAGES).
const RUNNING_PHASES = {
  starting: 'job.starting',
  downloading: 'job.downloading',
  generating: 'job.generating',
  encoding: 'job.encoding',
  uploading: 'job.uploading',
};

// What an Extend+ job is doing, in words (the server sends no stream for it).
function extendPlusPhase(job) {
  if (job.status === 'queued') return tNow('job.queued', { position: job.queue_position, minutes: Math.ceil(Number(job.eta_s) / 60) });
  if (['preparing', 'submitting', 'submitted'].includes(job.status)) return tNow('job.starting');
  if (job.status === 'running') return tNow(RUNNING_PHASES[job.phase] || 'job.generating');
  if (job.status === 'finalizing') return tNow('job.uploading');
  return job.phase;
}

// GET /api/extend-plus/jobs/{id} every few seconds until the job ends.
function useExtendPlusJob(jobId, enabled) {
  const [job, setJob] = useState(null);
  useEffect(() => {
    if (!enabled) return undefined;
    let stopped = false;
    let timer = null;
    let notFound = 0;
    const poll = async () => {
      let next = null;
      try {
        next = await api.get(`/api/extend-plus/jobs/${encodeURIComponent(jobId)}`);
        notFound = 0;
      } catch (error) {
        // A missed poll is retried; only repeated 404s mean the job is gone (useSSE.js).
        if (error?.status === 404 && ++notFound >= JOB_LOST_AFTER_404S) {
          if (!stopped) setJob(lostJob());
          return;
        }
      }
      if (stopped) return;
      if (next) {
        setJob({ ...next, phase: extendPlusPhase(next), ...(next.status === 'failed' ? { message: extendPlusFailedMessage() } : {}) });
        if (TERMINAL_STATUSES.has(next.status)) return;
      }
      timer = setTimeout(poll, EXTEND_PLUS_POLL_MS);
    };
    poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [jobId, enabled]);
  return job;
}

// Follows one job and draws nothing: the Upload page keeps one per running job,
// so a job is followed once however many tiles and dialogs show it.
// onProgress(job) on every update; onDone(result) once when it completes;
// onSettled(job) once on any final state (complete, failed, cancelled).
export default function JobWatcher({ jobId, kind, onProgress, onDone, onSettled }) {
  // Extend+ has no stream: it is polled, and its result is the Library row.
  const polled = kind === 'extend_plus';
  const { job: streamed } = useSSE(polled ? null : `/api/${kind}/jobs/${jobId}/stream`);
  const polledJob = useExtendPlusJob(jobId, polled);
  const job = polled ? polledJob : streamed;
  const handlers = useRef({});
  handlers.current = { onProgress, onDone, onSettled };
  const doneRef = useRef(false);
  const settledRef = useRef(false);

  useEffect(() => {
    if (!job) return;
    handlers.current.onProgress?.(job);
    if (job.status === 'complete' && (job.result || polled) && !doneRef.current) {
      doneRef.current = true;
      handlers.current.onDone?.(job.result ?? null);
    }
    if (TERMINAL_STATUSES.has(job.status) && !settledRef.current) {
      settledRef.current = true;
      handlers.current.onSettled?.(job);
    }
  }, [job, polled]);

  return null;
}
