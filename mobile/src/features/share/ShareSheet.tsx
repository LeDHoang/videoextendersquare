import { useMutation } from '@tanstack/react-query';
import { uuid } from 'expo';
import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import { Platform, Pressable, Share, View, useWindowDimensions } from 'react-native';

import { api } from '@/api/client';
import { useMessaging } from '@/features/messages/MessagesProvider';
import { nameOf, usePeople, type Person } from '@/features/messages/people';
import { Icon, type IconName } from '@/icons';
import { packUrl, profileUrl, reelUrl } from '@/lib/links';
import { useSession } from '@/session';
import { useTheme } from '@/theme';
import { Avatar, Button, Chip, Field, ListRow, Loading, Notice, SearchField, Sheet, Skeleton, Text, errorText, haptic, useToast } from '@/ui';

import { EchoQr } from './EchoQr';

export type ShareTarget = {
  kind: 'reel' | 'pack' | 'profile';
  /** For a profile: the username. */
  id: string;
  title: string;
};

type Result = { username: string; ok: boolean; conversation_id?: string; message?: string };

// The server's limit for one share.
const MOST_PEOPLE = 10;

const LINKS = { reel: reelUrl, pack: packUrl, profile: profileUrl };

type ShareSheetProps = { open: boolean; onClose: () => void; onClosed?: () => void; target: ShareTarget };

/** Shares a reel, a pack or a profile: to people on ECHO, as a link, as a QR code or through the phone's own share sheet. */
export function ShareSheet({ open, onClose, onClosed, target }: ShareSheetProps) {
  const router = useRouter();
  const toast = useToast();
  const { user } = useSession();
  const { messaging } = useMessaging();
  const { width } = useWindowDimensions();
  const [page, setPage] = useState<'people' | 'qr'>('people');
  const [search, setSearch] = useState('');
  const [chosen, setChosen] = useState<Person[]>([]);
  const [note, setNote] = useState('');
  // The same for every attempt, so nobody gets the reel twice.
  const [shareId, setShareId] = useState(() => uuid.v4());
  const afterwards = useRef<(() => void) | null>(null);
  const link = LINKS[target.kind](target.id);

  const send = useMutation({
    mutationFn: async () => {
      if (target.kind === 'profile') {
        // Messages have no card for a person, so a profile goes as its link.
        const text = [note.trim(), link].filter(Boolean).join('\n');
        chosen.forEach(({ username }) => messaging!.outbox.add(`user:${username}`, { kind: 'text', text }));
        return [];
      }
      const { results } = await api.post<{ results: Result[] }>('/api/messages/share-content', {
        kind: target.kind, target_id: target.id, usernames: chosen.map(({ username }) => username), note: note.trim(), client_id: shareId,
      });
      results.forEach(({ conversation_id: id }) => id && messaging!.changed(id));
      return results.filter(({ ok }) => !ok);
    },
    onSuccess: (missed) => {
      if (missed.length) {
        // Who got it is done; Send now tries the others again.
        setChosen(chosen.filter((person) => missed.some(({ username }) => username.toLowerCase() === person.username.toLowerCase())));
        haptic('error');
        return;
      }
      haptic('success');
      toast(chosen.length === 1 ? `Sent to ${nameOf(chosen[0]!)}.` : `Sent to ${chosen.length} people.`);
      onClose();
    },
  });

  const toggle = (person: Person) => {
    haptic('tick');
    send.reset();
    const others = chosen.filter(({ username }) => username !== person.username);
    setChosen(others.length < chosen.length ? others : [...chosen, person]);
  };
  /** The next window opens when this one is gone. */
  const leave = (then: () => void) => {
    afterwards.current = then;
    onClose();
  };
  const closed = () => {
    setPage('people');
    setSearch('');
    setChosen([]);
    setNote('');
    setShareId(uuid.v4());
    send.reset();
    afterwards.current?.();
    afterwards.current = null;
    onClosed?.();
  };

  const copy = () => {
    Clipboard.setStringAsync(link).then(() => toast('Link copied.'), () => {});
    onClose();
  };
  const shareElsewhere = () => {
    // The share sheet of an iPhone shows a preview of the link; elsewhere the title says what it is.
    Share.share(Platform.OS === 'ios' ? { url: link } : { title: target.title, message: `${target.title}\n${link}` }).catch(() => {});
  };

  const problem = send.error
    ? errorText(send.error)
    : send.data?.map(({ username, message }) => `Not sent to @${username}. ${message}`).join('\n');

  return (
    <Sheet
      open={open}
      onClose={onClose}
      onClosed={closed}
      tall
      title={`Share ${target.kind}`}
      footer={page === 'people' && chosen.length ? (
        <View style={{ gap: 12 }}>
          {problem ? <Notice tone="danger">{problem}</Notice> : null}
          <Field label="Add a note" value={note} onChangeText={setNote} maxLength={500} counter />
          <Button
            label={chosen.length === 1 ? `Send to ${nameOf(chosen[0]!)}` : `Send to ${chosen.length} people`}
            icon="send"
            variant="primary"
            size="lg"
            loading={send.isPending}
            onPress={() => send.mutate()}
          />
        </View>
      ) : undefined}>
      {page === 'qr' ? (
        <View style={{ alignItems: 'center', gap: 16, padding: 24 }}>
          <EchoQr link={link} size={Math.min(width - 48, 340)} label={`QR code for ${target.title}`} />
          <Text variant="heading" style={{ textAlign: 'center' }}>{target.title}</Text>
          <Text variant="small" color="ink2" style={{ textAlign: 'center' }}>
            {target.kind === 'profile' ? 'Scan it with a phone camera.' : 'Scan it with a phone camera, or with the scanner of ECHO in a headset.'}
          </Text>
          <Button label="Back" icon="back" onPress={() => setPage('people')} />
        </View>
      ) : (
        <View style={{ paddingTop: 16, gap: 16 }}>
          <View style={{ flexDirection: 'row', gap: 10, paddingHorizontal: 16 }}>
            <Way icon="link" label="Copy link" onPress={copy} />
            <Way icon="qr" label="QR code" onPress={() => setPage('qr')} />
            <Way icon="share" label="More" hint="Opens the share sheet of your phone" onPress={() => leave(shareElsewhere)} />
          </View>
          {user ? (
            <People search={search} onSearch={setSearch} chosen={chosen} onToggle={toggle} />
          ) : (
            <View style={{ gap: 12, paddingHorizontal: 16 }}>
              <Text color="ink2">Sign in to send this to people on ECHO.</Text>
              <Button label="Sign in" onPress={() => leave(() => router.push('/login'))} style={{ alignSelf: 'flex-start' }} />
            </View>
          )}
        </View>
      )}
    </Sheet>
  );
}

function Way({ icon, label, hint, onPress }: { icon: IconName; label: string; hint?: string; onPress: () => void }) {
  const { color, radius } = useTheme();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      onPress={onPress}
      style={({ pressed }) => ({
        flex: 1, minHeight: 72, alignItems: 'center', justifyContent: 'center', gap: 6, padding: 8,
        borderWidth: 1, borderColor: color.ruleStrong, borderRadius: radius.sm, backgroundColor: pressed ? color.pressed : 'transparent',
      })}>
      <Icon name={icon} size={24} />
      <Text variant="smallStrong" maxFontSizeMultiplier={1.4} style={{ textAlign: 'center' }}>{label}</Text>
    </Pressable>
  );
}

type PeopleProps = { search: string; onSearch: (text: string) => void; chosen: Person[]; onToggle: (person: Person) => void };

function People({ search, onSearch, chosen, onToggle }: PeopleProps) {
  const { people, isSearching, error, retry } = usePeople(search);
  const isFull = chosen.length >= MOST_PEOPLE;
  return (
    <View>
      <SearchField label="Search people" placeholder="Send to" value={search} onChangeText={onSearch} style={{ marginHorizontal: 16 }} />
      {chosen.length ? (
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 16, paddingTop: 12 }}>
          {chosen.map((person) => <Chip key={person.username} label={nameOf(person)} removable onPress={() => onToggle(person)} />)}
        </View>
      ) : null}
      {isFull ? <Text variant="small" color="ink3" style={{ paddingHorizontal: 16, paddingTop: 10 }}>{`You can send to ${MOST_PEOPLE} people at once.`}</Text> : null}
      <View style={{ height: 8 }} />
      {people.map((person) => {
        const isChosen = chosen.some(({ username }) => username === person.username);
        return (
          <ListRow
            key={person.username}
            title={nameOf(person)}
            subtitle={`@${person.username}`}
            leading={<Avatar user={person} size={40} />}
            checked={isChosen}
            onPress={() => { if (isChosen || !isFull) onToggle(person); }}
          />
        );
      })}
      {people.length ? null : isSearching ? (
        <Loading label="Looking for people" style={{ padding: 16, gap: 16 }}>
          <Skeleton height={40} />
          <Skeleton height={40} />
        </Loading>
      ) : error ? (
        <Notice tone="danger" action={{ label: 'Try again', onPress: () => void retry() }} style={{ margin: 16 }}>{errorText(error)}</Notice>
      ) : (
        <Text color="ink2" style={{ padding: 16 }}>
          {search.trim() ? 'Nobody with that name.' : 'People you follow and write to show up here. Search for anyone else.'}
        </Text>
      )}
    </View>
  );
}
