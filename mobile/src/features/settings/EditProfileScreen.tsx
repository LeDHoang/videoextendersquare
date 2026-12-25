import { useQueryClient } from '@tanstack/react-query';
import { launchImageLibraryAsync, type ImagePickerAsset } from 'expo-image-picker';
import { usePreventRemove, useRouter } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';

import { ApiError, api } from '@/api/client';
import type { Me } from '@/api/types';
import { useForm } from '@/features/auth/form';
import { useSession } from '@/session';
import { Avatar, Button, ConfirmDialog, Field, Header, Notice, Screen, Text, useToast } from '@/ui';
import { SignInFirst } from './parts';

// server/routers/social.py: MAX_AVATAR_BYTES, update_profile and the columns of a user.
const PHOTO_MAX_BYTES = 5 * 1024 * 1024;
const PHOTO_LIMIT_MS = 90_000;
const NAME_MAX = 60;
const BIO_MAX = 150;
const WEBSITE_MAX = 300;

const TOO_LARGE = 'This photo is larger than 5 MB. Choose a smaller one.';
/** The server calls it an avatar, the app a photo. */
const PHOTO_ERRORS: Record<string, string> = {
  AVATAR_TOO_LARGE: TOO_LARGE,
  AVATAR_DIMENSIONS_TOO_LARGE: 'This photo has too many pixels. Choose a smaller one.',
  INVALID_AVATAR: 'This photo cannot be used. Choose a JPEG, PNG or WebP picture.',
};

export function EditProfileScreen() {
  const { user } = useSession();
  // The form stays when the session ends, for the same person to sign in again and save.
  const [last, setLast] = useState(user);
  if (user && user !== last) setLast(user);
  return last ? <ProfileForm key={last.id} user={last} /> : <SignInFirst title="Edit profile" />;
}

function ProfileForm({ user }: { user: Me }) {
  const router = useRouter();
  const client = useQueryClient();
  const toast = useToast();
  const { setUser, status } = useSession();
  /** A new photo, null to take it away, undefined to leave it. */
  const [photo, setPhoto] = useState<ImagePickerAsset | null | undefined>();
  const [leave, setLeave] = useState<{ go: () => void } | null>(null);
  const [isLeaving, setIsLeaving] = useState(false);
  const [isGone, setIsGone] = useState(false);

  const form = useForm({
    names: ['display_name', 'bio', 'website'],
    initial: { display_name: user.display_name, bio: user.bio, website: user.website },
    check: ({ display_name: name }) => ({ display_name: name.trim() ? null : 'Enter a name.' }),
    send: async (values) => {
      // Only what changed: the rest may be newer on another device.
      const changed = Object.fromEntries(Object.entries(values).filter(([name, value]) => value !== user[name as keyof typeof values]));
      if (isEdited(values)) setUser((await api.patch<{ user: Me }>('/api/users/me', changed)).user);
      if (photo !== undefined) {
        setUser((await sendPhoto(photo)).user);
        setPhoto(undefined);
      }
      void client.invalidateQueries({ predicate: ({ queryKey }) => String(queryKey[0]).startsWith('/api/users/') });
      toast('Profile saved.');
      letGo();
      if (router.canGoBack()) router.back();
      else router.replace('/me');
    },
  });
  const isEdited = (values: typeof form.values) => values.display_name !== user.display_name || values.bio !== user.bio || values.website !== user.website;
  const isDirty = isEdited(form.values) || photo !== undefined;
  const letGo = usePreventRemove(isDirty && !isGone, ({ repeat }) => {
    if (form.busy) return;
    setLeave({ go: repeat });
    setIsLeaving(true);
  });

  const pick = async () => {
    const { assets } = await launchImageLibraryAsync({ mediaTypes: ['images'], allowsEditing: true, aspect: [1, 1], quality: 0.7 });
    if (!assets) return;
    const isTooLarge = (assets[0].fileSize ?? 0) > PHOTO_MAX_BYTES;
    form.setError(isTooLarge ? TOO_LARGE : null);
    if (!isTooLarge) setPhoto(assets[0]);
  };
  const shown = photo === undefined ? user.avatar_url : (photo?.uri ?? null);

  return (
    <Screen
      scroll
      padded
      header={<Header title="Edit profile" />}
      footer={
        <View style={{ gap: 10 }}>
          {form.error ? <Notice tone="danger">{form.error}</Notice> : null}
          {status === 'signedOut' ? (
            <Button label="Sign in to save" variant="primary" size="lg" onPress={() => router.push('/login')} />
          ) : (
            <Button label="Save" variant="primary" size="lg" disabled={!isDirty} loading={form.busy} onPress={form.submit} />
          )}
        </View>
      }
      style={{ gap: 20 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 16 }}>
        <Avatar user={{ ...user, display_name: form.values.display_name, avatar_url: shown }} size={96} />
        <View style={{ flex: 1, alignItems: 'flex-start', gap: 4 }}>
          <Button label={shown ? 'Change photo' : 'Add a photo'} icon="camera" disabled={form.busy} onPress={() => void pick().catch(() => form.setError('Your photos did not open. Try again.'))} />
          {shown ? <Button label="Remove photo" variant="quiet" disabled={form.busy} onPress={() => setPhoto(user.avatar_url ? null : undefined)} /> : null}
        </View>
      </View>
      <Field label="Name" autoComplete="name" maxLength={NAME_MAX} counter {...form.bind('display_name')} />
      <Field
        label="About you"
        multiline
        counter
        maxLength={BIO_MAX}
        hint="#tags, @names and links work here."
        {...form.bind('bio')}
        returnKeyType="default"
        submitBehavior="newline"
        onSubmitEditing={undefined}
      />
      <Field label="Website" placeholder="example.com" keyboardType="url" autoComplete="url" autoCapitalize="none" autoCorrect={false} maxLength={WEBSITE_MAX} {...form.bind('website')} />
      <Text variant="small" color="ink3">
        Your username is @{user.username}. It cannot be changed. Everyone can see your profile.
      </Text>
      <ConfirmDialog
        open={isLeaving}
        onClose={() => setIsLeaving(false)}
        title="Leave without saving?"
        body="Your changes to your profile will be lost."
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

async function sendPhoto(photo: ImagePickerAsset | null): Promise<{ user: Me }> {
  if (!photo) return api.delete('/api/users/me/avatar');
  const body = new FormData();
  // Android would wait for ever, and nobody can leave the page meanwhile.
  const signal = AbortSignal.timeout(PHOTO_LIMIT_MS);
  // A phone sends the file at a uri, a browser the file itself.
  body.append('file', photo.file ?? ({ uri: photo.uri, name: photo.fileName ?? 'photo.jpg', type: photo.mimeType ?? 'image/jpeg' } as unknown as Blob));
  try {
    return await api.form('/api/users/me/avatar', body, { signal });
  } catch (error) {
    if (signal.aborted) throw new ApiError('The photo did not get through. Check your connection and try again.', 0);
    if (error instanceof ApiError && PHOTO_ERRORS[error.code]) throw new ApiError(PHOTO_ERRORS[error.code], error.status, error.code);
    throw error;
  }
}
