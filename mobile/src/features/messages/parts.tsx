import { useRouter } from 'expo-router';
import { useSyncExternalStore } from 'react';
import { AppState, StyleSheet, View } from 'react-native';

import { EchoMark, Icon } from '@/icons';
import { useTheme } from '@/theme';
import { EmptyState, Text } from '@/ui';

import { useMessaging } from './MessagesProvider';

export function SignedOut() {
  const router = useRouter();
  return (
    <EmptyState
      title="Say it with a reel."
      body="Sign in to write to people and to see what they send you."
      action={{ label: 'Sign in', onPress: () => router.push('/login') }}
    />
  );
}

/** Tells why nothing arrives, and that nothing gets lost. */
export function OfflineStrip() {
  const { color } = useTheme();
  if (!useMessaging().offline) return null;
  return (
    <View accessibilityLiveRegion="polite" style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 8, backgroundColor: color.surface2, borderBottomWidth: 1, borderColor: color.rule }}>
      <Icon name="cloud" size={18} color="ink3" accent="ink3" />
      <Text variant="small" color="ink2" style={{ flex: 1 }}>No connection. What you write goes out when it is back.</Text>
    </View>
  );
}

/** Hides messages in the app switcher, which shows a picture of the app as it was left. */
export function PrivacyCover() {
  const { color } = useTheme();
  const state = useSyncExternalStore(
    (changed) => {
      const subscription = AppState.addEventListener('change', changed);
      return () => subscription.remove();
    },
    () => AppState.currentState,
    () => 'active' as const,
  );
  if (state !== 'inactive' && state !== 'background') return null;
  return (
    <View style={[StyleSheet.absoluteFill, { alignItems: 'center', justifyContent: 'center', backgroundColor: color.bg }]}>
      <EchoMark size={72} />
    </View>
  );
}
