import type { BottomTabBarProps } from 'expo-router/js-tabs';
import type { ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import { Icon, type IconName } from '@/icons';
import { DarkIsland, useTheme } from '@/theme';
import { Avatar, type AvatarUser } from './Avatar';
import { Badge } from './Badge';
import { Text } from './Text';

type TabBarProps = BottomTabBarProps & {
  icons: Record<string, IconName>;
  /** The last tab shows their portrait. */
  user: AvatarUser | null;
  /** The route whose page is the dark player: the bar goes dark with it. */
  darkRoute: string;
  /** Stands on the bar, on every tab. */
  above?: ReactNode;
};

/** Built here because the system's own tab bars take neither two-tone icons nor a portrait. */
export function TabBar({ darkRoute, above, ...props }: TabBarProps) {
  const bar = (
    <>
      {above}
      <Bar {...props} />
    </>
  );
  return props.state.routes[props.state.index].name === darkRoute ? <DarkIsland>{bar}</DarkIsland> : bar;
}

function Bar({ state, descriptors, emitter, navigateToTab, insets, icons, user }: Omit<TabBarProps, 'darkRoute' | 'above'>) {
  const { color } = useTheme();
  return (
    <View accessibilityRole="tablist" style={{ flexDirection: 'row', paddingBottom: insets.bottom, borderTopWidth: 1, borderColor: color.rule, backgroundColor: color.bg }}>
      {state.routes.map((route, index) => {
        const { title, tabBarBadge, tabBarAccessibilityLabel } = descriptors[route.key].options;
        const on = index === state.index;
        const isMe = index === state.routes.length - 1;
        return (
          <Pressable
            key={route.key}
            accessibilityRole="tab"
            accessibilityLabel={tabBarAccessibilityLabel ?? title}
            accessibilityState={{ selected: on }}
            // The label stays small, so a long press shows it large to people who need big type (iOS).
            accessibilityShowsLargeContentViewer
            accessibilityLargeContentTitle={title}
            onPress={() => {
              const event = emitter.emit({ type: 'tabPress', target: route.key, canPreventDefault: true });
              if (!on && !event.defaultPrevented) navigateToTab(route.key);
            }}
            style={({ pressed }) => ({ flex: 1, height: 56, alignItems: 'center', justifyContent: 'center', gap: 3, opacity: pressed ? 0.6 : 1 })}>
            {on ? <View style={{ position: 'absolute', top: -1, width: 32, height: 3, backgroundColor: color.accent }} /> : null}
            <View>
              {isMe && user ? <Avatar user={user} size={26} /> : <Icon name={isMe ? 'profile' : icons[route.name]} size={26} color={on ? 'ink' : 'ink3'} accent={on ? 'accent' : 'ink3'} />}
              <View style={{ position: 'absolute', top: -5, left: 15 }}>
                <Badge count={typeof tabBarBadge === 'number' ? tabBarBadge : 0} />
              </View>
            </View>
            <Text variant="smallStrong" color={on ? 'ink' : 'ink3'} maxFontSizeMultiplier={1.15} numberOfLines={1} style={{ fontSize: 12, lineHeight: 15 }}>
              {title}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}
