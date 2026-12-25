import type { PostCard } from '@/api/types';
import type { View } from '@/features/upload/types';
import { parseTags, sameTags, tagsText } from '@/features/explore/fields';

export const POST_LIMITS = { title: 100, caption: 2200, place: 80 };

export type PostForm = { title: string; caption: string; tags: string; city: string; country: string; isPrivate: boolean; comments: boolean; view: View };

export const formOf = (post: PostCard): PostForm => ({
  title: post.title,
  caption: post.caption,
  tags: tagsText(post.tags),
  city: post.location.city ?? '',
  country: post.location.country ?? '',
  isPrivate: post.visibility === 'private',
  comments: post.comments_enabled,
  view: { projection: post.projection, stereo: post.stereo_layout },
});

type PostChange = Partial<Pick<PostCard, 'title' | 'caption' | 'tags' | 'location' | 'visibility' | 'comments_enabled' | 'projection' | 'stereo_layout'>>;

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
  if (form.comments !== old.comments) change.comments_enabled = form.comments;
  if (form.view.projection !== old.view.projection) change.projection = form.view.projection;
  if (form.view.stereo !== old.view.stereo) change.stereo_layout = form.view.stereo;
  return change;
}
