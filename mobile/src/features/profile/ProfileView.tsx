import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { Pressable, View } from 'react-native';

import { useConfig } from '@/api/config';
import { useFollow } from '@/api/engagement';
import type { PackPage, PostPage, Profile, SavedPage, StorageUsage } from '@/api/types';
import { packItem, postItem, unique, type GridItem } from '@/features/explore/feedItems';
import { Grid } from '@/features/explore/Grid';
import { PackStrip } from '@/features/explore/PackStrip';
import { usePagedList } from '@/features/explore/usePagedList';
import { FollowButton } from '@/features/profile/FollowButton';
import { PendingPosts } from '@/features/profile/PendingPosts';
import { RichText, useOpenLink } from '@/features/profile/RichText';
import { shortLink } from '@/features/profile/richParts';
import { userPath } from '@/features/profile/useProfile';
import { Icon } from '@/icons';
import { formatCount } from '@/lib/format';
import { useTheme } from '@/theme';
import { Avatar, Badge, Button, EmptyState, Menu, Notice, ProgressBar, Tabs, Text, errorText } from '@/ui';

const PAGE = 24;
/** The strip shows the newest packs; the Packs tab has them all. */
const HIGHLIGHTS = 12;
const SORTS = { newest: 'Newest first', views: 'Most viewed', likes: 'Most liked' } as const;

type Tab = 'all' | 'video' | 'image' | 'packs' | 'saved';

/** A person's page: who they are, then what they made. On my own it also has drafts, posts on their way, and Saved. */
export function ProfileView({ profile, startTab }: { profile: Profile; startTab?: string }) {
  const { is_me: isMe, username } = profile;
  const client = useQueryClient();
  const features = useConfig().data?.features.reel_packs;
  const hasPacks = isMe || features?.discovery !== false;
  const canCreate = isMe && features?.creation !== false;
  const [tab, setTab] = useState<Tab>(startTab === 'packs' && hasPacks ? 'packs' : startTab === 'saved' && isMe ? 'saved' : 'all');
  const [savedKind, setSavedKind] = useState<'reels' | 'packs'>('reels');
  const [sort, setSort] = useState<keyof typeof SORTS>('newest');
  const [sorting, setSorting] = useState(false);

  const path = userPath(username);
  const isPosts = tab === 'all' || tab === 'video' || tab === 'image';
  const posts = usePagedList<PostPage>(`${path}/posts`, { media: isPosts ? tab : 'all', sort, limit: PAGE }, isPosts);
  // Drafts and packs by link come along on my own page.
  const packs = usePagedList<PackPage>(`${path}/packs`, {}, hasPacks);
  const savedPosts = usePagedList<SavedPage>('/api/users/me/saved', { limit: PAGE }, tab === 'saved' && savedKind === 'reels');
  const savedPacks = usePagedList<PackPage>('/api/users/me/saved-packs', { limit: PAGE }, tab === 'saved' && savedKind === 'packs');

  const list = isPosts ? posts : tab === 'packs' ? packs : savedKind === 'reels' ? savedPosts : savedPacks;
  const pages = list.pages as (PostPage | PackPage)[] | undefined;
  const items = useMemo(() => {
    const rows = (pages ?? []).flatMap((page) => page.items.map((item): GridItem => ('kind' in item ? packItem(item) : postItem(item))));
    return unique(rows, (item) => item.key);
  }, [pages]);
  const highlights = (packs.pages?.[0]?.items ?? []).filter((pack) => pack.status === 'published' && !pack.needs_repair).slice(0, HIGHLIGHTS);

  const tabs: { key: Tab; label: string }[] = [
    { key: 'all', label: 'All' },
    { key: 'video', label: 'Reels' },
    { key: 'image', label: 'Photos' },
    ...(hasPacks ? [{ key: 'packs' as const, label: 'Packs' }] : []),
    ...(isMe ? [{ key: 'saved' as const, label: 'Saved' }] : []),
  ];

  return (
    <>
      <Grid
        list={list}
        items={items}
        from={tab === 'saved' ? undefined : { author: username }}
        source={tab === 'saved' ? 'saved_packs' : 'profile_packs'}
        hideCreator={tab !== 'saved'}
        errorTitle={tab === 'packs' || (tab === 'saved' && savedKind === 'packs') ? 'The packs did not load.' : 'The posts did not load.'}
        onRefresh={() => {
          void client.invalidateQueries({ queryKey: [path] });
          if (isMe) {
            void client.invalidateQueries({ queryKey: [`${path}/posts`, { limit: 10 }] });
            void client.invalidateQueries({ queryKey: ['/api/users/me/storage'] });
          }
          if (hasPacks && list !== packs) packs.refresh();
        }}
        header={
          <View style={{ gap: 20, paddingTop: 20 }}>
            <Identity profile={profile} />
            {isMe ? <PendingPosts username={username} /> : null}
            {tab !== 'packs' && (highlights.length || canCreate) ? <PackStrip title="Reel Packs" packs={highlights} hideCreator lead={canCreate ? <NewPack /> : undefined} /> : null}
            <View style={{ gap: 14 }}>
              <Tabs<Tab> label="What to show" items={tabs} value={tab} onChange={setTab} />
              {isPosts && profile.post_count > 1 ? (
                <Button label={SORTS[sort]} icon="sliders" size="sm" hint="Changes the order" onPress={() => setSorting(true)} style={{ alignSelf: 'flex-start', marginHorizontal: 16 }} />
              ) : null}
              {tab === 'packs' && canCreate ? <NewPackButton /> : null}
              {tab === 'saved' ? (
                <View style={{ paddingHorizontal: 16, gap: 10 }}>
                  <Tabs
                    variant="segment"
                    label="What you saved"
                    items={[
                      { key: 'reels', label: 'Reels' },
                      { key: 'packs', label: 'Packs' },
                    ]}
                    value={savedKind}
                    onChange={setSavedKind}
                  />
                  <Text variant="small" color="ink3">
                    Only you can see what you save.
                  </Text>
                </View>
              ) : null}
            </View>
          </View>
        }
        empty={<Nothing tab={tab} savedKind={savedKind} isMe={isMe} />}
      />
      <Menu
        open={sorting}
        onClose={() => setSorting(false)}
        title="Order"
        items={(Object.keys(SORTS) as (keyof typeof SORTS)[]).map((key) => ({ label: SORTS[key], hint: key === sort ? 'Shown now' : undefined, onPress: () => setSort(key) }))}
      />
    </>
  );
}

function Nothing({ tab, savedKind, isMe }: { tab: Tab; savedKind: 'reels' | 'packs'; isMe: boolean }) {
  const router = useRouter();
  if (tab === 'saved' && savedKind === 'reels') return <EmptyState title="No saved reels." body="Reels and photos you save will appear here." />;
  if (tab === 'saved') return <EmptyState title="No saved packs." body="Packs you save will appear here. Saving a pack never saves its individual reels." />;
  const title = tab === 'packs' ? 'No Reel Packs yet.' : 'Nothing in print yet.';
  if (!isMe) return <EmptyState title={title} body="This creator has not published anything in this category." />;
  if (tab === 'packs') return <EmptyState title={title} body="A Reel Pack puts 3 to 30 reels in one collection." />;
  return <EmptyState title={title} body="Your photos and reels will appear here." action={{ label: 'Upload', onPress: () => router.navigate('/upload') }} />;
}

function Identity({ profile }: { profile: Profile }) {
  const router = useRouter();
  const openLink = useOpenLink();
  const follow = useFollow();
  const { username } = profile;
  return (
    <View style={{ paddingHorizontal: 16, gap: 16 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
        <Avatar user={profile} size={84} />
        <View style={{ flex: 1, gap: 4 }}>
          <Text variant="title" numberOfLines={3}>
            {profile.display_name || username}
          </Text>
          <Text variant="caption" color="ink3" selectable>
            @{username}
          </Text>
          {profile.account_type === 'real' ? null : <Badge tone="plain" label="Demo profile" style={{ alignSelf: 'flex-start' }} />}
        </View>
      </View>
      {profile.bio ? <RichText>{profile.bio}</RichText> : null}
      {profile.website ? (
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={shortLink(profile.website)}
          accessibilityHint="Opens in your browser"
          onPress={() => openLink(profile.website)}
          style={({ pressed }) => ({ minHeight: 44, marginVertical: -12, flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', gap: 8, opacity: pressed ? 0.6 : 1 })}>
          <Icon name="link" size={18} />
          <Text variant="smallStrong" color="accent" numberOfLines={1} style={{ flexShrink: 1 }}>
            {shortLink(profile.website)}
          </Text>
        </Pressable>
      ) : null}
      <View style={{ flexDirection: 'row' }}>
        <Stat first label="Followers" value={profile.follower_count} onPress={() => router.push({ pathname: '/profile/[username]/followers', params: { username } })} />
        <Stat label="Following" value={profile.following_count} onPress={() => router.push({ pathname: '/profile/[username]/following', params: { username } })} />
        <Stat label="Likes" value={profile.like_count} />
        <Stat label="Posts" value={profile.post_count} />
      </View>
      {profile.is_me ? (
        <>
          <Button label="Edit profile" icon="edit" onPress={() => router.push('/settings/profile')} />
          <Storage />
        </>
      ) : (
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <FollowButton user={profile} follow={follow} size="md" style={{ flex: 1 }} />
          <Button label="Message" icon="message" onPress={() => router.push({ pathname: '/messages/[conversationId]', params: { conversationId: `@${username}` } })} style={{ flex: 1 }} />
        </View>
      )}
      {follow.error ? <Notice tone="danger">{errorText(follow.error)}</Notice> : null}
    </View>
  );
}

/** A number of the masthead. Followers and Following lead to their list. */
function Stat({ label, value, first = false, onPress }: { label: string; value: number; first?: boolean; onPress?: () => void }) {
  const { color } = useTheme();
  return (
    <Pressable
      accessible
      accessibilityRole={onPress ? 'button' : 'text'}
      accessibilityLabel={`${formatCount(value)} ${label}`}
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => ({ flex: 1, minHeight: 52, alignItems: 'center', justifyContent: 'center', opacity: pressed ? 0.5 : 1 })}>
      {first ? null : <View style={{ position: 'absolute', left: 0, height: 28, width: 1, backgroundColor: color.rule }} />}
      <Text variant="numeral">{formatCount(value)}</Text>
      <Text variant="small" color="ink3" numberOfLines={1} maxFontSizeMultiplier={1.3} style={{ fontSize: 13, lineHeight: 18 }}>
        {label}
      </Text>
    </Pressable>
  );
}

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** How much of my storage is used, on a server that has a limit. */
function Storage() {
  const { data } = useQuery<StorageUsage>({ queryKey: ['/api/users/me/storage'] });
  if (!data?.limit_bytes) return null;
  const share = Math.min(1, data.used_bytes / data.limit_bytes);
  const text = `${gigabytes(data.used_bytes)} of ${gigabytes(data.limit_bytes)} used`;
  return (
    <View style={{ gap: 6 }}>
      <Text variant="caption" color={share > 0.9 ? 'danger' : 'ink3'}>
        {text}
      </Text>
      <ProgressBar value={share} label={text} />
    </View>
  );
}

function NewPack() {
  const { color, radius } = useTheme();
  const router = useRouter();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="New Reel Pack"
      onPress={() => router.push('/packs/new')}
      style={({ pressed }) => ({
        width: 104,
        height: 152,
        marginRight: 10,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        borderWidth: 1,
        borderStyle: 'dashed',
        borderColor: color.ruleStrong,
        borderRadius: radius.sm,
        backgroundColor: pressed ? color.pressed : 'transparent',
      })}>
      <Icon name="plus" size={26} />
      <Text variant="smallStrong" maxFontSizeMultiplier={1.4}>
        New pack
      </Text>
    </Pressable>
  );
}

function NewPackButton() {
  const router = useRouter();
  return <Button label="New Reel Pack" icon="plus" variant="primary" onPress={() => router.push('/packs/new')} style={{ alignSelf: 'flex-start', marginHorizontal: 16 }} />;
}
