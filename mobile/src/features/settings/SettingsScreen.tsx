import Constants from 'expo-constants';
import { nativeApplicationVersion, nativeBuildVersion } from 'expo-application';
import { useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { setPlayerSettings, usePlayerSettings } from '@/features/reels/settings';
import { useSession } from '@/session';
import { useThemePreference } from '@/theme';
import { Avatar, Button, ConfirmDialog, Header, ListRow, Screen, Switch, Tabs, useToast } from '@/ui';
import { Section } from './parts';
import { clearMedia } from './storage';

export function SettingsScreen() {
  const router = useRouter();
  const toast = useToast();
  const { user, status, signOut } = useSession();
  const [preference, setPreference] = useThemePreference();
  const player = usePlayerSettings();
  const [leaving, setLeaving] = useState(false);

  const clear = () =>
    clearMedia().then(
      (all) => toast(all ? 'Pictures and videos are cleared.' : 'Pictures are cleared. The videos go when you open ECHO the next time.'),
      () => toast('ECHO could not clear everything. Try again later.'),
    );

  return (
    <Screen scroll header={<Header title="Settings" />} style={{ gap: 32 }}>
      {user ? (
        <>
          <Section title="Account">
            <ListRow title={user.display_name || user.username} subtitle={`@${user.username}, edit profile`} leading={<Avatar user={user} size={44} />} onPress={() => router.push('/settings/profile')} />
            <ListRow title="Email" subtitle={user.email} icon="mail" onPress={() => router.push('/settings/email')} />
            <ListRow title="Password" icon="lock" onPress={() => router.push('/settings/password')} />
            <ListRow title="Signed-in devices" icon="device" onPress={() => router.push('/settings/devices')} />
            <ListRow title="Your data" icon="download" onPress={() => router.push('/settings/data')} />
          </Section>
          <Section title="Privacy and notifications">
            <ListRow title="Blocked accounts" icon="hide-creator" onPress={() => router.push('/settings/blocked')} />
            <ListRow title="Notifications" icon="bell" onPress={() => router.push('/settings/notifications')} />
          </Section>
        </>
      ) : status === 'signedOut' ? (
        <View style={{ gap: 10, paddingHorizontal: 16 }}>
          <Button label="Sign in" variant="primary" size="lg" onPress={() => router.push('/login')} />
          <Button label="Create an account" size="lg" onPress={() => router.push('/signup')} />
        </View>
      ) : null}
      <Section title="Appearance">
        <Tabs
          variant="segment"
          label="Appearance"
          items={[
            { key: 'system', label: 'Like the phone' },
            { key: 'light', label: 'Light' },
            { key: 'dark', label: 'Dark' },
          ]}
          value={preference}
          onChange={setPreference}
          style={{ marginHorizontal: 16, marginTop: 14 }}
        />
      </Section>
      <Section title="Reels">
        <Switch label="Sound" hint="Off: reels play silently until you turn it on." value={!player.muted} onChange={(on) => setPlayerSettings({ muted: !on })} />
        <Switch label="Go on to the next reel" hint="When one ends. Off: it plays again." value={player.auto} onChange={(auto) => setPlayerSettings({ auto })} />
        <Switch label="Captions" hint="Where a reel has them." value={player.captions} onChange={(captions) => setPlayerSettings({ captions })} />
        <Switch label="Turn the view with the phone" hint="When you look around in a 180° or 360° reel." value={player.motion} onChange={(motion) => setPlayerSettings({ motion })} />
      </Section>
      <Section title="Storage">
        <ListRow title="Clear pictures and videos" subtitle="Frees space on this phone. They load again when you look at them." icon="trash" trailing={null} onPress={() => void clear()} />
      </Section>
      <Section title="Help">
        <ListRow title="Support" subtitle="Questions, reports, appeals" icon="help" onPress={() => router.push('/support')} />
        <ListRow title="Community rules" onPress={() => router.push('/rules')} />
        <ListRow title="Terms of Service" onPress={() => router.push('/terms')} />
        <ListRow title="Privacy Policy" onPress={() => router.push('/privacy')} />
        <ListRow title="About ECHO" value={VERSION} onPress={() => router.push('/about')} />
      </Section>
      {user ? (
        <Section title="Leave">
          <ListRow title="Sign out" icon="logout" trailing={null} onPress={() => setLeaving(true)} />
          <ListRow title="Delete account" icon="trash" destructive onPress={() => router.push('/settings/delete-account')} />
        </Section>
      ) : null}
      <ConfirmDialog
        open={leaving}
        onClose={() => setLeaving(false)}
        title="Sign out?"
        body="Messages and uploads that have not gone out yet stay on this phone. They wait until you sign in with this account again."
        confirmLabel="Sign out"
        onConfirm={() => signOut().then(() => toast('You are signed out.'))}
      />
    </Screen>
  );
}

const VERSION = `${nativeApplicationVersion ?? Constants.expoConfig?.version}${nativeBuildVersion ? ` (${nativeBuildVersion})` : ''}`;
