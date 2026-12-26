import Constants from 'expo-constants';
import { nativeApplicationVersion, nativeBuildVersion } from 'expo-application';
import { useRouter } from 'expo-router';
import { View } from 'react-native';
import { EchoMark } from '@/icons';
import { Header, Kicker, ListRow, Rule, Screen, Text } from '@/ui';

// The site's About page (web/src/pages/aboutText.js) without what the app must not say: prices, and where credits are sold.
const SECTIONS = [
  [
    'What you can do on ECHO',
    'Watch and share reels from creators around the world. Follow people, like, comment and send reels in messages. Collect your favourite reels into Reel Packs.',
  ],
  [
    'Spatial and VR video',
    'Many reels on ECHO are 360°, VR180 or 3D: in a headset they fill your view, and 3D ones have real depth. On your phone they play as normal reels, and you can look around inside a 180° or 360° reel.',
  ],
  ['Make your own', 'Upload a VR180, 360°, 3D or flat clip or photo and post it as it is, for free. Or let AI extend it to another shape, or build a 4K 180° video from it, with your ECHO credits.'],
  ['Watch in VR', 'Open echomultiverse.com in the browser of a Meta Quest and choose VR on any reel. There is no app to install.'],
] as const;

const QUESTIONS = [
  ['Do I need a VR headset?', 'No. Every reel plays on a phone or computer. A Meta Quest lets you watch 3D, VR180 and 360° reels in full.'],
  ['What is VR180?', 'A video that covers the half of the world in front of you. In a headset you can look around inside it.'],
  ['Who can see my posts?', 'Public posts, profiles and Reel Packs can be seen by anyone and found by search engines and AI services. Private posts are not listed anywhere.'],
  ['Is ECHO Multiverse the same as Echo VR?', 'No. Echo VR, also known as Echo Arena, was a VR sports game that closed in 2023.'],
] as const;

export function AboutScreen() {
  const router = useRouter();
  const version = nativeApplicationVersion ?? Constants.expoConfig?.version;
  return (
    <Screen scroll header={<Header title="About ECHO" />}>
      <View style={{ paddingHorizontal: 16, gap: 28 }}>
        <View style={{ gap: 14 }}>
          <EchoMark size={72} />
          <Text variant="hero">ECHO Multiverse</Text>
          <Rule variant="double" />
          <Text>
            ECHO Multiverse, or ECHO for short, is a social media site for VR180, 360° and 3D video. Post your clips for free, share them with a link, and watch on your phone or
            inside VR on a Meta Quest.
          </Text>
        </View>
        {SECTIONS.map(([title, text]) => (
          <View key={title} style={{ gap: 6 }}>
            <Text variant="heading">{title}</Text>
            <Text color="ink2">{text}</Text>
          </View>
        ))}
        <View style={{ gap: 18 }}>
          <Kicker>Questions</Kicker>
          {QUESTIONS.map(([question, answer]) => (
            <View key={question} style={{ gap: 4 }}>
              <Text variant="bodyStrong">{question}</Text>
              <Text color="ink2">{answer}</Text>
            </View>
          ))}
        </View>
      </View>
      <View style={{ marginTop: 32 }}>
        <Rule />
        <ListRow title="Terms of Service" onPress={() => router.push('/terms')} />
        <ListRow title="Privacy Policy" onPress={() => router.push('/privacy')} />
        <ListRow title="Community rules" onPress={() => router.push('/rules')} />
        <ListRow title="Support" onPress={() => router.push('/support')} />
      </View>
      <Text variant="caption" color="ink3" selectable style={{ padding: 16 }}>
        Version {version}
        {nativeBuildVersion ? ` (${nativeBuildVersion})` : ''}
      </Text>
    </Screen>
  );
}
