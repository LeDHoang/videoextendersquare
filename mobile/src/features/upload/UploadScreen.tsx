import { Image } from 'expo-image';
import { router } from 'expo-router';
import { Pressable, View } from 'react-native';

import { mediaUrl } from '@/api/client';
import { Icon } from '@/icons';
import { useSession } from '@/session';
import { useTheme } from '@/theme';
import { Button, EmptyState, Header, Kicker, Loading, Notice, ProgressBar, Rule, Screen, Text } from '@/ui';

import { queue } from './queue';
import { statusOf } from './status';
import type { UploadPost } from './types';
import { useLine, useUploads } from './UploadQueue';
import { usePick } from './usePick';

const open = (key: string, refused: string[] = []) => router.push({ pathname: '/upload/[key]', params: { key, ...(refused.length ? { refused: refused.join('\n') } : {}) } });

export function UploadScreen() {
  const { status } = useSession();
  const { account } = useUploads();
  return (
    <Screen scroll={status === 'signedIn'} header={<Header masthead title="Upload" />}>
      {status === 'signedOut' ? (
        <EmptyState title="Every reel starts with someone’s eyes." body="Sign in to post your photos and videos: flat, spatial, 180° or 360°." action={{ label: 'Sign in', onPress: () => router.push('/login') }} />
      ) : account ? (
        <SignedIn />
      ) : (
        <Loading label="Loading your uploads" />
      )}
    </Screen>
  );
}

function SignedIn() {
  const { posts } = useUploads();
  const { start, picking, refused, limits } = usePick((files, left) => open(queue.add(files), left));
  const drafts = posts.filter((post) => post.phase === 'editing');
  const sent = posts.filter((post) => post.phase !== 'editing');
  return (
    <View style={{ gap: 24 }}>
      <View style={{ paddingHorizontal: 16, gap: 12 }}>
        <Text variant="voice">What did you see?</Text>
        <Button label="Choose from library" icon="image" variant="primary" size="lg" loading={picking === 'library'} disabled={picking !== null} onPress={() => start('library')} />
        <Button label="Choose from files" icon="stack" size="lg" loading={picking === 'files'} disabled={picking !== null} onPress={() => start('files')} />
        <Text variant="small" color="ink3" accessibilityLiveRegion="polite">
          {picking
            ? 'Getting it from your phone. A file that is only in the cloud takes a while.'
            : `One video, or up to 10 photos.${limits ? ` Photos up to ${limits.image_mb} MB, videos up to ${limits.video_mb} MB.` : ''} Use files for a 360° camera.`}
        </Text>
        {refused.length ? <Notice tone="danger">{refused.join('\n')}</Notice> : null}
      </View>
      {sent.length ? <Section title="On their way" posts={sent} /> : null}
      {drafts.length ? <Section title="Not posted yet" posts={drafts} /> : null}
      {posts.length ? null : <Steps />}
    </View>
  );
}

const STEPS = [
  ['Choose', 'The original file goes up, so 3D and 360° stay as they are.'],
  ['Describe', 'Give it a title while it sends. You need not wait.'],
  ['Post', 'It goes out as soon as it is there, also after a bad connection.'],
];

function Steps() {
  return (
    <View style={{ paddingHorizontal: 16 }}>
      <Rule variant="ink" />
      {STEPS.map(([title, body], index) => (
        <View key={title} accessible>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 16, paddingVertical: 14 }}>
            <Text variant="numeral" color="accent" style={{ width: 28 }}>
              {index + 1}
            </Text>
            <View style={{ flex: 1, gap: 2 }}>
              <Text variant="bodyStrong">{title}</Text>
              <Text variant="small" color="ink2">
                {body}
              </Text>
            </View>
          </View>
          <Rule />
        </View>
      ))}
    </View>
  );
}

function Section({ title, posts }: { title: string; posts: UploadPost[] }) {
  return (
    <View>
      <Kicker style={{ paddingHorizontal: 16, paddingBottom: 8 }}>{title}</Kicker>
      <Rule />
      {posts.map((post) => (
        <Row key={post.key} post={post} />
      ))}
    </View>
  );
}

function Row({ post }: { post: UploadPost }) {
  const { color, radius } = useTheme();
  const { sent } = useUploads();
  const { text, share, needsPerson } = statusOf(post, sent, useLine());
  const [cover] = post.files;
  const title = post.form.title.trim() || 'No title yet';
  const picture = mediaUrl(post.posterUrl) ?? (cover.kind === 'image' ? cover.uri : null);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${title}. ${text}${share === null ? '' : `. ${Math.round(share * 100)} percent`}`}
      onPress={() => open(post.key)}
      style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderColor: color.rule, backgroundColor: pressed ? color.pressed : 'transparent' })}>
      <View style={{ width: 60, height: 60, alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: radius.sm, backgroundColor: color.surface3 }}>
        <Icon name={cover.kind} size={24} color="ink3" accent="ink3" />
        {picture ? <Image source={picture} contentFit="cover" style={{ position: 'absolute', inset: 0 }} /> : null}
        {post.files.length > 1 ? (
          <Text variant="caption" color="onMedia" style={{ position: 'absolute', right: 0, bottom: 0, paddingHorizontal: 5, backgroundColor: color.mediaScrim }}>
            {post.files.length}
          </Text>
        ) : null}
      </View>
      <View style={{ flex: 1, gap: 4 }}>
        <Text variant="bodyStrong" color={post.form.title.trim() ? 'ink' : 'ink3'} numberOfLines={1}>
          {title}
        </Text>
        <Text variant="small" color={needsPerson ? 'danger' : 'ink2'} numberOfLines={3}>
          {text}
        </Text>
        {share === null ? null : <ProgressBar value={share} label="Sending" />}
      </View>
      <Icon name={post.live === 'live' ? 'check' : needsPerson ? 'alert' : 'chevron-right'} size={18} color={needsPerson ? 'danger' : 'ink3'} accent={needsPerson ? 'danger' : 'accent'} />
    </Pressable>
  );
}
