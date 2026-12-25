import type { StyleProp, ViewStyle } from 'react-native';

import type { useFollow } from '@/api/engagement';
import type { PublicUser } from '@/api/types';
import { askForNotifications } from '@/features/notifications/permission';
import { useRequireSignIn } from '@/session';
import { Button, haptic } from '@/ui';

type FollowButtonProps = {
  user: Pick<PublicUser, 'username' | 'is_following'>;
  /** From the screen, which also shows why a follow failed. */
  follow: ReturnType<typeof useFollow>;
  size?: 'sm' | 'md';
  style?: StyleProp<ViewStyle>;
};

export function FollowButton({ user, follow, size = 'sm', style }: FollowButtonProps) {
  const requireSignIn = useRequireSignIn();
  const { username, is_following: on } = user;
  const toggle = () => {
    if (!requireSignIn()) return;
    haptic('tap');
    follow.mutate({ username, on: !on }, { onSuccess: () => void (on || askForNotifications()) });
  };
  return <Button label={on ? 'Following' : 'Follow'} icon={on ? 'check' : 'follow'} variant={on ? 'outline' : 'primary'} size={size} hint={on ? `Stops following @${username}` : `Follows @${username}`} onPress={toggle} style={style} />;
}
