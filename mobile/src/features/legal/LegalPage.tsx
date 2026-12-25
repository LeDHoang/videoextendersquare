import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useRef } from 'react';
import { View } from 'react-native';
import type { KeyboardAwareScrollViewRef } from 'react-native-keyboard-controller';
import { useTheme } from '@/theme';
import { Header, Rule, Screen, Text } from '@/ui';
import type { Inline, LegalText } from './text';

/** A page of the site as a place in the app: "/privacy#privacy-cookies" scrolls to that section. */
function place(to: string): Href {
  const [path, section] = to.split('#');
  return (section ? { pathname: path, params: { section } } : path) as Href;
}

function Line({ parts }: { parts: Inline[] }) {
  const router = useRouter();
  return parts.map((part, index) => {
    if (typeof part === 'string') return part;
    const { text, to, bold, blank } = part;
    if (to) {
      return (
        <Text key={index} variant="bodyStrong" color="accent" accessibilityRole="link" onPress={() => router.push(place(to))} style={{ textDecorationLine: 'underline' }}>
          {text}
        </Text>
      );
    }
    return (
      <Text key={index} variant={bold ? 'bodyStrong' : 'body'} color={blank ? 'warn' : 'ink'}>
        {text}
      </Text>
    );
  });
}

/** Terms, Privacy and Rules: the site's words (text.ts) set in the app's type. */
export function LegalPage({ title, text }: { title: string; text: LegalText }) {
  const { color } = useTheme();
  const { section: wanted } = useLocalSearchParams<{ section?: string }>();
  const scroller = useRef<KeyboardAwareScrollViewRef>(null);

  return (
    <Screen scroll scrollRef={scroller} padded header={<Header title={title} />}>
      <View style={{ gap: 10, marginBottom: 26 }}>
        <Text variant="hero">{title}</Text>
        <Text variant="kicker" color="ink3">
          <Line parts={text.kicker} />
        </Text>
        <Rule variant="double" />
      </View>
      {text.sections.map(({ id, title: heading, blocks }) => (
        <View
          key={id}
          style={{ gap: 12, marginBottom: 30 }}
          onLayout={(event) => {
            if (id === wanted) scroller.current?.scrollTo({ y: event.nativeEvent.layout.y - 12, animated: false });
          }}>
          <Text variant="heading">{heading}</Text>
          {blocks.map((block, index) =>
            block.p ? (
              <Text key={index} color="ink2" selectable>
                <Line parts={block.p} />
              </Text>
            ) : (
              <View key={index} style={{ gap: 9 }}>
                {block.list.map((item, at) => (
                  <View key={at} style={{ flexDirection: 'row', gap: 12 }}>
                    <View style={{ width: 6, height: 6, marginTop: 9, backgroundColor: color.accent }} />
                    <Text color="ink2" selectable style={{ flex: 1 }}>
                      <Line parts={item} />
                    </Text>
                  </View>
                ))}
              </View>
            ),
          )}
        </View>
      ))}
    </Screen>
  );
}
