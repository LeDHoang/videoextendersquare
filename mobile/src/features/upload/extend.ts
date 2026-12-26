import type { ApiError } from '@/api/client';

import type { Choice, Kind, Render, Shape, StageResult, UploadPost } from './types';
import { viewOf, viewQuestion } from './view';

// The rules of Extend and Extend+: what a file can become, and what the server is asked for. Ported from the web app
// (web/src/components/upload/useExtendConfig.js), with its default models and texts.

export const SHAPES: Shape[] = ['1:1', '16:9', '9:16'];
/** The longest part of a video that a job takes. */
export const PART_MAX_S = 15;
const PARTS_S = [5, 10, PART_MAX_S];

const PROMPT: Record<Kind, string> = {
  image: 'Seamlessly extend the background environment, high details, matching texture and lighting.',
  video: 'Seamlessly extend the background environment, cool lighting, neutral color temperature, matching original white balance and color palette.',
};
const SHARPENING = 0.5;

/** The frame that is extended: one eye of an Apple spatial video, the whole picture of anything else. */
const frameOf = (result: StageResult) => (result.spatial?.converted && result.spatial.base) || result;

/** Whether a file already has this shape, so that there is nothing to fill. */
export function hasShape(result: StageResult, shape: Shape): boolean {
  const { width, height } = frameOf(result);
  const [across, down] = shape.split(':').map(Number);
  return Math.abs(width / height / (across / down) - 1) <= 0.01;
}

/** The one file that can get an AI version, or null: a flat 2D photo or video that is alone in its post. */
export function extendable(post: UploadPost): StageResult | null {
  const [file] = post.files;
  const view = viewOf(post);
  if (post.files.length > 1 || file.phase !== 'ready' || !file.result || viewQuestion(post)) return null;
  return view?.projection === 'flat' && view.stereo === 'mono' ? file.result : null;
}

type Limits = { model?: string; max_source_seconds?: number | null; credit_max_seconds?: number | null };
type Models = { outpaint_vid?: string; video_outpaint_catalog?: Limits[] };

/** The longest part of this video that a job may take. */
export function longestPart({ duration = 0 }: StageResult, way: Choice['way'], models: unknown): number {
  const { outpaint_vid, video_outpaint_catalog = [] } = (models ?? {}) as Models;
  const limits = way === 'extend' ? video_outpaint_catalog.find(({ model }) => model === outpaint_vid) : undefined;
  return Math.min(duration || PART_MAX_S, PART_MAX_S, limits?.max_source_seconds || PART_MAX_S, limits?.credit_max_seconds || PART_MAX_S);
}

/** The lengths to choose from. A shorter part costs less. */
export const partLengths = (longest: number): number[] => [...PARTS_S.filter((seconds) => seconds < longest), longest];

/** `choice` as this file allows it: another way or another file can have other limits. */
export function fitChoice(choice: Choice, result: StageResult, models: unknown): Choice {
  const longest = longestPart(result, choice.way, models);
  const seconds = choice.seconds < longest ? choice.seconds : longest;
  return {
    ...choice,
    shape: hasShape(result, choice.shape) ? SHAPES.find((shape) => !hasShape(result, shape))! : choice.shape,
    seconds,
    start: Math.max(0, Math.min(choice.start, (result.duration ?? 0) - seconds)),
  };
}

export const originalChoice = (): Choice => ({ way: 'original', shape: '1:1', sharper: false, start: 0, seconds: PART_MAX_S });

export type Parameters = Record<string, string | number | boolean>;

/** The settings that the price and the job are both asked with. The server refuses a job that differs from its quote. */
export function parametersFor(kind: Kind, result: StageResult, choice: Choice): Parameters {
  const { way, shape, sharper, start, seconds } = choice;
  if (way === 'extendPlus') return { trim_start: start, trim_duration: seconds };
  return {
    prompt: PROMPT[kind],
    target_aspect: shape,
    upscale_engine: sharper ? 'fal' : 'none',
    sharpening: SHARPENING,
    ...(kind === 'video' && seconds < (result.duration ?? 0) ? { trim_enabled: true, trim_start: start, trim_duration: seconds } : {}),
  };
}

export const quoteKind = (kind: Kind, { way }: Choice) => (way === 'extendPlus' ? 'extend_plus' : kind);
export const jobPath = (kind: Kind, { way }: Choice, jobId: string) => (way === 'extendPlus' ? `/api/extend-plus/jobs/${jobId}` : `/api/${kind}/jobs/${jobId}`);

/** GET of either kind of job. */
export type Job = { status: string; phase?: string | null; progress?: number | null; queue_position?: number | null; eta_s?: number | null };

const PHASES: Record<string, string> = { downloading: 'Getting your clip', generating: 'Building the 180° view', encoding: 'Making the 4K video', uploading: 'Saving it' };

/** What a running job is doing, in words. */
export function jobText({ status, phase, queue_position, eta_s }: Job, { way }: Choice): string {
  if (way === 'extend') return status === 'queued' ? 'Waiting in line' : 'AI is extending it';
  const minutes = Math.max(1, Math.ceil((eta_s ?? 0) / 60));
  const left = eta_s ? `, about ${minutes} min` : '';
  if (status === 'queued') return `Number ${queue_position ?? 1} in line${left}`;
  if (status === 'finalizing') return 'Saving it';
  return `${(status === 'running' && PHASES[phase ?? '']) || 'Starting'}${status === 'running' ? left : ''}`;
}

export const failedText = ({ way }: Choice) =>
  way === 'extendPlus' ? 'Extend+ could not finish this clip. Your credits were returned.' : 'The AI could not finish this one. The credits for what was not made come back to you.';

const MESSAGES: Record<string, string> = {
  INSUFFICIENT_CREDITS: 'You do not have enough credits for this.',
  DAILY_SPEND_CAP: "You have reached today's credit limit. Try again tomorrow.",
  INVALID_QUOTE: 'The price is out of date. Look at it again, then try once more.',
  PRICING_UNAVAILABLE: 'ECHO cannot make this version of the file. Try another shape or a shorter part.',
  QUEUE_FULL: 'Too many of your AI versions are being made. Wait for one to finish, then try again.',
  EXTEND_PLUS_USER_LIMIT: 'You already have three Extend+ videos on the way. Wait for one to finish.',
  EXTEND_PLUS_BUSY: 'Extend+ is busy. Try again in a few minutes.',
  EXTEND_PLUS_PAUSED: 'Extend+ is paused for now. No credits were spent.',
  EXTEND_PLUS_OFFLINE: 'Extend+ is not running right now. Try again in a few minutes. No credits were spent.',
  EXTEND_PLUS_SOURCE: 'Extend+ needs a flat 2D video. ECHO found 3D, 180° or 360° in this one.',
  PROCESSING_PAUSED: 'ECHO is paused for maintenance. Try again later.',
};

/** Why there is no price, or why the server did not start the job. */
export function makeProblem({ status, code, message }: ApiError): string {
  if (code in MESSAGES) return MESSAGES[code];
  if (status === 0) return message;
  if (status === 429) return 'Too many tries at once. Wait a minute, then try again.';
  if (status === 413 || code === 'SOURCE_TOO_LONG') return 'This file is too large for the AI. You can post it as it is.';
  return 'ECHO could not start this. Try again in a few minutes.';
}

/** Whether a render stands in the way of posting, in words, or null. */
export function renderBlocker(render: Render | null | undefined): string | null {
  if (!render || render.phase === 'ready') return null;
  return render.phase === 'failed' ? 'The AI version did not work. Make it again, or choose Original.' : 'You can post it when the AI version is made.';
}
