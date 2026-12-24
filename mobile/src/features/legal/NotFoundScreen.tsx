import { usePathname, useRouter } from 'expo-router';
import { Button, EmptyState, Header, Screen, Text } from '@/ui';
import { View } from 'react-native';

/** An address the app has no page for. */
export function NotFoundScreen() {
  const router = useRouter();
  const path = usePathname();
  return (
    <Screen scroll header={<Header title="Page not found" />}>
      <EmptyState title="There is nothing at this address." body="The link may be old or mistyped." style={{ paddingBottom: 12 }} />
      <View style={{ paddingHorizontal: 24, gap: 20 }}>
        <Text variant="caption" color="ink3" selectable>
          {path}
        </Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
          <Button label="Go to reels" variant="primary" onPress={() => router.replace('/reels')} />
          <Button label="Search Explore" onPress={() => router.replace('/explore')} />
        </View>
      </View>
    </Screen>
  );
}
