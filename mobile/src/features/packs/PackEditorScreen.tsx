import { useLocalSearchParams, usePreventRemove, useRouter } from 'expo-router';
import { useState } from 'react';
import { Keyboard, View } from 'react-native';

import { useConfig } from '@/api/config';
import { TAGS_HINT, parseTags, sameTags, tagsError, tagsText } from '@/features/explore/fields';
import { many } from '@/features/explore/labels';
import { LibrarySheet } from '@/features/packs/LibrarySheet';
import { MemberList } from '@/features/packs/MemberList';
import { PACK_LIMITS, draftOf, emptyDraft, isDirty, lostBySaving, packChange, type PackDraft } from '@/features/packs/packDraft';
import { usePack } from '@/features/packs/usePack';
import { usePackEditor } from '@/features/packs/usePackEditor';
import { useSession } from '@/session';
import { Button, ConfirmDialog, EmptyState, ErrorState, Field, Header, Loading, Notice, Screen, Skeleton, Switch, Tabs, Text, errorText, useToast } from '@/ui';

export function PackEditorScreen() {
  const router = useRouter();
  const { packId } = useLocalSearchParams<{ packId?: string }>();
  const { user, status } = useSession();
  const config = useConfig();
  const { data: pack, error, isFetching, isFetchedAfterMount, refetch } = usePack(packId ?? '', Boolean(packId && user));
  const title = packId ? 'Edit Reel Pack' : 'New Reel Pack';

  // The draft lives in the editor. It stays open when the session ends, for the same person to sign in and save.
  const [editing, setEditing] = useState<{ username: string; initial: PackDraft } | null>(null);
  if (editing && user && user.username !== editing.username) setEditing(null);
  // The cached pack can be older than the one to change.
  if (!editing && user && packId && isFetchedAfterMount && !error && pack?.viewer_state.can_edit) setEditing({ username: user.username, initial: draftOf(pack) });
  if (!editing && user && !packId && config.data?.features.reel_packs.creation) setEditing({ username: user.username, initial: emptyDraft });
  if (editing) return <Editor title={title} {...editing} />;

  return (
    <Screen header={<Header title={title} />}>
      {!user && status !== 'loading' ? (
        <EmptyState title="Sign in to make a Reel Pack." body="A pack puts 3 to 30 reels in one collection, in your order." action={{ label: 'Sign in', onPress: () => router.push('/login') }} />
      ) : pack && !pack.viewer_state.can_edit ? (
        <EmptyState title="This pack is not yours." body="Only its creator can edit it." action={{ label: 'Open the pack', onPress: () => router.replace({ pathname: '/packs/[packId]', params: { packId: pack.id } }) }} />
      ) : error?.status === 404 ? (
        <EmptyState title="This pack is not here." body="It was removed, or it is a draft that only its creator can see." />
      ) : packId && error ? (
        <ErrorState title="This pack did not load." error={error} onRetry={() => void refetch()} retrying={isFetching} />
      ) : !packId && config.data ? (
        <EmptyState title="Not possible right now." body="New Reel Packs are switched off for a while. Your packs are still there." />
      ) : !packId && config.error ? (
        <ErrorState title="ECHO did not answer." error={config.error} onRetry={() => void config.refetch()} retrying={config.isFetching} />
      ) : (
        <Loading label="Loading the pack" style={{ padding: 16, gap: 16 }}>
          <Skeleton height={44} />
          {[0, 1, 2, 3].map((row) => (
            <Skeleton key={row} height={68} />
          ))}
        </Loading>
      )}
    </Screen>
  );
}

function Editor({ title, username, initial }: { title: string; username: string; initial: PackDraft }) {
  const router = useRouter();
  const toast = useToast();
  const { status } = useSession();
  const { draft, dispatch, save, notice } = usePackEditor(initial);
  const [step, setStep] = useState<'reels' | 'details'>('reels');
  const [picking, setPicking] = useState(false);
  const [tagsTyped, setTagsTyped] = useState('');
  const [noTitle, setNoTitle] = useState(false);
  /** The question that stands before a save, and which save it was. */
  const [asking, setAsking] = useState<{ body: string; publish: boolean } | null>(null);
  const [isAsking, setIsAsking] = useState(false);
  /** Goes on with leaving, after the question. */
  const [leave, setLeave] = useState<{ go: () => void } | null>(null);
  const [isLeaving, setIsLeaving] = useState(false);
  const [isGone, setIsGone] = useState(false);
  const letGo = usePreventRemove(isDirty(draft) && !isGone, ({ repeat }) => {
    if (save.isPending) return;
    setLeave({ go: repeat });
    setIsLeaving(true);
  });

  const isPublished = draft.base?.status === 'published';
  const canPublish = draft.members.length >= PACK_LIMITS.min;
  // As typed while it says the same: "night, " must not lose its comma.
  const tags = sameTags(parseTags(tagsTyped), draft.tags) ? tagsTyped : tagsText(draft.tags);
  const set = (fields: Partial<Pick<PackDraft, 'title' | 'description' | 'visibility' | 'tags' | 'city' | 'country'>>) => dispatch({ type: 'set', fields });

  const send = (publish: boolean) =>
    save.mutate(
      { publish },
      {
        onSuccess: (pack) => {
          // A change from another device came in between: stay, the notice says so.
          if (!pack) return;
          toast(publish ? 'Published.' : isPublished ? 'Saved.' : 'Draft saved.');
          letGo();
          if (initial.base && router.canGoBack()) router.back();
          else router.replace({ pathname: '/packs/[packId]', params: { packId: pack.id } });
        },
      },
    );
  const submit = (publish: boolean) => {
    Keyboard.dismiss();
    if (!draft.title.trim()) {
      setNoTitle(true);
      setStep('details');
      return;
    }
    if (tagsError(tags)) return setStep('details');
    const lost = lostBySaving(draft);
    const warnings = [
      lost ? `${many(lost, 'reel')} that ${lost === 1 ? 'is' : 'are'} unavailable now will leave the pack for good.` : '',
      isPublished && packChange(draft).post_ids && !canPublish ? 'With fewer than 3 reels the pack is hidden from Explore. Its link still works.' : '',
    ].filter(Boolean);
    if (!warnings.length) return send(publish);
    setAsking({ body: warnings.join(' '), publish });
    setIsAsking(true);
  };
  const sending = save.isPending ? save.variables : null;
  const missing = PACK_LIMITS.min - draft.members.length;

  return (
    <Screen
      scroll
      style={{ paddingTop: 0 }}
      header={<Header title={title} subtitle={draft.base ? (isPublished ? 'Published' : 'Draft') : undefined} />}
      footer={
        <View style={{ gap: 8 }}>
          {!isPublished && missing > 0 ? (
            <Text variant="small" color="ink2">
              {missing === PACK_LIMITS.min ? 'Publishing needs at least 3 reels.' : `Add ${missing} more to publish.`}
            </Text>
          ) : null}
          {status === 'signedOut' ? (
            <Button label="Sign in to save" variant="primary" size="lg" onPress={() => router.push('/login')} />
          ) : isPublished ? (
            <Button label="Save" variant="primary" size="lg" loading={save.isPending} disabled={!isDirty(draft)} onPress={() => submit(false)} />
          ) : (
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <Button label="Save draft" size="lg" loading={sending?.publish === false} disabled={save.isPending || !isDirty(draft)} onPress={() => submit(false)} style={{ flex: 1 }} />
              <Button label="Publish" variant="primary" size="lg" loading={sending?.publish === true} disabled={save.isPending || !canPublish} onPress={() => submit(true)} style={{ flex: 1 }} />
            </View>
          )}
        </View>
      }>
      <View pointerEvents={save.isPending ? 'none' : 'auto'} style={{ opacity: save.isPending ? 0.5 : 1 }}>
        <View style={{ padding: 16, gap: 12 }}>
          <Tabs
            variant="segment"
            label="Part of the pack"
            items={[
              { key: 'reels', label: `Reels · ${draft.members.length}` },
              { key: 'details', label: 'Details' },
            ]}
            value={step}
            onChange={setStep}
          />
          {notice ? <Notice tone="warn">{notice}</Notice> : null}
          {save.error ? <Notice tone="danger">{errorText(save.error)}</Notice> : null}
        </View>

        {step === 'reels' ? (
          <>
            {draft.members.length ? (
              <>
                <MemberList
                  members={draft.members}
                  coverId={draft.coverId ?? draft.members[0]!.post_id}
                  onMove={(from, to) => dispatch({ type: 'move', from, to })}
                  onCover={(postId) => dispatch({ type: 'cover', postId })}
                  onRemove={(post) => dispatch({ type: 'toggle', post })}
                />
                <Button label="Add reels" icon="plus" onPress={() => setPicking(true)} style={{ margin: 16 }} />
              </>
            ) : (
              <EmptyState title="Which reels?" body="Pick 3 to 30, yours or anybody’s. They play in your order." action={{ label: 'Add reels', onPress: () => setPicking(true) }} />
            )}
          </>
        ) : (
          <View style={{ gap: 18 }}>
            <View style={{ paddingHorizontal: 16, gap: 18 }}>
              <Field
                label="Title"
                value={draft.title}
                onChangeText={(text) => {
                  setNoTitle(false);
                  set({ title: text });
                }}
                error={noTitle ? 'Enter a title for this pack.' : null}
                maxLength={PACK_LIMITS.title}
                counter
              />
              <Field label="Description" value={draft.description} onChangeText={(description) => set({ description })} maxLength={PACK_LIMITS.description} counter multiline />
              <Field
                label="Tags"
                value={tags}
                onChangeText={(text) => {
                  setTagsTyped(text);
                  set({ tags: parseTags(text) });
                }}
                hint={TAGS_HINT}
                error={tagsError(tags)}
                autoCapitalize="none"
              />
              <View style={{ flexDirection: 'row', gap: 12 }}>
                <Field label="City" value={draft.city} onChangeText={(city) => set({ city })} maxLength={80} style={{ flex: 1 }} />
                <Field label="Country" value={draft.country} onChangeText={(country) => set({ country })} maxLength={80} style={{ flex: 1 }} />
              </View>
            </View>
            <Switch
              label="Unlisted"
              hint="Not in Explore or on your profile. Anyone with the link can open it."
              value={draft.visibility === 'unlisted'}
              onChange={(on) => set({ visibility: on ? 'unlisted' : 'public' })}
            />
          </View>
        )}
      </View>

      <LibrarySheet open={picking} onClose={() => setPicking(false)} username={username} members={draft.members} onToggle={(post) => dispatch({ type: 'toggle', post })} />
      <ConfirmDialog
        open={isAsking}
        onClose={() => setIsAsking(false)}
        title="Save this pack?"
        body={asking?.body}
        confirmLabel="Save"
        onConfirm={() => {
          setIsAsking(false);
          if (asking) send(asking.publish);
        }}
      />
      <ConfirmDialog
        open={isLeaving}
        onClose={() => setIsLeaving(false)}
        title="Leave without saving?"
        body="Your changes to this pack will be lost."
        confirmLabel="Leave"
        cancelLabel="Keep editing"
        destructive
        onConfirm={() => {
          setIsGone(true);
          leave?.go();
        }}
      />
    </Screen>
  );
}
