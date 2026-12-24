import { useState, type ReactNode } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { ApiError } from '@/api/client';
import { EchoMark, Icon, type IconName } from '@/icons';
import { art } from '@/icons/art';
import { DarkIsland, useTheme, useThemePreference, type ColorName, type ThemePreference, type TypeVariant } from '@/theme';
import {
  Avatar,
  Badge,
  Button,
  Checkbox,
  Chip,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Field,
  Header,
  IconButton,
  Kicker,
  ListRow,
  Loading,
  Menu,
  Notice,
  ProgressBar,
  Rule,
  Screen,
  SearchField,
  Sheet,
  Skeleton,
  Switch,
  Tabs,
  Text,
  useToast,
} from '@/ui';

const person = { username: 'bao.tran', display_name: 'Bảo Trân', avatar_color: '#f3d34a' };
const swatches: ColorName[] = ['bg', 'surface', 'surface2', 'surface3', 'pressed', 'rule', 'ruleStrong', 'ink', 'ink2', 'ink3', 'accent', 'accentDim', 'spot', 'success', 'warn', 'danger'];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ gap: 14, marginBottom: 36 }}>
      <Kicker>{title}</Kicker>
      {children}
    </View>
  );
}

function Row({ children, gap = 10 }: { children: ReactNode; gap?: number }) {
  return <View style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap }}>{children}</View>;
}

export function GalleryScreen() {
  const { color, type } = useTheme();
  const [preference, setPreference] = useThemePreference();
  const toast = useToast();
  const [open, setOpen] = useState<'sheet' | 'tall' | 'form' | 'menu' | 'confirm' | 'fails' | null>(null);
  const close = () => setOpen(null);
  const [tab, setTab] = useState('reels');
  const [liked, setLiked] = useState(true);
  const [on, setOn] = useState(true);
  const [agreed, setAgreed] = useState(false);
  const [text, setText] = useState('');
  const [query, setQuery] = useState('dawn');
  const [bio, setBio] = useState('Sunsets over the West Lake, shot in 360.');

  return (
    <Screen
      scroll
      padded
      header={<Header masthead title="Gallery" right={<IconButton icon="more" label="More" onPress={() => setOpen('menu')} />} />}>
      <Section title="Theme">
        <Tabs
          variant="segment"
          label="Theme"
          items={(['system', 'light', 'dark'] satisfies ThemePreference[]).map((key) => ({ key, label: key[0].toUpperCase() + key.slice(1) }))}
          value={preference}
          onChange={setPreference}
        />
        <Row gap={6}>
          {swatches.map((name) => (
            <View key={name} style={{ width: 82, gap: 4 }}>
              <View style={{ height: 34, borderWidth: 1, borderColor: color.rule, backgroundColor: color[name] }} />
              <Text variant="caption" color="ink3" numberOfLines={1}>
                {name}
              </Text>
            </View>
          ))}
        </Row>
      </Section>

      <Section title="Type">
        {(Object.keys(type) as TypeVariant[]).map((name) => (
          <View key={name} style={{ gap: 2 }}>
            <Text variant="caption" color="ink3">
              {name}
            </Text>
            <Text variant={name}>{name === 'numeral' ? '1,284,907' : 'Đêm Hà Nội, a night in 360'}</Text>
          </View>
        ))}
      </Section>

      <Section title="Rules">
        <Rule />
        <Rule variant="ink" />
        <Rule variant="double" />
        <Rule variant="accent" />
      </Section>

      <Section title="Buttons">
        <Row>
          <Button label="Publish" variant="primary" icon="upload" onPress={() => toast('Published.')} />
          <Button label="Follow" onPress={() => {}} />
          <Button label="Not now" variant="quiet" onPress={() => {}} />
          <Button label="Delete" variant="danger" icon="trash" onPress={() => {}} />
        </Row>
        <Row>
          <Button label="Small" size="sm" onPress={() => {}} />
          <Button label="Small" size="sm" variant="primary" icon="follow" onPress={() => {}} />
          <Button label="Saving" variant="primary" loading onPress={() => {}} />
          <Button label="Off" disabled onPress={() => {}} />
        </Row>
        <Button label="Create account" size="lg" variant="primary" onPress={() => {}} />
        <Row>
          <IconButton icon="share" label="Share" onPress={() => {}} />
          <IconButton icon="settings" label="Settings, 3 new" badge={3} onPress={() => {}} />
          <IconButton variant="key" icon="like" label="Like" active={liked} onPress={() => setLiked(!liked)} />
          <IconButton variant="key" icon="save" label="Save" active={liked} onPress={() => setLiked(!liked)} />
          <IconButton variant="key" icon="comment" label="Comments" onPress={() => {}} />
          <IconButton variant="key" icon="sound-mute" label="Sound" disabled onPress={() => {}} />
          <View style={{ backgroundColor: '#7a8c93', padding: 4 }}>
            <IconButton variant="media" icon="edit" label="Edit" onPress={() => {}} />
          </View>
        </Row>
      </Section>

      <Section title="Chips, badges, tabs">
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginHorizontal: -16 }} contentContainerStyle={{ gap: 8, paddingHorizontal: 16 }}>
          <Chip label="All" selected onPress={() => {}} />
          <Chip label="360" icon="dome" onPress={() => {}} />
          <Chip label="#sunset" count={128} onPress={() => {}} />
          <Chip label="Hà Nội" icon="location" onPress={() => {}} />
          <Chip label="travel" removable onPress={() => {}} />
          <Chip label="Off" disabled onPress={() => {}} />
        </ScrollView>
        <Row>
          <Badge count={3} />
          <Badge count={128} />
          <Badge label="New" tone="spot" />
          <Badge label="Draft" tone="plain" />
          <Badge label="360" tone="media" />
          <Badge label="4K" tone="ink" />
        </Row>
        <Tabs
          label="Profile sections"
          style={{ marginHorizontal: -16 }}
          items={[
            { key: 'reels', label: 'Reels', count: 24 },
            { key: 'packs', label: 'Packs', count: 3 },
            { key: 'saved', label: 'Saved' },
            { key: 'liked', label: 'Liked' },
            { key: 'history', label: 'History' },
          ]}
          value={tab}
          onChange={setTab}
        />
      </Section>

      <Section title="Fields">
        <SearchField label="Search people, tags and reels" placeholder="People, tags, reels" value={query} onChangeText={setQuery} />
        <Field label="Display name" value={text} onChangeText={setText} placeholder="Bảo Trân" hint="What people see on your reels." />
        <Field label="Username" value="bao tran" prefix="@" error="Letters, numbers, dots and underscores only." />
        <Field label="Password" secret value="correct horse" aside={<Text variant="smallStrong" color="accent">Forgot it?</Text>} />
        <Field label="Bio" multiline counter maxLength={48} value={bio} onChangeText={setBio} />
        <Field label="Email" value="you@example.com" editable={false} />
        <Checkbox label="I agree to the Terms and the Privacy Policy." value={agreed} onChange={setAgreed} />
        <Checkbox label="I agree to the Terms and the Privacy Policy." value={false} error="Agree to the terms to go on." onChange={() => {}} />
      </Section>

      <Section title="People and lists">
        <Row>
          <Avatar user={person} size={28} />
          <Avatar user={person} />
          <Avatar user={{ username: 'anh', avatar_color: '#8fb8a8' }} size={64} />
          <Avatar />
          <EchoMark size={20} />
          <EchoMark size={64} />
        </Row>
        <View style={{ marginHorizontal: -16 }}>
          <Rule />
          <ListRow leading={<Avatar user={person} size={44} />} title={person.display_name} subtitle={`@${person.username}`} trailing={<Button size="sm" label="Follow" onPress={() => {}} />} onPress={() => {}} />
          <ListRow icon="settings" title="Notifications" subtitle="Messages, comments and new followers" onPress={() => {}} />
          <ListRow icon="moon" title="Theme" value="System" onPress={() => {}} />
          <ListRow title="System" checked onPress={() => {}} />
          <ListRow icon="trash" title="Delete account" destructive onPress={() => {}} />
          <Switch label="Loop reels" hint="Off: go on to the next reel." value={on} onChange={setOn} />
          <Switch label="Not available" value={false} disabled onChange={() => {}} />
        </View>
      </Section>

      <Section title="Progress and notices">
        <ProgressBar label="Upload" value={0.62} />
        <Notice>Your reel is being prepared. You can leave this page.</Notice>
        <Notice tone="success">Saved.</Notice>
        <Notice tone="warn">This video has no sound.</Notice>
        <Notice tone="danger" action={{ label: 'Try again', onPress: () => {} }}>
          The upload stopped at 62%.
        </Notice>
      </Section>

      <Section title="Loading, empty, error">
        <Loading label="Loading people">
          <View style={{ gap: 12 }}>
            {[0, 1].map((key) => (
              <View key={key} style={{ flexDirection: 'row', gap: 12, alignItems: 'center' }}>
                <Skeleton width={44} height={44} />
                <View style={{ flex: 1, gap: 8 }}>
                  <Skeleton width="55%" />
                  <Skeleton width="35%" height={12} />
                </View>
              </View>
            ))}
          </View>
        </Loading>
        <Loading />
        <EmptyState style={{ paddingHorizontal: 0 }} title="Nothing in print yet." body="Reels you publish appear here." action={{ label: 'Upload a video', onPress: () => {} }} />
        <ErrorState style={{ paddingHorizontal: 0 }} error={new ApiError('', 429)} onRetry={() => {}} />
      </Section>

      <Section title="Windows">
        <Row>
          <Button label="Sheet" onPress={() => setOpen('sheet')} />
          <Button label="Tall sheet" onPress={() => setOpen('tall')} />
          <Button label="Form sheet" onPress={() => setOpen('form')} />
          <Button label="Menu" onPress={() => setOpen('menu')} />
          <Button label="Dialog" onPress={() => setOpen('confirm')} />
          <Button label="Failing dialog" onPress={() => setOpen('fails')} />
          <Button label="Toast" onPress={() => toast('Link copied.')} />
          <Button label="Toast with undo" onPress={() => toast('You will see fewer reels like this.', { label: 'Undo', onPress: () => {} })} />
        </Row>
      </Section>

      <Section title="Dark island">
        <DarkIsland>
          <Player />
        </DarkIsland>
      </Section>

      <Section title="Icons">
        <Row gap={4}>
          {(Object.keys(art) as IconName[]).map((name) => (
            <View key={name} style={{ width: 66, alignItems: 'center', gap: 5, paddingVertical: 8 }}>
              <Icon name={name} />
              <Text variant="caption" color="ink3" numberOfLines={1} style={{ fontSize: 10 }}>
                {name}
              </Text>
            </View>
          ))}
        </Row>
      </Section>

      <Sheet open={open === 'sheet'} onClose={close} title="Share">
        <ListRow icon="link" title="Copy link" trailing={null} onPress={() => toast('Link copied.')} />
        <ListRow icon="message" title="Send in a message" trailing={null} onPress={close} />
      </Sheet>
      <Sheet tall open={open === 'tall'} onClose={close} title="Comments" footer={<Field label="Comment" placeholder="Say something" />}>
        {Array.from({ length: 24 }, (_, index) => (
          <ListRow key={index} leading={<Avatar user={person} size={36} />} title={`@${person.username}`} subtitle={`Comment number ${index + 1}. The light on the water is unreal.`} />
        ))}
      </Sheet>
      <Sheet open={open === 'form'} onClose={close} title="Report" footer={<Button variant="primary" label="Send report" onPress={close} />}>
        <View style={{ padding: 16, gap: 16 }}>
          <Text color="ink2">Tell us what is wrong with this reel.</Text>
          <Field label="Details" multiline maxLength={500} />
        </View>
      </Sheet>
      <Menu
        open={open === 'menu'}
        onClose={close}
        title="This reel"
        items={[
          { label: 'Captions', icon: 'captions', checked: true, onPress: () => toast('Captions off.') },
          { label: 'Show fewer like this', icon: 'show-fewer', hint: 'Fewer reels with these tags.', onPress: () => toast('Noted.') },
          { label: 'Save video', icon: 'download', disabled: true, hint: 'The creator does not allow it.', onPress: () => {} },
          { label: 'Report', icon: 'report', onPress: () => setOpen('form') },
          { label: 'Delete', icon: 'trash', destructive: true, onPress: () => setOpen('confirm') },
        ]}
      />
      <ConfirmDialog
        open={open === 'confirm'}
        onClose={close}
        destructive
        title="Delete this reel?"
        body="It goes away for everyone, with its comments. You cannot undo this."
        confirmLabel="Delete"
        onConfirm={() => new Promise((resolve) => setTimeout(resolve, 900))}
      />
      <ConfirmDialog
        open={open === 'fails'}
        onClose={close}
        title="Leave this pack?"
        body="You can join again from the link."
        confirmLabel="Leave"
        onConfirm={() => Promise.reject(new ApiError('', 503))}
      />
    </Screen>
  );
}

function Player() {
  const { color } = useTheme();
  return (
    <View style={{ backgroundColor: color.bg, padding: 16, gap: 14 }}>
      <Row>
        <IconButton variant="key" icon="like" label="Like" active onPress={() => {}} />
        <IconButton variant="key" icon="comment" label="Comments" onPress={() => {}} />
        <IconButton variant="key" icon="share" label="Share" onPress={() => {}} />
        <Button label="Follow" size="sm" onPress={() => {}} />
        <Button label="Sign in" size="sm" variant="primary" onPress={() => {}} />
      </Row>
      <Text variant="bodyStrong">The player is dark in both themes.</Text>
      <Text variant="caption" color="ink3">
        @bao.tran, 1,204 views
      </Text>
      <ProgressBar label="Position" value={0.3} />
      <Pressable accessibilityRole="button">
        <Text color="accent">A link on carbon</Text>
      </Pressable>
    </View>
  );
}
