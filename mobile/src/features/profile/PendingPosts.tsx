import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ActivityIndicator, View } from 'react-native';

import { api } from '@/api/client';
import type { PendingPost } from '@/api/types';
import { usePending } from '@/features/profile/usePending';
import { userPath } from '@/features/profile/useProfile';
import { Icon } from '@/icons';
import { useTheme } from '@/theme';
import { ConfirmDialog, IconButton, Kicker, Text } from '@/ui';

/** My posts that nobody else can see yet: on their way, or failed. */
export function PendingPosts({ username }: { username: string }) {
  const { color } = useTheme();
  const client = useQueryClient();
  const pending = usePending(username, true);
  const [chosen, setChosen] = useState<PendingPost | null>(null);
  const [asking, setAsking] = useState(false);
  if (!pending.length && !chosen) return null;

  const remove = async () => {
    if (!chosen) return;
    await api.delete(`/api/posts/${encodeURIComponent(chosen.id)}`);
    await client.invalidateQueries({ queryKey: [`${userPath(username)}/posts`] });
  };
  return (
    <View style={{ paddingHorizontal: 16, gap: 8 }}>
      {pending.length ? <Kicker>Not published yet</Kicker> : null}
      {pending.map((post) => (
        <View key={post.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingLeft: 12, paddingVertical: 6, borderLeftWidth: 4, borderColor: post.processing ? color.ink : color.danger, backgroundColor: color.surface2 }}>
          {post.processing ? <ActivityIndicator color={color.accent} /> : <Icon name="alert" size={20} color="danger" accent="danger" />}
          <View accessible style={{ flex: 1, gap: 1 }}>
            <Text variant="bodyStrong" numberOfLines={1}>
              {post.title || 'Untitled'}
            </Text>
            <Text variant="small" color="ink2">
              {post.processing ? 'Getting ready. Only you see it until it goes live.' : 'We could not prepare this video. Upload it again.'}
            </Text>
          </View>
          <IconButton
            icon="trash"
            label={`Delete ${post.title || 'Untitled'}`}
            onPress={() => {
              setChosen(post);
              setAsking(true);
            }}
          />
        </View>
      ))}
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        title="Delete this post?"
        body={`“${chosen?.title || 'Untitled'}” is not published yet. This cannot be undone.`}
        confirmLabel="Delete"
        destructive
        onConfirm={remove}
      />
    </View>
  );
}
