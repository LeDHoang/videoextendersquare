import type { PackDetail, PostCard } from '@/api/types';
import { draftOf, emptyDraft, isDirty, lostBySaving, packChange, reduceDraft, type DraftAction, type PackDraft } from '@/features/packs/packDraft';

const post = (id: string) => ({ post_id: id }) as PostCard;
const pack = (ids: string[], more: Partial<PackDetail> = {}): PackDetail =>
  ({
    id: 'k1',
    title: 'Hanoi nights',
    description: '',
    visibility: 'public',
    tags: ['night'],
    location: { city: 'Hanoi', country: 'Vietnam', lat: 21, lon: 105 },
    cover_post_id: ids[0],
    revision: 1,
    // An id in brackets is a reel that is unavailable now.
    items: ids.map((id, position) => (id.startsWith('(') ? { id: `i${id}`, position, available: false, post: null } : { id: `i${id}`, position, available: true, post: post(id) })),
    ...more,
  }) as PackDetail;
const after = (draft: PackDraft, ...actions: DraftAction[]) => actions.reduce(reduceDraft, draft);
const members = (draft: PackDraft) => draft.members.map((member) => member.post_id);

test('an old pack sends only what changed', () => {
  const draft = draftOf(pack(['a', 'b', 'c']));
  expect(packChange(draft)).toEqual({});
  expect(isDirty(draft)).toBe(false);
  expect(packChange(after(draft, { type: 'set', fields: { title: ' Hanoi  ' } }))).toEqual({ title: 'Hanoi' });
  expect(packChange(after(draft, { type: 'set', fields: { city: 'Huế' } }))).toEqual({ location: { city: 'Huế', country: 'Vietnam' } });
  expect(packChange(after(draft, { type: 'move', from: 2, to: 0 }))).toEqual({ post_ids: ['c', 'a', 'b'] });
});

test('a new pack sends every field, and is worth keeping as soon as one is set', () => {
  expect(isDirty(emptyDraft)).toBe(false);
  const draft = after(emptyDraft, { type: 'toggle', post: post('a') }, { type: 'set', fields: { title: 'One' } });
  expect(isDirty(draft)).toBe(true);
  expect(packChange(draft)).toEqual({ title: 'One', description: '', visibility: 'public', tags: [], location: {}, post_ids: ['a'], cover_post_id: null });
});

test('when the cover leaves the pack the first reel takes over', () => {
  const draft = after(draftOf(pack(['a', 'b', 'c'])), { type: 'toggle', post: post('a') });
  expect(members(draft)).toEqual(['b', 'c']);
  expect(packChange(draft)).toEqual({ post_ids: ['b', 'c'], cover_post_id: 'b' });
});

test('a pack holds 30 reels at most', () => {
  const full = draftOf(pack(Array.from({ length: 30 }, (_, index) => `p${index}`)));
  expect(after(full, { type: 'toggle', post: post('more') })).toBe(full);
});

test('unavailable reels stay until the list itself is saved', () => {
  const draft = draftOf(pack(['a', '(gone)', 'b', 'c']));
  const renamed = after(draft, { type: 'set', fields: { title: 'Other' } });
  expect([packChange(renamed), lostBySaving(renamed)]).toEqual([{ title: 'Other' }, 0]);
  expect(lostBySaving(after(draft, { type: 'move', from: 0, to: 1 }))).toBe(1);
});

test('after a conflict my changes stay and the rest comes from the server', () => {
  const draft = after(draftOf(pack(['a', 'b', 'c'])), { type: 'set', fields: { title: 'Mine' } });
  const theirs = pack(['c', 'a', 'b', 'd'], { title: 'Theirs', description: 'New text', revision: 5 });
  const merged = after(draft, { type: 'merge', pack: theirs });
  expect([merged.title, merged.description, members(merged)]).toEqual(['Mine', 'New text', ['c', 'a', 'b', 'd']]);
  expect(packChange(merged)).toEqual({ title: 'Mine' });
  expect(merged.base?.revision).toBe(5);
});

test('after a conflict the cover is a reel of the pack', () => {
  const draft = after(draftOf(pack(['a', 'b', 'c'])), { type: 'cover', postId: 'b' });
  expect(after(draft, { type: 'merge', pack: pack(['a', 'c', 'd']) }).coverId).toBe('a');
});

test('a save leaves nothing to save', () => {
  const draft = after(draftOf(pack(['a', 'b', 'c'])), { type: 'set', fields: { title: 'Mine' } });
  expect(isDirty(after(draft, { type: 'saved', pack: pack(['a', 'b', 'c'], { title: 'Mine', revision: 2 }) }))).toBe(false);
});
