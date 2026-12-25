import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useRef, useState, type ComponentRef, type Ref } from 'react';
import { ActivityIndicator, Platform, Pressable, TextInput, View } from 'react-native';
import { useLike } from '@/api/engagement';
import type { Comment } from '@/api/types';
import type { PostedReel } from '@/features/reels/feed';
import { Icon } from '@/icons';
import { formatClock, formatCount, formatRelativeTime } from '@/lib/format';
import { useSession } from '@/session';
import { useTheme } from '@/theme';
import { Avatar, Button, EmptyState, ErrorState, IconButton, Loading, Sheet, SheetScrollView, Skeleton, Text, errorText, haptic, useToast } from '@/ui';
import type { thread } from './thread';
import { isSending, useComments } from './useComments';

export type CommentTarget = Pick<Comment, 'id' | 'author_name'>;

type CommentsSheetProps = {
  open: boolean;
  onClose: () => void;
  onClosed: () => void;
  reel: PostedReel;
  /** Where the video stands while the sheet is open, in seconds. */
  moment: number;
  // These close the sheet first.
  onJump: (seconds: number) => void;
  onPerson: (username: string) => void;
  onSignIn: () => void;
  onReport: (comment: CommentTarget) => void;
  onBlock: (comment: CommentTarget) => void;
};

const LONGEST = 500;

export function CommentsSheet({ open, onClose, onClosed, reel, moment, onJump, onPerson, onSignIn, onReport, onBlock }: CommentsSheetProps) {
  const { status } = useSession();
  const { query, post, remove, off, comments } = useComments(reel, open);
  const list = useRef<FlashListRef<(typeof comments)[number]>>(null);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  const [text, setText] = useState('');
  const [answered, setAnswered] = useState<Comment | null>(null);
  const [pinned, setPinned] = useState(true);
  const [chosen, setChosen] = useState<string | null>(null);

  const canPin = reel.media_type === 'video' && !answered;
  const send = () => {
    const words = text.trim();
    if (!words || post.isPending) return;
    setText('');
    setAnswered(null);
    post.mutate(
      { text: words, timestamp: canPin && pinned ? moment : null, parentId: answered?.id ?? null },
      {
        onSuccess: (comment) => {
          haptic('success');
          // After the row is there.
          if (!comment.parent_id) requestAnimationFrame(() => list.current?.scrollToEnd({ animated: true }));
        },
        // The words go back where they can be changed.
        onError: () => {
          setText((now) => now || words);
          setAnswered((now) => now ?? answered);
        },
      },
    );
  };
  const answer = (comment: Comment) => {
    if (status === 'signedOut') return onSignIn();
    setAnswered(comment);
    // Answers stand in one row under a comment, so an answer to an answer names its person.
    if (comment.parent_id && !text) setText(`@${comment.author_name} `);
    input.current?.focus();
  };

  return (
    <Sheet
      open={open}
      onClose={onClose}
      onClosed={onClosed}
      title={reel.comments_count && !off ? `Comments (${formatCount(reel.comments_count)})` : 'Comments'}
      tall
      scroll={false}
      footer={
        off ? null : status === 'signedOut' ? (
          <Button label="Sign in to comment" variant="primary" onPress={onSignIn} />
        ) : (
          <Composer
            ref={input}
            text={text}
            onText={(next) => {
              setText(next);
              if (post.isError) post.reset();
            }}
            error={post.isError ? errorText(post.error) : null}
            busy={post.isPending}
            answered={answered}
            onStopAnswer={() => setAnswered(null)}
            moment={canPin ? { seconds: moment, pinned, onPin: setPinned } : null}
            onSend={send}
          />
        )
      }>
      {off ? (
        <EmptyState title="Comments are off." body="Nobody can comment on this post." />
      ) : query.isPending ? (
        <Loading label="Loading comments" style={{ padding: 16, gap: 18 }}>
          {[0, 1, 2, 3].map((row) => <Skeleton key={row} height={44} />)}
        </Loading>
      ) : query.isError && !comments.length ? (
        <ErrorState error={query.error} title="The comments did not load." onRetry={() => void query.refetch()} retrying={query.isFetching} />
      ) : (
        <FlashList
          ref={list}
          data={comments}
          extraData={[chosen, remove.status]}
          keyExtractor={(comment) => comment.id}
          renderScrollComponent={SheetScrollView}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingVertical: 8 }}
          renderItem={({ item }) => (
            <Row
              comment={item}
              isOpen={chosen === item.id}
              isLeaving={remove.isPending && remove.variables.id === item.id}
              problem={remove.isError && remove.variables.id === item.id ? errorText(remove.error) : null}
              onOpen={() => setChosen(chosen === item.id ? null : item.id)}
              onJump={onJump}
              onPerson={onPerson}
              onSignIn={onSignIn}
              onAnswer={() => answer(item)}
              onDelete={() => remove.mutate(item)}
              onReport={() => onReport(item)}
              onBlock={() => onBlock(item)}
            />
          )}
          ListEmptyComponent={<EmptyState title="No comments yet." body="Say what you saw." />}
          onEndReachedThreshold={0.6}
          onEndReached={() => {
            if (query.hasNextPage && !query.isFetching && !query.isFetchNextPageError) void query.fetchNextPage();
          }}
          ListFooterComponent={
            query.isFetchNextPageError ? (
              <Button label="Load more comments" icon="redo" onPress={() => void query.fetchNextPage()} style={{ margin: 16 }} />
            ) : query.isFetchingNextPage ? (
              <ActivityIndicator style={{ margin: 16 }} accessibilityLabel="Loading more comments" />
            ) : null
          }
        />
      )}
    </Sheet>
  );
}

type RowProps = {
  comment: ReturnType<typeof thread>[number];
  /** Shows what else can be done with it. In the row, because a menu would be a window over a window. */
  isOpen: boolean;
  /** It is being deleted. */
  isLeaving: boolean;
  problem: string | null;
  onOpen: () => void;
  onJump: (seconds: number) => void;
  onPerson: (username: string) => void;
  onSignIn: () => void;
  onAnswer: () => void;
  onDelete: () => void;
  onReport: () => void;
  onBlock: () => void;
};

function Row({ comment, isOpen, isLeaving, problem, onOpen, onJump, onPerson, onSignIn, onAnswer, onDelete, onReport, onBlock }: RowProps) {
  const { color } = useTheme();
  const { user, status } = useSession();
  const like = useLike('comment');
  const toast = useToast();
  const { timestamp } = comment;
  const isMine = comment.author_id === user?.id;
  const sending = isSending(comment);
  const setLiked = () => {
    if (status === 'signedOut') return onSignIn();
    haptic('tap');
    like.mutate({ id: comment.id, on: !comment.liked_by_me }, { onError: (error) => toast(errorText(error)) });
  };

  return (
    <View style={{ flexDirection: 'row', gap: 10, paddingRight: 8, paddingLeft: comment.isReply ? 56 : 16, paddingTop: 10, opacity: sending || isLeaving ? 0.5 : 1, backgroundColor: isOpen ? color.surface2 : undefined }}>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={`${comment.author_display_name || comment.author_name}, profile`}
        hitSlop={6}
        onPress={() => onPerson(comment.author_name)}
        style={{ alignSelf: 'flex-start' }}>
        <Avatar user={{ username: comment.author_name, display_name: comment.author_display_name, avatar_url: comment.author_avatar_url, avatar_color: comment.avatar_color }} size={comment.isReply ? 28 : 34} />
      </Pressable>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', columnGap: 8 }}>
          <Text variant="smallStrong" numberOfLines={1} style={{ flexShrink: 1 }}>{comment.author_display_name || comment.author_name}</Text>
          <Text variant="caption" color="ink3">{sending ? 'sending' : formatRelativeTime(comment.created_at)}</Text>
          {timestamp === null ? null : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`At ${formatClock(timestamp)}`}
              accessibilityHint="Plays the reel from there"
              hitSlop={10}
              onPress={() => onJump(timestamp)}
              style={({ pressed }) => ({ flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 6, paddingVertical: 1, borderWidth: 1, borderColor: color.accentBorder, backgroundColor: pressed ? color.pressed : color.accentDim })}>
              <Icon name="play" size={10} color="accent" />
              <Text variant="caption" color="accent">{formatClock(timestamp)}</Text>
            </Pressable>
          )}
        </View>
        <Text variant="small" selectable>{comment.text}</Text>
        {sending ? <View style={{ height: 10 }} /> : (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginLeft: -8 }}>
            <Act label="Reply" onPress={onAnswer} />
            <Act label={isOpen ? 'Close' : 'More'} expanded={isOpen} onPress={onOpen} />
          </View>
        )}
        {isOpen ? (
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingBottom: 12 }}>
            {comment.can_delete ? <Button label="Delete comment" size="sm" icon="trash" loading={isLeaving} onPress={onDelete} /> : null}
            {isMine ? null : <Button label="Report" size="sm" icon="report" onPress={onReport} />}
            {isMine ? null : <Button label={`Block @${comment.author_name}`} size="sm" icon="none" onPress={() => (status === 'signedOut' ? onSignIn() : onBlock())} />}
          </View>
        ) : null}
        {problem ? <Text variant="small" color="danger" accessibilityRole="alert" style={{ paddingBottom: 10 }}>{problem}</Text> : null}
      </View>
      {sending ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={comment.likes ? `Like, ${comment.likes}` : 'Like'}
          accessibilityState={{ selected: comment.liked_by_me }}
          onPress={setLiked}
          style={({ pressed }) => ({ width: 44, minHeight: 44, alignItems: 'center', gap: 1, paddingTop: 6, opacity: pressed ? 0.6 : 1 })}>
          <Icon name="like" size={18} active={comment.liked_by_me} />
          {comment.likes ? <Text variant="caption" color="ink3" maxFontSizeMultiplier={1.3}>{formatCount(comment.likes)}</Text> : null}
        </Pressable>
      )}
    </View>
  );
}

function Act({ label, expanded, onPress }: { label: string; expanded?: boolean; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={onPress} hitSlop={{ top: 4, bottom: 4 }} style={({ pressed }) => ({ minHeight: 36, justifyContent: 'center', paddingHorizontal: 8, opacity: pressed ? 0.6 : 1 })}>
      <Text variant="smallStrong" color="ink3">{label}</Text>
    </Pressable>
  );
}

type ComposerProps = {
  ref: Ref<ComponentRef<typeof TextInput>>;
  text: string;
  onText: (text: string) => void;
  error: string | null;
  busy: boolean;
  answered: Comment | null;
  onStopAnswer: () => void;
  /** Null where there is no moment to pin to: a photo, an answer. */
  moment: { seconds: number; pinned: boolean; onPin: (pinned: boolean) => void } | null;
  onSend: () => void;
};

function Composer({ ref, text, onText, error, busy, answered, onStopAnswer, moment, onSend }: ComposerProps) {
  const { scheme, color, type, radius } = useTheme();
  const { maxScale, ...look } = type.body;
  const label = answered ? `Reply to @${answered.author_name}` : 'Add a comment';
  const left = LONGEST - text.length;
  return (
    <View style={{ gap: 8 }}>
      {answered ? (
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Text variant="small" color="ink2" style={{ flex: 1 }} numberOfLines={1}>Reply to @{answered.author_name}</Text>
          <Act label="Cancel" onPress={onStopAnswer} />
        </View>
      ) : null}
      {error ? <Text variant="small" color="danger" accessibilityRole="alert" accessibilityLiveRegion="assertive">{error}</Text> : null}
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', borderWidth: 1, borderColor: error ? color.danger : color.ruleStrong, borderRadius: radius.sm, backgroundColor: color.bg }}>
        <TextInput
          ref={ref}
          value={text}
          onChangeText={onText}
          multiline
          maxLength={LONGEST}
          placeholder={label}
          // While it is empty, the iPhone names a field of more lines by its label and its placeholder: twice the same words.
          accessibilityLabel={Platform.OS === 'ios' && !text ? undefined : label}
          aria-invalid={error ? true : undefined}
          keyboardAppearance={scheme}
          placeholderTextColor={color.ink3}
          selectionColor={color.accent}
          maxFontSizeMultiplier={maxScale}
          numberOfLines={1}
          style={{ ...look, flex: 1, minHeight: 46, maxHeight: 120, paddingHorizontal: 12, paddingTop: 10, paddingBottom: 10, color: color.ink, outlineWidth: 0 }}
        />
        {busy ? <ActivityIndicator color={color.accent} style={{ width: 44, height: 44 }} /> : <IconButton icon="send" label="Send" disabled={!text.trim()} onPress={onSend} />}
      </View>
      {moment || left < 100 ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          {moment ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityLabel="Pin to this moment of the video"
              accessibilityState={{ checked: moment.pinned }}
              hitSlop={8}
              onPress={() => moment.onPin(!moment.pinned)}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 32 }}>
              <Icon name="timesync" size={18} active={moment.pinned} color={moment.pinned ? 'ink' : 'ink3'} />
              <Text variant="small" color={moment.pinned ? 'ink' : 'ink3'}>
                {moment.pinned ? `At ${formatClock(moment.seconds)}` : 'About the whole reel'}
              </Text>
            </Pressable>
          ) : <View />}
          {left < 100 ? <Text variant="caption" color={left ? 'ink3' : 'danger'} accessibilityLabel={`${left} characters left`}>{left}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}
