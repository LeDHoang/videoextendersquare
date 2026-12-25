import { useRouter, type Href } from 'expo-router';
import { Linking } from 'react-native';

import { richParts } from '@/features/profile/richParts';
import { parseLink } from '@/lib/links';
import { Text } from '@/ui';

/** ECHO's own pages open in the app, any other site in the phone's browser. */
export function useOpenLink() {
  const router = useRouter();
  return (url: string) => {
    const target = parseLink(url);
    if (target?.kind === 'app') router.push(target.path as Href);
    else if (/^https?:\/\//i.test(url)) Linking.openURL(url).catch(() => {});
  };
}

/** What a person wrote about themselves or a pack, with its tags, names and links to tap. */
export function RichText({ children }: { children: string }) {
  const router = useRouter();
  const openLink = useOpenLink();
  return (
    <Text>
      {richParts(children).map((part, index) => {
        if (part.kind === 'text') return part.text;
        const open = () => {
          if (part.kind === 'link') openLink(part.url);
          else if (part.kind === 'tag') router.push({ pathname: '/explore/tag/[tag]', params: { tag: part.name } });
          else router.push({ pathname: '/profile/[username]', params: { username: part.name } });
        };
        return (
          <Text key={index} variant="bodyStrong" color="accent" accessibilityRole="link" onPress={open}>
            {part.text}
          </Text>
        );
      })}
    </Text>
  );
}
