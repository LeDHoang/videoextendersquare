import type { ReactNode } from 'react';
import { View } from 'react-native';

import { Header, Rule, Screen, Text } from '@/ui';

type AuthPageProps = {
  /** The task, in the bar at the top. */
  title: string;
  /** What the page says. */
  lead: string;
  body?: string;
  onBack?: () => void;
  children?: ReactNode;
};

/** The frame of every sign-in page. */
export function AuthPage({ title, lead, body, onBack, children }: AuthPageProps) {
  return (
    <Screen scroll padded header={<Header title={title} onBack={onBack} />} style={{ gap: 20 }}>
      <View style={{ gap: 10 }}>
        <Text variant="voice">{lead}</Text>
        <Rule variant="double" />
        {body ? <Text color="ink2">{body}</Text> : null}
      </View>
      {children}
    </Screen>
  );
}

/** The other way to go, under the form. */
export function AuthFoot({ children }: { children: ReactNode }) {
  return (
    <View style={{ gap: 10, marginTop: 8 }}>
      <Rule />
      {children}
    </View>
  );
}
