import { FlashList } from '@shopify/flash-list';
import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import { ActivityIndicator, Pressable, View } from 'react-native';

import type { PostPage, ReelsPage } from '@/api/types';
import { feedItems, unique, type TilePost } from '@/features/explore/feedItems';
import { Poster } from '@/features/explore/Poster';
import { usePagedList } from '@/features/explore/usePagedList';
import { PACK_LIMITS } from '@/features/packs/packDraft';
import { userPath } from '@/features/profile/useProfile';
import { Icon } from '@/icons';
import { useTheme } from '@/theme';
import { EmptyState, ErrorState, Loading, Notice, SearchField, Sheet, SheetScrollView, Skeleton, Tabs, Text, errorText, haptic } from '@/ui';

type LibrarySheetProps = {
  open: boolean;
  onClose: () => void;
  username: string;
  members: TilePost[];
  onToggle: (post: TilePost) => void;
};

/** Every reel that can go into a pack: a tap puts it in or takes it out. */
export function LibrarySheet({ open, onClose, ...props }: LibrarySheetProps) {
  return (
    <Sheet open={open} onClose={onClose} title={`Add reels · ${props.members.length} of ${PACK_LIMITS.max}`} tall scroll={false}>
      <Library {...props} />
    </Sheet>
  );
}

function Library({ username, members, onToggle }: Omit<LibrarySheetProps, 'open' | 'onClose'>) {
  const { color } = useTheme();
  const [from, setFrom] = useState<'mine' | 'all'>('mine');
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), 300);
    return () => clearTimeout(timer);
  }, [typed]);

  const mine = usePagedList<PostPage>(`${userPath(username)}/posts`, { media: 'all', sort: 'newest', limit: 24 }, from === 'mine');
  const all = usePagedList<ReelsPage>('/api/reels', { search: search || undefined, sort: 'newest', limit: 24 }, from === 'all');
  const list = from === 'mine' ? mine : all;
  const posts = useMemo(() => {
    if (from === 'all') return feedItems(all.pages ?? []).flatMap((item) => (item.kind === 'reel' ? item.post : []));
    // A private reel would show as unavailable in the pack.
    const rows: TilePost[] = mine.pages?.flatMap((page) => page.items.filter((post) => post.visibility === 'public')) ?? [];
    return unique(rows, (post) => post.post_id);
  }, [from, mine.pages, all.pages]);
  // Pages of private reels only: an empty list never comes to its end by itself.
  const { hasMore, retrying } = list;
  const more = useEffectEvent(() => list.loadMore());
  useEffect(() => {
    if (!posts.length && hasMore && !retrying) more();
  }, [posts, hasMore, retrying]);
  const isFull = members.length >= PACK_LIMITS.max;

  return (
    <>
      <View style={{ padding: 16, gap: 12 }}>
        <Tabs
          variant="segment"
          label="Whose reels"
          items={[
            { key: 'mine', label: 'Yours' },
            { key: 'all', label: 'All of ECHO' },
          ]}
          value={from}
          onChange={setFrom}
        />
        {from === 'all' ? <SearchField label="Search reels" placeholder="Title, tag, place or person" value={typed} onChangeText={setTyped} maxLength={120} /> : null}
        {isFull ? <Notice>A Reel Pack holds 30 reels at most.</Notice> : null}
        {list.pages && list.error ? (
          <Notice tone="warn" action={{ label: 'Try again', onPress: list.retry }}>
            {errorText(list.error)}
          </Notice>
        ) : null}
      </View>
      <FlashList
        key={from}
        data={posts}
        extraData={members}
        numColumns={3}
        renderScrollComponent={SheetScrollView}
        keyExtractor={(post) => post.post_id}
        renderItem={({ item }) => (
          <Choice
            post={item}
            number={members.findIndex((member) => member.post_id === item.post_id) + 1}
            disabled={isFull}
            onPress={() => {
              haptic('tap');
              onToggle(item);
            }}
          />
        )}
        onEndReached={list.loadMore}
        ListEmptyComponent={
          !list.pages ? (
            list.error ? (
              <ErrorState title="The reels did not load." error={list.error} onRetry={list.retry} retrying={list.retrying} />
            ) : (
              <Loading label="Loading reels" style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 16 }}>
                {[0, 1, 2, 3, 4, 5].map((cell) => (
                  <Skeleton key={cell} width="31%" height={150} />
                ))}
              </Loading>
            )
          ) : list.hasMore ? null : from === 'mine' ? (
            <EmptyState title="No public reels yet." body="Only your public reels can go into a pack." action={{ label: 'Look through ECHO', onPress: () => setFrom('all') }} />
          ) : (
            <EmptyState title="Nothing under that name." body="Try another word." />
          )
        }
        ListFooterComponent={list.loadingMore ? <ActivityIndicator accessibilityLabel="Loading more" color={color.accent} style={{ margin: 24 }} /> : null}
        contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 32 }}
      />
    </>
  );
}

function Choice({ post, number, disabled, onPress }: { post: TilePost; /** Its place in the pack; 0 when it is not in it. */ number: number; disabled: boolean; onPress: () => void }) {
  const { color, radius } = useTheme();
  const isIn = number > 0;
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={`${post.title || 'Untitled'}, by ${post.creator.username}`}
      accessibilityState={{ checked: isIn, disabled: disabled && !isIn }}
      disabled={disabled && !isIn}
      onPress={onPress}
      style={({ pressed }) => ({ padding: 4, opacity: pressed ? 0.7 : disabled && !isIn ? 0.4 : 1 })}>
      <View>
        <Poster post={post} style={{ width: '100%', aspectRatio: 3 / 4, borderRadius: radius.sm, borderWidth: isIn ? 3 : 1, borderColor: isIn ? color.accent : color.ruleStrong }} />
        <View
          style={{
            position: 'absolute',
            top: 6,
            right: 6,
            minWidth: 26,
            height: 26,
            alignItems: 'center',
            justifyContent: 'center',
            borderRadius: radius.sm,
            borderWidth: 1,
            borderColor: isIn ? color.accent : color.ruleStrong,
            backgroundColor: isIn ? color.accent : color.surface,
          }}>
          {isIn ? (
            <Text variant="label" color="onAccent" maxFontSizeMultiplier={1.2}>
              {number}
            </Text>
          ) : (
            <Icon name="plus" size={14} />
          )}
        </View>
      </View>
      <Text variant="small" numberOfLines={1} maxFontSizeMultiplier={1.4} style={{ paddingTop: 4, paddingBottom: 6 }}>
        {post.title || 'Untitled'}
      </Text>
    </Pressable>
  );
}
