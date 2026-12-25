import * as Application from 'expo-application';
import { useEffect, useState, type PropsWithChildren } from 'react';
import { Linking, Platform, View } from 'react-native';

import { useUpdateRequired } from '@/api/config';
import { checkAge } from '@/session';
import { useTheme } from '@/theme';
import { Button, Rule, Screen, Text } from '@/ui';

// Without the app's own number, which App Store Connect gives out, this opens the store and not the app's page.
const STORE = Platform.select({ android: `market://details?id=${Application.applicationId}`, default: 'itms-apps://apps.apple.com/' });
const AGE_WAIT_MS = 5000;

/** Stands around the whole app: it stays shut for a child, and for a version the server no longer works with. */
export function AppGate({ children }: PropsWithChildren) {
  const { color } = useTheme();
  const [age, setAge] = useState<'asking' | 'child' | 'fine'>('asking');
  const isOld = useUpdateRequired();

  useEffect(() => {
    // A store that does not answer must not keep the app shut.
    const timer = setTimeout(() => setAge('fine'), AGE_WAIT_MS);
    void checkAge().then((answer) => {
      clearTimeout(timer);
      setAge(answer === 'under-13' ? 'child' : 'fine');
    });
    return () => clearTimeout(timer);
  }, []);

  if (age === 'asking') return <View style={{ flex: 1, backgroundColor: color.bg }} />;
  if (age === 'child') return <Shut title="ECHO is for people 13 and older." />;
  if (isOld) {
    return (
      <Shut title="This edition is out of print." body="ECHO has moved on, and this version of the app no longer works with it. Update it to go on.">
        <Button label="Update ECHO" variant="primary" size="lg" onPress={() => void Linking.openURL(STORE).catch(() => {})} />
      </Shut>
    );
  }
  return children;
}

function Shut({ title, body, children }: PropsWithChildren<{ title: string; body?: string }>) {
  return (
    <Screen padded style={{ justifyContent: 'center', gap: 16 }}>
      <Rule variant="ink" />
      <Text variant="voice">{title}</Text>
      {body ? <Text color="ink2">{body}</Text> : null}
      <Rule />
      {children}
    </Screen>
  );
}
