import type { Location, PackDetail } from '@/api/types';
import type { TilePost } from '@/features/explore/feedItems';

export const PACK_LIMITS = { title: 80, description: 500, tags: 5, min: 3, max: 30 };

export type PackFields = {
  title: string;
  description: string;
  visibility: 'public' | 'unlisted';
  tags: string[];
  city: string;
  country: string;
  coverId: string | null;
  members: TilePost[];
};

export type PackDraft = PackFields & {
  /** The pack as the server last sent it; null for a new one. */
  base: PackDetail | null;
};

export type DraftAction =
  | { type: 'set'; fields: Partial<Omit<PackFields, 'members' | 'coverId'>> }
  | { type: 'toggle'; post: TilePost }
  | { type: 'move'; from: number; to: number }
  | { type: 'cover'; postId: string }
  /** The server's answer to a save: nothing is left to save. */
  | { type: 'saved'; pack: PackDetail }
  /** The pack changed elsewhere: take over what this person did not touch. */
  | { type: 'merge'; pack: PackDetail };

export const emptyDraft: PackDraft = {
  base: null,
  title: '',
  description: '',
  visibility: 'public',
  tags: [],
  city: '',
  country: '',
  coverId: null,
  members: [],
};

function fieldsOf(pack: PackDetail): PackFields {
  return {
    title: pack.title,
    description: pack.description,
    visibility: pack.visibility === 'unlisted' ? 'unlisted' : 'public',
    tags: pack.tags,
    city: pack.location.city ?? '',
    country: pack.location.country ?? '',
    coverId: pack.cover_post_id,
    members: pack.items.flatMap(({ post }) => post ?? []),
  };
}

export const draftOf = (pack: PackDetail): PackDraft => ({ base: pack, ...fieldsOf(pack) });

export function reduceDraft(draft: PackDraft, action: DraftAction): PackDraft {
  switch (action.type) {
    case 'set':
      return { ...draft, ...action.fields };
    case 'toggle': {
      const { post } = action;
      const without = draft.members.filter((member) => member.post_id !== post.post_id);
      if (without.length === draft.members.length) {
        return without.length >= PACK_LIMITS.max ? draft : { ...draft, members: [...without, post] };
      }
      // The cover left the pack: the first reel takes over.
      const coverId = draft.coverId === post.post_id ? (without[0]?.post_id ?? null) : draft.coverId;
      return { ...draft, members: without, coverId };
    }
    case 'move': {
      const members = [...draft.members];
      members.splice(action.to, 0, ...members.splice(action.from, 1));
      return { ...draft, members };
    }
    case 'cover':
      return { ...draft, coverId: action.postId };
    case 'saved':
      return draftOf(action.pack);
    case 'merge': {
      if (!draft.base) return draftOf(action.pack);
      const before = fieldsOf(draft.base);
      const theirs = fieldsOf(action.pack);
      const mine = Object.entries(draft).filter(([name, value]) => name in before && !same(value, before[name as keyof PackFields]));
      const merged: PackFields = { ...theirs, ...Object.fromEntries(mine) };
      const stillIn = !merged.coverId || merged.members.some((member) => member.post_id === merged.coverId);
      return { base: action.pack, ...merged, coverId: stillIn ? merged.coverId : (merged.members[0]?.post_id ?? null) };
    }
  }
}

const identity = (value: unknown): unknown => (Array.isArray(value) ? value.map((item) => item.post_id ?? item) : value);
const same = (a: unknown, b: unknown) => JSON.stringify(identity(a)) === JSON.stringify(identity(b));

export type PackChange = {
  title?: string;
  description?: string;
  visibility?: 'public' | 'unlisted';
  tags?: string[];
  location?: Location;
  post_ids?: string[];
  cover_post_id?: string | null;
};

/** What to send: every field for a new pack, only the changed ones for an old one. Empty when there is nothing to save. */
export function packChange(draft: PackDraft): PackChange {
  const all: Required<PackChange> = {
    title: draft.title.trim(),
    description: draft.description.trim(),
    visibility: draft.visibility,
    tags: draft.tags,
    location: placeOf(draft),
    post_ids: draft.members.map((member) => member.post_id),
    cover_post_id: draft.coverId,
  };
  if (!draft.base) return all;
  const { base } = draft;
  const old = fieldsOf(base);
  const change: PackChange = {};
  if (all.title !== old.title) change.title = all.title;
  if (all.description !== old.description) change.description = all.description;
  if (all.visibility !== old.visibility) change.visibility = all.visibility;
  if (!same(all.tags, old.tags)) change.tags = all.tags;
  // Sending city and country drops the coordinates, so the place goes only when it changed.
  if (draft.city.trim() !== old.city || draft.country.trim() !== old.country) change.location = all.location;
  // A list of posts cannot name the reels that are unavailable now: sending it drops them.
  if (!same(draft.members, old.members)) change.post_ids = all.post_ids;
  if (all.cover_post_id !== old.coverId) change.cover_post_id = all.cover_post_id;
  return change;
}

function placeOf({ city, country }: Pick<PackFields, 'city' | 'country'>): Location {
  return { ...(city.trim() && { city: city.trim() }), ...(country.trim() && { country: country.trim() }) };
}

export const isDirty = (draft: PackDraft): boolean =>
  draft.base ? Object.keys(packChange(draft)).length > 0 : !same({ ...draft, members: identity(draft.members) }, { ...emptyDraft });

/** How many reels a save takes out of the pack because they are unavailable now. */
export const lostBySaving = (draft: PackDraft): number =>
  packChange(draft).post_ids && draft.base ? draft.base.items.filter((item) => !item.available).length : 0;
