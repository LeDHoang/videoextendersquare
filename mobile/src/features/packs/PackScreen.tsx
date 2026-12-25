import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';

import { api } from '@/api/client';
import { patchCached, useBlock, useLike, useSave } from '@/api/engagement';
import type { PackDetail, PackItem } from '@/api/types';
import { kindLabels, many } from '@/features/explore/labels';
import { locationKey, placeName } from '@/features/explore/locationKey';
import { Poster } from '@/features/explore/Poster';
import { ShareSheet } from '@/features/share';
import { PackCover } from '@/features/explore/Tile';
import { trackPack } from '@/features/explore/trackPack';
import { PACK_LIMITS } from '@/features/packs/packDraft';
import { packRuntime, playAt, resumeAt, type PlayFrom } from '@/features/packs/packPlay';
import { packPath, showPack, usePack, type PackAnswer } from '@/features/packs/usePack';
import { RichText } from '@/features/profile/RichText';
import { Icon, type IconName } from '@/icons';
import { formatClock, formatCount, formatDuration } from '@/lib/format';
import { useRequireSignIn } from '@/session';
import { useTheme } from '@/theme';
import { Avatar, Button, Chip, ConfirmDialog, EmptyState, ErrorState, Header, IconButton, Kicker, Loading, Menu, Notice, ReportSheet, Screen, Skeleton, Text, errorText, haptic, useToast, type MenuItem } from '@/ui';

export function PackScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ packId: string; play?: string; item?: string; restart?: string }>();
  const { data: pack, error, isFetching, refetch } = usePack(params.packId);

  const play = (from: PlayFrom | null) => {
    if (from) router.push({ pathname: '/reels/[postId]', params: { postId: from.postId, pack: params.packId, ...(from.seconds && { t: from.seconds }) } });
  };
  const opened = useRef(false);
  const open = useEffectEvent((shown: PackDetail) => {
    if (opened.current) return;
    opened.current = true;
    trackPack('pack_open', shown.id, 'pack_detail');
    if (params.play !== '1') return;
    const resume = params.item === undefined && params.restart !== '1' ? resumeAt(shown) : null;
    play(resume ?? playAt(shown, Number(params.item ?? 0)));
  });
  useEffect(() => {
    if (pack) open(pack);
  }, [pack]);

  if (pack) return <PackPage pack={pack} play={play} reloadError={error} reload={refetch} />;
  return (
    <Screen header={<Header title="Reel Pack" />}>
      {error?.status === 404 ? (
        <EmptyState title="This pack is not here." body="It was removed, or it is a draft that only its creator can see." action={{ label: 'Go to Explore', onPress: () => router.navigate('/explore') }} />
      ) : error ? (
        <ErrorState title="This pack did not load." error={error} onRetry={() => void refetch()} retrying={isFetching} />
      ) : (
        <Loading label="Loading the pack" style={{ padding: 16, gap: 16 }}>
          <Skeleton height={220} />
          <Skeleton width="70%" height={34} />
          <Skeleton width="45%" />
          <Skeleton height={50} />
          {[0, 1, 2].map((row) => (
            <Skeleton key={row} height={72} />
          ))}
        </Loading>
      )}
    </Screen>
  );
}

type Shown = 'menu' | 'share' | 'report' | 'block' | 'delete' | null;

function PackPage({ pack, play, reloadError, reload }: { pack: PackDetail; play: (from: PlayFrom | null) => void; reloadError: Error | null; reload: () => Promise<unknown> }) {
  const router = useRouter();
  const client = useQueryClient();
  const toast = useToast();
  const requireSignIn = useRequireSignIn();
  const { color, radius } = useTheme();
  const [shown, setShown] = useState<Shown>(null);
  const [refreshing, setRefreshing] = useState(false);
  const close = () => setShown(null);
  const like = useLike('pack');
  const save = useSave('pack');
  const block = useBlock();
  const isMine = pack.viewer_state.can_edit;
  const { username } = pack.creator;

  const change = useMutation({
    mutationFn: ({ step, body }: { step?: 'publish' | 'unpublish'; body?: object; done: string }) => {
      const sent = { ...body, expected_revision: pack.revision };
      return step ? api.post<PackAnswer>(`${packPath(pack.id)}/${step}`, sent) : api.patch<PackAnswer>(packPath(pack.id), sent);
    },
    onSuccess: (answer, { done }) => {
      showPack(client, answer.pack);
      toast(done);
    },
    // It changed on another phone: show that before the next try.
    onError: () => void reload(),
  });
  const publish = () => change.mutate({ step: 'publish', done: 'Published.' });
  const remove = async () => {
    await api.delete(`${packPath(pack.id)}?expected_revision=${pack.revision}`);
    patchCached('pack', pack.id, null);
    router.dismissTo({ pathname: '/profile/[username]', params: { username, tab: 'packs' } });
    toast('Deleted.');
  };
  const blockCreator = async () => {
    await block.mutateAsync({ username, on: true });
    if (router.canGoBack()) router.back();
    else router.replace('/explore');
    toast(`You blocked @${username}.`, { label: 'Undo', onPress: () => void block.mutateAsync({ username, on: false }).catch((reason) => toast(errorText(reason))) });
  };

  const resume = resumeAt(pack);
  const runtime = packRuntime(pack);
  const canPublish = pack.playable_count >= PACK_LIMITS.min;
  const isDraft = pack.status === 'draft';
  const place = placeName(pack.location);
  const placeKey = locationKey(pack.location);
  const failed = like.error ?? save.error ?? change.error ?? reloadError;

  const items: MenuItem[] = isMine
    ? [
        { label: 'Edit pack', icon: 'edit', onPress: () => router.push({ pathname: '/packs/[packId]/edit', params: { packId: pack.id } }) },
        isDraft
          ? { label: 'Publish', icon: 'upload', disabled: !canPublish, hint: canPublish ? undefined : 'Publishing needs at least 3 available reels.', onPress: publish }
          : { label: 'Back to draft', icon: 'lock', hint: 'Hides it from everyone but you.', onPress: () => change.mutate({ step: 'unpublish', done: 'It is a draft again. Only you can see it.' }) },
        pack.visibility === 'public'
          ? { label: 'Make unlisted', icon: 'link', hint: 'Only people with the link can open it.', onPress: () => change.mutate({ body: { visibility: 'unlisted' }, done: 'Unlisted: only people with the link can open it.' }) }
          : { label: 'Make public', icon: 'globe', hint: 'People can find it in Explore.', onPress: () => change.mutate({ body: { visibility: 'public' }, done: 'Public: people can find it in Explore.' }) },
        { label: 'Delete', icon: 'trash', destructive: true, onPress: () => setShown('delete') },
      ]
    : [
        { label: 'Report this pack', icon: 'report', onPress: () => setShown('report') },
        { label: `Block @${username}`, icon: 'hide-creator', destructive: true, onPress: () => requireSignIn() && setShown('block') },
      ];

  return (
    <Screen
      scroll
      refreshing={refreshing}
      onRefresh={() => {
        setRefreshing(true);
        void reload().finally(() => setRefreshing(false));
      }}
      style={{ paddingTop: 0 }}
      header={
        <Header
          title="Reel Pack"
          right={
            <>
              {isDraft ? null : <IconButton icon="share" label="Share" onPress={() => setShown('share')} />}
              <IconButton icon="more" label="More actions" onPress={() => setShown('menu')} />
            </>
          }
        />
      }>
      <PackCover pack={pack} style={{ height: 230, borderBottomWidth: 4, borderColor: color.accent }} />
      <View style={{ padding: 16, gap: 16 }}>
        <Text variant="hero">{pack.title}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`By ${pack.creator.display_name || username}`}
          onPress={() => router.push({ pathname: '/profile/[username]', params: { username } })}
          style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', minHeight: 44, gap: 10, opacity: pressed ? 0.6 : 1 })}>
          <Avatar user={pack.creator} size={36} />
          <View style={{ flexShrink: 1 }}>
            <Text variant="smallStrong" numberOfLines={1}>
              {pack.creator.display_name || username}
            </Text>
            <Text variant="caption" color="ink3" numberOfLines={1}>
              @{username}
            </Text>
          </View>
        </Pressable>
        <Text variant="caption" color="ink3">
          {[many(pack.reel_count, 'reel'), runtime.ms && `${formatClock(runtime.ms / 1000)}${runtime.isPartial ? '+' : ''}`, many(pack.views, 'view')].filter(Boolean).join(' · ')}
        </Text>

        {isMine ? <OwnerNote pack={pack} canPublish={canPublish} publishing={change.isPending} onPublish={publish} /> : null}
        {failed ? <Notice tone="danger">{errorText(failed)}</Notice> : null}

        {resume ? (
          <View style={{ gap: 10 }}>
            <Button label={`Resume at reel ${resume.number}`} icon="play" variant="primary" size="lg" onPress={() => play(resume)} />
            <Button label="Start over" icon="redo" onPress={() => play(playAt(pack))} />
          </View>
        ) : (
          <Button label="Play" icon="play" variant="primary" size="lg" disabled={!pack.playable_count} onPress={() => play(playAt(pack))} />
        )}
        <View style={{ flexDirection: 'row', gap: 10 }}>
          <Toggle icon="like" on={pack.liked_by_me} count={pack.likes} label="Like" onPress={() => requireSignIn() && like.mutate({ id: pack.id, on: !pack.liked_by_me })} />
          <Toggle icon="save" on={pack.saved_by_me} count={pack.saves} label="Save" onPress={() => requireSignIn() && save.mutate({ id: pack.id, on: !pack.saved_by_me })} />
        </View>

        {pack.description ? <RichText>{pack.description}</RichText> : null}
        {place || pack.tags.length ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {place ? <Chip label={place} icon="location" disabled={!placeKey} onPress={() => router.push({ pathname: '/explore/location/[key]', params: { key: placeKey } })} /> : null}
            {pack.tags.map((tag) => (
              <Chip key={tag} label={tag} icon="tag" onPress={() => router.push({ pathname: '/explore/tag/[tag]', params: { tag } })} />
            ))}
          </View>
        ) : null}
      </View>

      <Kicker style={{ paddingHorizontal: 16, paddingTop: 8, paddingBottom: 8 }}>In this pack</Kicker>
      <View style={{ borderTopWidth: 1, borderColor: color.rule }}>
        {pack.items.map((item, index) => (
          <PackRow key={item.id} item={item} number={index + 1} radius={radius.sm} onPress={() => play(playAt(pack, index))} />
        ))}
      </View>

      <Menu open={shown === 'menu'} onClose={() => setShown((now) => (now === 'menu' ? null : now))} title={pack.title} items={items} />
      <ShareSheet open={shown === 'share'} onClose={close} target={{ kind: 'pack', id: pack.id, title: pack.title }} />
      <ReportSheet open={shown === 'report'} onClose={close} subject="this pack" target={{ target_type: 'pack', target_id: pack.id }} path={`/packs/${encodeURIComponent(pack.id)}`} />
      <ConfirmDialog open={shown === 'delete'} onClose={close} title="Delete this pack?" body="The reels in it stay on ECHO. The pack itself cannot be brought back." confirmLabel="Delete" destructive onConfirm={remove} />
      <ConfirmDialog
        open={shown === 'block'}
        onClose={close}
        title={`Block @${username}?`}
        body="You will no longer see each other’s reels, comments, packs or messages. They are not told."
        confirmLabel="Block"
        destructive
        onConfirm={blockCreator}
      />
    </Screen>
  );
}

/** Tells the creator who can see the pack, and what is missing. */
function OwnerNote({ pack, canPublish, publishing, onPublish }: { pack: PackDetail; canPublish: boolean; publishing: boolean; onPublish: () => void }) {
  if (pack.status === 'draft') {
    if (!canPublish) return <Notice>Only you can see this draft. Publishing needs at least 3 available reels.</Notice>;
    return (
      <>
        <Notice>Only you can see this draft.</Notice>
        <Button label="Publish" icon="upload" loading={publishing} onPress={onPublish} />
      </>
    );
  }
  if (pack.needs_repair) return <Notice tone="warn">Hidden from Explore until 3 of its reels are available again. The link still works.</Notice>;
  if (pack.visibility === 'unlisted') return <Notice>Unlisted: only people with the link can open it.</Notice>;
  return null;
}

function Toggle({ icon, on, count, label, onPress }: { icon: IconName; on: boolean; count: number; label: string; onPress: () => void }) {
  const { color, radius } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${formatCount(count)}`}
      accessibilityState={{ selected: on }}
      onPress={() => {
        haptic('tap');
        onPress();
      }}
      style={({ pressed }) => ({
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        minHeight: 44,
        borderWidth: 1,
        borderRadius: radius.sm,
        borderColor: on ? color.accent : color.ruleStrong,
        backgroundColor: pressed ? color.pressed : on ? color.accentDim : 'transparent',
      })}>
      <Icon name={icon} size={20} active={on} />
      <Text variant="label">{formatCount(count)}</Text>
    </Pressable>
  );
}

function PackRow({ item: { post, available }, number, radius, onPress }: { item: PackItem; number: number; radius: number; onPress: () => void }) {
  const { color } = useTheme();
  const isHere = available && post;
  const length = post && formatDuration(post.media_type === 'image' ? null : post.duration_ms);
  const detail = isHere ? [`@${post.creator.username}`, ...kindLabels(post), length].filter(Boolean).join(' · ') : 'Removed or hidden';
  const title = isHere ? post.title || 'Untitled' : 'Reel unavailable';
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Reel ${number}, ${title}, ${detail}`}
      accessibilityState={{ disabled: !isHere }}
      disabled={!isHere}
      onPress={onPress}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 84, paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: 1, borderColor: color.rule, backgroundColor: pressed ? color.pressed : 'transparent' })}>
      <Text variant="numeral" color={isHere ? 'accent' : 'ink3'} maxFontSizeMultiplier={1.3} style={{ width: 28 }}>
        {number}
      </Text>
      {isHere ? (
        <Poster post={post} style={{ width: 52, height: 68, borderRadius: radius, borderWidth: 1, borderColor: color.ruleStrong }} />
      ) : (
        <View style={{ width: 52, height: 68, alignItems: 'center', justifyContent: 'center', borderRadius: radius, borderWidth: 1, borderStyle: 'dashed', borderColor: color.ink3 }}>
          <Icon name="none" size={20} color="ink3" accent="ink3" />
        </View>
      )}
      <View style={{ flex: 1, gap: 2 }}>
        <Text variant="bodyStrong" color={isHere ? 'ink' : 'ink3'} numberOfLines={2}>
          {title}
        </Text>
        <Text variant="caption" color="ink3" numberOfLines={2}>
          {detail}
        </Text>
      </View>
      {isHere ? <Icon name="play" size={20} /> : null}
    </Pressable>
  );
}
