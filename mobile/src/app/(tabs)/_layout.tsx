import { Tabs } from 'expo-router/js-tabs';
import { useUnreadTotal } from '@/features/messages/MessagesProvider';
import { TermsBar } from '@/features/settings/TermsNoticeScreen';
import { useSession } from '@/session';
import { TabBar } from '@/ui/TabBar';

const icons = { 'reels/index': 'reels', 'explore/index': 'compass', upload: 'upload', 'messages/index': 'message' } as const;

export default function TabsLayout() {
  const { user } = useSession();
  const unread = useUnreadTotal();
  return (
    <Tabs screenOptions={{ headerShown: false }} tabBar={(props) => <TabBar {...props} icons={icons} user={user} darkRoute="reels/index" above={<TermsBar />} />}>
      <Tabs.Screen name="reels/index" options={{ title: 'Reels' }} />
      <Tabs.Screen name="explore/index" options={{ title: 'Explore' }} />
      <Tabs.Screen name="upload" options={{ title: 'Upload' }} />
      <Tabs.Screen name="messages/index" options={{ title: 'Messages', tabBarBadge: unread, tabBarAccessibilityLabel: unread ? `Messages, ${unread} unread` : 'Messages' }} />
      <Tabs.Screen name="me" options={{ title: user ? 'Me' : 'Sign in' }} />
    </Tabs>
  );
}
