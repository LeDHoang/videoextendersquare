import type { PostCard } from '@/api/types';
import { parseTags, sameTags, tagsText } from '@/features/explore/fields';

export const POST_LIMITS = { title: 100, caption: 2200, place: 80 };

export type PostForm = { title: string; caption: string; tags: string; city: string; country: string; isPrivate: boolean };

export const formOf = (post: PostCard): PostForm => ({
  title: post.title,
  caption: post.caption,
  tags: tagsText(post.tags),
  city: post.location.city ?? '',
  country: post.location.country ?? '',
  isPrivate: post.visibility === 'private',
});

type PostChange = Partial<Pick<PostCard, 'title' | 'caption' | 'tags' | 'location' | 'visibility'>>;

/** Only what differs. Sending city and country drops the coordinates, so the place goes only when it changed. */
export function postChange(form: PostForm, post: PostCard): PostChange {
  const old = formOf(post);
  const change: PostChange = {};
  if (form.title.trim() !== old.title) change.title = form.title.trim();
  if (form.caption.trim() !== old.caption) change.caption = form.caption.trim();
  if (!sameTags(parseTags(form.tags), post.tags)) change.tags = parseTags(form.tags);
  const [city, country] = [form.city.trim(), form.country.trim()];
  if (city !== old.city || country !== old.country) change.location = { ...(city && { city }), ...(country && { country }) };
  if (form.isPrivate !== old.isPrivate) change.visibility = form.isPrivate ? 'private' : 'public';
  return change;
}
