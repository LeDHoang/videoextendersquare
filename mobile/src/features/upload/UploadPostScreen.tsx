import { Image } from 'expo-image';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Pressable, ScrollView, View, type TextInput } from 'react-native';
import type { KeyboardAwareScrollViewRef } from 'react-native-keyboard-controller';

import { api, mediaUrl } from '@/api/client';
import { Icon } from '@/icons';
import { useSession } from '@/session';
import { useTheme } from '@/theme';
import { Button, Chip, ConfirmDialog, EmptyState, Field, Header, IconButton, Kicker, Loading, Menu, Notice, ProgressBar, Rule, Screen, Switch, Text, haptic, useToast } from '@/ui';

import { useOffer } from './credits';
import { extendable, originalChoice, renderBlocker } from './extend';
import { remove } from './files';
import { CAPTION_MAX, PHOTOS_MAX, PLACE_MAX, TITLE_MAX, addTags, captionTags } from './form';
import { tryNow } from './line';
import { MakeChoice, RenderState } from './MakeChoice';
import { Preview, shownOf } from './Preview';
import { queue } from './queue';
import { statusOf } from './status';
import type { UploadFile, UploadPost } from './types';
import { useLine, useUploads } from './UploadQueue';
import { isStuck, usePick } from './usePick';
import { viewQuestion } from './view';
import { ViewChoice } from './ViewChoice';

const leave = () => (router.canGoBack() ? router.back() : router.replace('/upload'));

/** One upload: its form, then its way to the server, then what became of it. */
export function UploadPostScreen() {
  const { key } = useLocalSearchParams<{ key: string }>();
  const { status } = useSession();
  const { account, posts } = useUploads();
  const post = posts.find((each) => each.key === key);

  if (!post) {
    return (
      <Screen header={<Header title="New post" />}>
        {status === 'signedOut' ? (
          <EmptyState title="Your upload is waiting." body="Sign in again and it goes on where it stopped." action={{ label: 'Sign in', onPress: () => router.push('/login') }} />
        ) : account ? (
          <EmptyState title="This upload is no longer here." body="It was posted or deleted." action={{ label: 'Upload something', onPress: () => router.replace('/upload') }} />
        ) : (
          <Loading label="Loading the upload" />
        )}
      </Screen>
    );
  }
  return post.phase === 'editing' ? <Editor key={key} post={post} /> : <OnItsWay post={post} />;
}

const NO_TITLE = 'A post needs a title.';

function Editor({ post }: { post: UploadPost }) {
  const { key, files, form, problem } = post;
  const [tag, setTag] = useState('');
  const [tagError, setTagError] = useState<string | null>(null);
  const [blocker, setBlocker] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const title = useRef<ComponentRef<typeof TextInput>>(null);
  const scroller = useRef<KeyboardAwareScrollViewRef>(null);
  const offer = useOffer();
  const { render } = post;
  const [choice, setChoice] = useState(render?.choice ?? originalChoice());
  const [at, setAt] = useState(choice.start);
  const source = extendable(post);
  const isMade = render?.phase === 'ready';
  const isMaking = render?.phase === 'asking' || render?.phase === 'working';
  // Only what can be made now counts: the choice stays when the file goes another way.
  const wantsRender = offer !== null && source !== null && choice.way !== 'original';
  // The price and its button were further down, and the page gets shorter: show how far it is.
  useEffect(() => {
    if (isMaking) scroller.current?.scrollTo({ y: 0, animated: true });
  }, [isMaking]);
  const errorOf = (field: keyof typeof form) => (problem?.field === field ? problem.message : null);
  const toast = useToast();
  const { refused: before } = useLocalSearchParams<{ refused?: string }>();
  const picker = usePick(
    (more) => {
      if (isStuck(post) ? queue.replaceFiles(key, more) : queue.addFiles(key, more)) return;
      more.forEach((file) => remove(file.uri));
      toast('The photos were not added: this draft is gone.');
    },
    post,
    before ? [before] : [],
  );
  const change = (next: Partial<typeof form>) => {
    setBlocker(null);
    void queue.setForm(key, next);
  };

  function takeTag(typed: string): string | null {
    const { tags, error } = addTags(form.tags, typed);
    if (tags.length !== form.tags.length) change({ tags });
    setTagError(error);
    if (!error) setTag('');
    return error;
  }

  function submit() {
    const wrongTag = takeTag(tag);
    const stop =
      wrongTag ??
      (!form.title.trim()
        ? NO_TITLE
        : files.some((file) => file.phase === 'failed' || file.phase === 'gone')
          ? 'One file did not get through. See above.'
          : render
            ? renderBlocker(render)
            : viewQuestion(post)
              ? 'Choose how it plays first.'
              : wantsRender
                ? 'Make the AI version first, or choose Original.'
                : null);
    setBlocker(stop);
    if (!stop) {
      haptic('success');
      return void queue.post(key);
    }
    haptic('error');
    if (!form.title.trim()) title.current?.focus();
  }

  const more = captionTags(form);
  return (
    <Screen
      scroll
      scrollRef={scroller}
      padded
      style={{ gap: 24 }}
      header={<Header title="New post" subtitle="Saved on this phone" right={<IconButton icon="trash" label="Delete this draft" onPress={() => setDeleting(true)} />} />}
      footer={
        <View style={{ gap: 10 }}>
          {blocker && blocker !== NO_TITLE ? (
            <Text variant="small" color="danger" accessibilityRole="alert">
              {blocker}
            </Text>
          ) : null}
          <Button label="Post" variant="primary" size="lg" hint={files.every((file) => file.phase === 'ready') ? undefined : 'It goes out when the files are there'} disabled={picker.picking !== null} onPress={submit} />
        </View>
      }>
      <Files post={post} picker={picker} at={at} />
      {problem && !problem.field ? <Notice tone="danger">{problem.message}</Notice> : null}
      {render && (isMaking || isMade) ? (
        <RenderState post={post} render={render} />
      ) : offer && source ? (
        <MakeChoice
          post={post}
          result={source}
          offer={offer}
          choice={choice}
          onChange={(next) => {
            setBlocker(null);
            setChoice(next);
          }}
          onMove={setAt}
        />
      ) : offer && files.length === 1 && files[0].phase !== 'ready' ? (
        <View style={{ gap: 8 }}>
          <Kicker>How it is made</Kicker>
          <Text variant="small" color="ink2">
            {`When the file is there, AI can extend it to another shape${offer.extendPlus && files[0].kind === 'video' ? ', or build a 4K 180° video from it' : ''}.`}
          </Text>
        </View>
      ) : null}
      {isMaking || isMade || wantsRender ? null : <ViewChoice post={post} />}
      <Field
        ref={title}
        label="Title"
        value={form.title}
        maxLength={TITLE_MAX}
        counter
        error={errorOf('title') ?? (blocker === NO_TITLE ? NO_TITLE : null)}
        onChangeText={(text) => change({ title: text })}
      />
      <Field label="Caption" value={form.caption} maxLength={CAPTION_MAX} counter multiline error={errorOf('caption')} onChangeText={(text) => change({ caption: text })} />
      <View style={{ gap: 10 }}>
        <Field
          label="Tags"
          value={tag}
          prefix="#"
          autoCapitalize="none"
          autoCorrect={false}
          submitBehavior="submit"
          returnKeyType="done"
          hint={more.length ? `From your caption: ${more.map((each) => `#${each}`).join(' ')}` : 'Up to 5. They help people find it.'}
          error={tagError ?? errorOf('tags')}
          onChangeText={(text) => (text.includes(',') ? takeTag(text) : (setTag(text), setTagError(null)))}
          onSubmitEditing={() => takeTag(tag)}
          onBlur={() => takeTag(tag)}
        />
        {form.tags.length ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {form.tags.map((each) => (
              <Chip key={each} label={`#${each}`} removable onPress={() => change({ tags: form.tags.filter((other) => other !== each) })} />
            ))}
          </View>
        ) : null}
      </View>
      <Field label="Place" value={form.place} maxLength={PLACE_MAX} hint="A city or a spot, in your own words. Leave it empty if you like." error={errorOf('place')} onChangeText={(text) => change({ place: text })} />
      <Switch
        label="Only people with the link"
        hint={form.visibility === 'private' ? 'It stays out of the reels and off your profile for others.' : 'Everyone on ECHO can see it.'}
        value={form.visibility === 'private'}
        onChange={(on) => change({ visibility: on ? 'private' : 'public' })}
        style={{ marginHorizontal: -16 }}
      />
      <Switch
        label="Comments"
        hint={form.noComments ? 'Nobody can comment on this post.' : 'People can comment on this post.'}
        value={!form.noComments}
        onChange={(on) => change({ noComments: !on })}
        // One list with the switch above.
        style={{ marginHorizontal: -16, marginTop: -24 }}
      />
      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        title="Delete this draft?"
        body={isMaking ? 'The text goes, and the AI version stops. Your original stays in your library.' : 'The text goes, and the files stop sending. Your originals stay in your library.'}
        confirmLabel="Delete draft"
        cancelLabel="Keep it"
        destructive
        onConfirm={() => {
          leave();
          queue.discard(key);
        }}
      />
    </Screen>
  );
}

/** The picked files with how far they are, and what can be done about them. */
function Files({ post, picker: { start, picking, refused }, at }: { post: UploadPost; picker: ReturnType<typeof usePick>; at: number }) {
  const { files, key } = post;
  const [chosen, setChosen] = useState<UploadFile | null>(null);
  const [menu, setMenu] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [cover] = files;
  const isVideo = cover.kind === 'video';
  const { render } = post;
  const isMade = render?.phase === 'ready';
  const aspect = isMade ? 1.1 : cover.width && cover.height ? cover.width / cover.height : 4 / 3;
  return (
    <View style={{ gap: 12 }}>
      {files.length === 1 ? (
        <Preview file={shownOf(post)} at={isMade ? 0 : at} label={`${isMade ? 'The AI version of your' : 'Your'} ${isVideo ? 'video' : 'photo'}`} style={{ width: '100%', aspectRatio: Math.max(aspect, 1.1), maxHeight: 360 }} />
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginHorizontal: -16 }} contentContainerStyle={{ gap: 10, paddingHorizontal: 16 }}>
          {files.map((file, index) => (
            <Tile
              key={file.key}
              file={file}
              number={index + 1}
              onPress={() => {
                setChosen(file);
                setMenu(true);
              }}
            />
          ))}
        </ScrollView>
      )}
      <Progress post={post} onReplace={() => setChoosing(true)} />
      {isVideo || files.length >= PHOTOS_MAX || isStuck(post) || render ? null : (
        <Button label="Add photos" icon="plus" size="sm" style={{ alignSelf: 'flex-start' }} loading={picking !== null} onPress={() => setChoosing(true)} />
      )}
      {refused.length ? <Notice tone="danger">{refused.join('\n')}</Notice> : null}
      <Menu
        open={choosing}
        onClose={() => setChoosing(false)}
        title={isStuck(post) ? 'Choose another' : 'Add photos'}
        items={[
          { label: 'From your library', icon: 'image', onPress: () => start('library') },
          { label: 'From files', icon: 'stack', onPress: () => start('files') },
        ]}
      />
      <Menu
        open={menu}
        onClose={() => setMenu(false)}
        title={chosen ? `Photo ${files.indexOf(chosen) + 1}` : ''}
        items={[
          { label: 'Make it the cover', icon: 'image', hint: 'It comes first', disabled: chosen === cover, onPress: () => queue.makeCover(key, chosen!.key) },
          { label: 'Remove from this post', icon: 'trash', destructive: true, onPress: () => queue.removeFile(key, chosen!.key) },
        ]}
      />
    </View>
  );
}

const TILE = {
  waiting: 'Waiting',
  sending: 'Sending',
  claiming: 'Sending',
  processing: 'Reading',
  ready: null,
  failed: 'Not sent',
  gone: 'Missing',
} as const;

function Tile({ file, number, onPress }: { file: UploadFile; number: number; onPress: () => void }) {
  const { color, radius } = useTheme();
  const state = TILE[file.phase];
  const isBad = file.phase === 'failed' || file.phase === 'gone';
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Photo ${number}${number === 1 ? ', the cover' : ''}, ${state ?? 'ready'}`} accessibilityHint="Move or remove it" onPress={onPress} style={({ pressed }) => ({ opacity: pressed ? 0.7 : 1 })}>
      <Preview file={file} label="" fit="cover" style={{ width: 112, height: 140, borderRadius: radius.sm, borderWidth: isBad ? 2 : 1, borderColor: isBad ? color.danger : color.rule }} />
      <View style={{ position: 'absolute', left: 6, top: 6, minWidth: 24, height: 24, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm, backgroundColor: color.mediaScrim }}>
        <Text variant="caption" color="onMedia">
          {number}
        </Text>
      </View>
      {state ? (
        <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, paddingVertical: 4, alignItems: 'center', backgroundColor: isBad ? color.danger : color.mediaScrim }}>
          <Text variant="caption" color={isBad ? 'onDanger' : 'onMedia'}>
            {state}
          </Text>
        </View>
      ) : null}
    </Pressable>
  );
}

/** How far the files are. */
function Progress({ post, onReplace }: { post: UploadPost; onReplace: () => void }) {
  const { sent } = useUploads();
  const line = useLine();
  const { files, key } = post;
  // The form shows its own errors, and the choice of a view its own question.
  const { text, share } = statusOf({ ...post, problem: null, render: null, form: { ...post.form, title: 'x' } }, sent, line);
  const lost = files.filter((file) => file.phase === 'gone' || file.final);
  const failed = lost[0] ?? files.find((file) => file.phase === 'failed');
  if (failed) {
    const action = !lost.length
      ? { label: 'Try again', onPress: () => queue.retry(key) }
      : lost.length === files.length
        ? { label: 'Choose another', onPress: onReplace }
        : { label: 'Remove it', onPress: () => lost.forEach((file) => queue.removeFile(key, file.key)) };
    return (
      <Notice tone="danger" action={action}>
        {failed.problem ?? 'This file is no longer on your phone, and ECHO does not have it.'}
      </Notice>
    );
  }
  if (share === null) {
    const isReady = files.every((file) => file.phase === 'ready');
    return (
      <View accessibilityLiveRegion="polite" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Icon name={isReady ? 'check' : 'clock'} size={18} color="ink2" />
        <Text variant="small" color="ink2">
          {isReady ? 'ECHO has the original.' : text}
        </Text>
      </View>
    );
  }
  return (
    <View style={{ gap: 8 }}>
      <ProgressBar value={share} label="Sending" />
      <Text variant="small">{text}</Text>
      {line === 'ok' ? (
        <Text variant="small" color="ink3">
          Keep ECHO open while it sends. If you leave, it goes on when you are back.
        </Text>
      ) : (
        <Button label="Try again" size="sm" icon="redo" style={{ alignSelf: 'flex-start' }} onPress={tryNow} />
      )}
    </View>
  );
}

/** After Post: nothing to do here any more but to look. */
function OnItsWay({ post }: { post: UploadPost }) {
  const { key, files, form, phase, live, postId } = post;
  const { color } = useTheme();
  const [deleting, setDeleting] = useState(false);
  const { sent } = useUploads();
  const { text, share, needsPerson } = statusOf(post, sent, useLine());
  const isSent = files.every((file) => ['processing', 'ready'].includes(file.phase));
  const isRead = files.every((file) => file.phase === 'ready');
  const isPosted = phase === 'posted';

  const voice = live === 'live' ? 'It is out.' : live === 'failed' ? 'This one did not work.' : isPosted ? 'Posted. Nearly there.' : 'It is on its way.';
  const steps: [string, boolean][] = [
    [files.length > 1 ? `Send ${files.length} photos` : `Send the ${files[0].kind === 'video' ? 'video' : 'photo'}`, isSent],
    ['ECHO reads the original', isRead],
    ['Post it', isPosted],
    ...(live && files[0].kind === 'video' ? [['Make it ready for every screen', live === 'live'] as [string, boolean]] : []),
  ];

  return (
    <Screen
      scroll
      padded
      style={{ gap: 20 }}
      header={<Header title={isPosted ? 'Posted' : 'Posting'} />}
      footer={
        phase === 'queued' ? (
          <Button label="Change something" icon="edit" hint="Back to the form. It goes out when you press Post again." onPress={() => queue.hold(key)} />
        ) : live === 'live' ? (
          <View style={{ gap: 10 }}>
            <Button label="See it" variant="primary" size="lg" icon="play" onPress={() => router.replace({ pathname: '/reels/[postId]', params: { postId: postId! } })} />
            <Button
              label="Done"
              variant="quiet"
              onPress={() => {
                leave();
                queue.discard(key);
              }}
            />
          </View>
        ) : live === 'failed' ? (
          <Button label="Delete this post" variant="danger" icon="trash" onPress={() => setDeleting(true)} />
        ) : isPosted ? (
          <Button label="Upload something else" onPress={leave} />
        ) : undefined
      }>
      <View accessibilityLiveRegion="polite" style={{ gap: 8 }}>
        <Kicker>{form.visibility === 'private' ? 'Only people with the link' : 'For everyone'}</Kicker>
        <Text variant="voice">{voice}</Text>
        <Text variant="title" numberOfLines={3}>
          {form.title.trim()}
        </Text>
      </View>
      {post.posterUrl ? (
        <Image source={mediaUrl(post.posterUrl)} contentFit="cover" accessible accessibilityLabel="The picture of your post" style={{ width: '100%', height: 200, backgroundColor: color.surface3 }} />
      ) : live === 'live' ? null : (
        <Preview file={shownOf(post)} label={files[0].kind === 'video' ? 'Your video' : 'Your photo'} style={{ width: '100%', height: 200 }} />
      )}
      {share === null ? null : <ProgressBar value={share} label="Sending" />}
      {needsPerson && live !== 'failed' ? (
        <Notice tone="danger" action={{ label: 'Take a look', onPress: () => queue.hold(key) }}>
          {text}
        </Notice>
      ) : live === 'live' ? null : (
        <Text color="ink2" accessibilityLiveRegion="polite">
          {live === 'failed'
            ? 'ECHO could not get this video ready to play. Nobody else sees it. Delete it here, then try another copy of the file.'
            : isPosted
              ? 'ECHO makes copies for phones and headsets. This goes on without you, and your profile shows it when it is done.'
              : `${text}${share === null || /\.$/.test(text) ? '' : '. Keep ECHO open while it sends.'}`}
        </Text>
      )}
      <View>
        <Rule variant="ink" />
        {steps.map(([label, isDone]) => (
          <View key={label} accessible accessibilityLabel={`${label}, ${isDone ? 'done' : 'not done yet'}`}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 48 }}>
              <Icon name={isDone ? 'check' : 'clock'} size={20} color={isDone ? 'accent' : 'ink3'} accent={isDone ? 'accent' : 'ink3'} />
              <Text color={isDone ? 'ink' : 'ink3'}>{label}</Text>
            </View>
            <Rule />
          </View>
        ))}
      </View>
      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        title="Delete this post?"
        body="It goes from ECHO. The original stays in your library."
        confirmLabel="Delete post"
        cancelLabel="Keep it"
        destructive
        onConfirm={async () => {
          await api.delete(`/api/posts/${postId}`);
          leave();
          queue.discard(key);
        }}
      />
    </Screen>
  );
}
