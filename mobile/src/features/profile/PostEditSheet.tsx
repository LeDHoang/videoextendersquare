import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { View } from 'react-native';

import { api } from '@/api/client';
import { patchCached } from '@/api/engagement';
import type { PostCard } from '@/api/types';
import { TAGS_HINT, tagsError } from '@/features/explore/fields';
import { POST_LIMITS, formOf, postChange, type PostForm } from '@/features/profile/postForm';
import { Button, ErrorState, Field, Loading, Notice, Sheet, Skeleton, Switch, errorText, useToast } from '@/ui';

const postPath = (id: string) => `/api/posts/${encodeURIComponent(id)}`;

/** Title, caption, tags, place and visibility of one's own post. */
export function PostEditSheet({ postId, open, onClose }: { postId: string; open: boolean; onClose: () => void }) {
  const toast = useToast();
  // A tile does not know its visibility. Read it again each time: another phone may have changed it.
  const query = useQuery({ queryKey: [postPath(postId)], enabled: open, staleTime: 0, select: (answer: { post: PostCard }) => answer.post });
  const post = query.data;
  const [edits, setEdits] = useState<Partial<PostForm>>({});
  const form = post && { ...formOf(post), ...edits };
  const set = (fields: Partial<PostForm>) => setEdits({ ...edits, ...fields });
  const save = useMutation({
    mutationFn: (change: object) => api.patch<{ post: PostCard }>(postPath(postId), change),
    onSuccess: (answer) => {
      const { title, caption, tags, location, visibility } = answer.post;
      patchCached('post', postId, { title, caption, tags, location, visibility });
      toast('Saved.');
      onClose();
    },
  });
  const submit = () => {
    const change = postChange(form!, post!);
    if (Object.keys(change).length) save.mutate(change);
    else onClose();
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      onClosed={() => {
        setEdits({});
        save.reset();
      }}
      title="Edit post"
      tall
      footer={form ? <Button label="Save" variant="primary" size="lg" loading={save.isPending} disabled={Boolean(tagsError(form.tags))} onPress={submit} /> : undefined}>
      {form ? (
        <View style={{ paddingTop: 16, gap: 18 }}>
          <View style={{ paddingHorizontal: 16, gap: 18 }}>
            {save.error ? <Notice tone="danger">{errorText(save.error)}</Notice> : null}
            <Field label="Title" value={form.title} onChangeText={(title) => set({ title })} maxLength={POST_LIMITS.title} counter />
            <Field label="Caption" value={form.caption} onChangeText={(caption) => set({ caption })} maxLength={POST_LIMITS.caption} counter multiline />
            <Field label="Tags" value={form.tags} onChangeText={(tags) => set({ tags })} hint={TAGS_HINT} error={tagsError(form.tags)} autoCapitalize="none" />
            <View style={{ flexDirection: 'row', gap: 12 }}>
              <Field label="City" value={form.city} onChangeText={(city) => set({ city })} maxLength={POST_LIMITS.place} style={{ flex: 1 }} />
              <Field label="Country" value={form.country} onChangeText={(country) => set({ country })} maxLength={POST_LIMITS.place} style={{ flex: 1 }} />
            </View>
          </View>
          <Switch
            label="Private"
            hint="Off your profile and every list. Anyone who has its link can still open it."
            value={form.isPrivate}
            onChange={(isPrivate) => set({ isPrivate })}
          />
        </View>
      ) : query.error ? (
        <ErrorState title="This post did not load." error={query.error} onRetry={() => void query.refetch()} retrying={query.isFetching} />
      ) : (
        <Loading label="Loading the post" style={{ padding: 16, gap: 24 }}>
          <Skeleton height={48} />
          <Skeleton height={120} />
          <Skeleton height={48} />
          <Skeleton height={48} />
        </Loading>
      )}
    </Sheet>
  );
}
