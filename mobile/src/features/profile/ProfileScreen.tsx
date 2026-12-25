import { useLocalSearchParams, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { useBlock } from '@/api/engagement';
import { FULL_WIDTH } from '@/features/explore/Grid';
import { ShareSheet } from '@/features/share';
import { ProfileView } from '@/features/profile/ProfileView';
import { cleanName, useProfile } from '@/features/profile/useProfile';
import { useRequireSignIn } from '@/session';
import { ConfirmDialog, EmptyState, ErrorState, Header, IconButton, Loading, Menu, ReportSheet, Screen, Skeleton, errorText, useToast, type MenuItem } from '@/ui';

export function ProfileScreen() {
  const router = useRouter();
  const toast = useToast();
  const requireSignIn = useRequireSignIn();
  const params = useLocalSearchParams<{ username: string; tab?: string }>();
  const { data: profile, blocked, isGone, error, isPending, isFetching, refetch } = useProfile(params.username);
  const block = useBlock();
  const [shown, setShown] = useState<'menu' | 'share' | 'report' | 'block' | null>(null);
  const close = () => setShown(null);
  const username = profile?.username ?? cleanName(params.username);
  // The list of blocked people loses the name at once; the profile is a moment behind.
  const isUnblocking = block.variables?.on === false && (block.isPending || isFetching);

  const blockPerson = async () => {
    await block.mutateAsync({ username, on: true });
    if (router.canGoBack()) router.back();
    else router.replace('/explore');
    toast(`You blocked @${username}.`, {
      label: 'Undo',
      onPress: () => void block.mutateAsync({ username, on: false }).catch((reason) => toast(errorText(reason))),
    });
  };

  const items: MenuItem[] = [
    { label: 'Share profile', icon: 'share', onPress: () => setShown('share') },
    { label: `Report @${username}`, icon: 'report', onPress: () => setShown('report') },
    { label: `Block @${username}`, icon: 'hide-creator', destructive: true, onPress: () => requireSignIn() && setShown('block') },
  ];

  return (
    <Screen
      style={FULL_WIDTH}
      header={
        <Header
          title={`@${username}`}
          right={
            !profile ? null : profile.is_me ? (
              <IconButton icon="share" label="Share profile" onPress={() => setShown('share')} />
            ) : (
              <IconButton icon="more" label="More actions" onPress={() => setShown('menu')} />
            )
          }
        />
      }>
      {profile ? (
        <ProfileView key={profile.id} profile={profile} startTab={params.tab} />
      ) : isPending || isUnblocking ? (
        <ProfileSkeleton />
      ) : blocked ? (
        <EmptyState
          title={`You blocked @${blocked.username}.`}
          body="You do not see each other’s content."
          action={{ label: 'Unblock', onPress: () => block.mutate({ username: blocked.username, on: false }, { onSuccess: () => void refetch(), onError: (reason) => toast(errorText(reason)) }) }}
        />
      ) : isGone ? (
        <EmptyState title="Profile not found." body={`Nobody on ECHO is called @${username}, or the account is closed.`} action={{ label: 'Go to Explore', onPress: () => router.navigate('/explore') }} />
      ) : (
        <ErrorState title="This profile did not load." error={error} onRetry={() => void refetch()} retrying={isFetching} />
      )}
      {profile ? (
        <>
          <Menu open={shown === 'menu'} onClose={() => setShown((now) => (now === 'menu' ? null : now))} title={`@${username}`} items={items} />
          <ShareSheet open={shown === 'share'} onClose={close} target={{ kind: 'profile', id: username, title: profile.display_name || username }} />
          <ReportSheet open={shown === 'report'} onClose={close} subject={`@${username}`} target={{ target_type: 'user', target_id: profile.id }} path={`/profile/${encodeURIComponent(username)}`} />
          <ConfirmDialog
            open={shown === 'block'}
            onClose={close}
            title={`Block @${username}?`}
            body="You will no longer see each other’s reels, comments, packs or messages. You also stop following each other. They are not told. Settings has the list of accounts you blocked."
            confirmLabel="Block"
            destructive
            onConfirm={blockPerson}
          />
        </>
      ) : null}
    </Screen>
  );
}

export function ProfileSkeleton() {
  return (
    <Loading label="Loading the profile" style={{ padding: 16, paddingTop: 20, gap: 18 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
        <Skeleton width={84} height={84} />
        <View style={{ flex: 1, gap: 8 }}>
          <Skeleton width="70%" height={26} />
          <Skeleton width="40%" height={16} />
        </View>
      </View>
      <Skeleton height={48} />
      <Skeleton height={52} />
      <Skeleton height={44} />
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <Skeleton height={240} style={{ flex: 1 }} />
        <Skeleton height={180} style={{ flex: 1 }} />
      </View>
    </Loading>
  );
}
