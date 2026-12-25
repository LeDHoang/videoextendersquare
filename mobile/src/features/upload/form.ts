import type { Form, Kind } from './types';

// The server's own limits: server/routers/uploads.py and pipeline/utils.py.
export const TITLE_MAX = 100;
export const CAPTION_MAX = 2200;
export const TAGS_MAX = 5;
export const PLACE_MAX = 120;
export const PHOTOS_MAX = 10;
export const PIXELS_MAX = 50_000_000;

export const emptyForm = (): Form => ({ title: '', caption: '', tags: [], place: '', visibility: 'public' });

/** The hashtags of the caption that fill the free tag places, as the server adds them. */
export function captionTags({ caption, tags }: Form): string[] {
  const found = [...caption.matchAll(/#([A-Za-z0-9_]{1,30})/g)].map(([, tag]) => tag.toLowerCase());
  return [...new Set(found)].filter((tag) => !tags.includes(tag)).slice(0, Math.max(0, TAGS_MAX - tags.length));
}

/** The tags with what was typed: one tag, or several with commas between. */
export function addTags(tags: string[], typed: string): { tags: string[]; error: string | null } {
  const next = [...tags];
  for (const part of typed.split(',')) {
    const tag = part.trim().replace(/^#+/, '').toLowerCase().replace(/\s+/g, '_');
    if (!tag || next.includes(tag)) continue;
    if (!/^[a-z0-9_]{1,30}$/.test(tag)) return { tags: next, error: 'Tags use 1 to 30 letters, numbers or _.' };
    if (next.length >= TAGS_MAX) return { tags: next, error: `At most ${TAGS_MAX} tags.` };
    next.push(tag);
  }
  return { tags: next, error: null };
}

/** Why `kind` cannot join the files a post already has, or null. */
export function groupProblem(kinds: Kind[], kind: Kind): string | null {
  if (kinds.length && kinds[0] !== kind) return 'Photos and videos cannot share a post.';
  if (kinds.length && kind === 'video') return 'A video can only be posted on its own.';
  if (kinds.length >= PHOTOS_MAX) return `A post holds at most ${PHOTOS_MAX} photos.`;
  return null;
}
