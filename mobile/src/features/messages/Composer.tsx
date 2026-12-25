import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Platform, Pressable, ScrollView, TextInput, View } from 'react-native';

import { useTheme } from '@/theme';
import { Chip, IconButton, Text, haptic } from '@/ui';

import { GifSheet } from './GifSheet';
import type { MessageBody } from './types';

const LIMIT = 2000;
const COUNT_FROM = 1600;

/** What was typed and not sent, per person and conversation, until the app closes. */
const drafts = new Map<string, string>();

type Capabilities = { curated_emotes: string[]; gifs: { available: boolean } };

type ComposerProps = {
  /** Where the draft belongs. */
  draftKey: string;
  onSend: (body: MessageBody) => void;
  /** The first message to somebody new is on its way: until it has arrived, a second would be refused. */
  held: boolean;
  autoFocus: boolean;
};

export function Composer({ draftKey, onSend, held, autoFocus }: ComposerProps) {
  const { scheme, color, type, radius } = useTheme();
  const { maxScale, ...look } = type.body;
  const [text, setText] = useState(() => drafts.get(draftKey) ?? '');
  const [tray, setTray] = useState(false);
  const [gifs, setGifs] = useState(false);
  const { data: can } = useQuery<Capabilities>({ queryKey: ['/api/messages/capabilities'], staleTime: Infinity });

  const write = (next: string) => {
    drafts.set(draftKey, next);
    setText(next);
  };
  const send = (body: MessageBody) => {
    haptic('tap');
    onSend(body);
  };
  const isReady = text.trim() !== '' && !held;

  return (
    <View>
      {tray && can ? (
        <ScrollView horizontal keyboardShouldPersistTaps="handled" showsHorizontalScrollIndicator={false} contentContainerStyle={{ alignItems: 'center', gap: 2, paddingHorizontal: 10, paddingTop: 8 }}>
          {can.gifs.available ? <Chip label="GIF" disabled={held} onPress={() => setGifs(true)} style={{ marginHorizontal: 6 }} /> : null}
          {can.curated_emotes.map((emote) => (
            <Pressable
              key={emote}
              accessibilityRole="button"
              accessibilityLabel={`Send ${emote}`}
              disabled={held}
              onPress={() => {
                send({ kind: 'emote', emote });
                setTray(false);
              }}
              style={({ pressed }) => ({ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radius.sm, backgroundColor: pressed ? color.pressed : 'transparent', opacity: held ? 0.4 : 1 })}>
              <Text allowFontScaling={false} style={{ fontSize: 26, lineHeight: 34 }}>{emote}</Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
      <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 6, paddingHorizontal: 8, paddingVertical: 8 }}>
        <IconButton icon={tray ? 'close' : 'plus'} label={tray ? 'Close emotes' : 'Emotes'} disabled={!can} onPress={() => setTray(!tray)} />
        <View style={{ flex: 1 }}>
          <TextInput
            // While it is empty, the iPhone names a field of more lines by its label and its placeholder: twice the same word.
            accessibilityLabel={Platform.OS === 'ios' && !text ? undefined : 'Message'}
            placeholder="Message"
            multiline
            // A browser starts with two.
            rows={Platform.OS === 'web' ? 1 : undefined}
            autoFocus={autoFocus}
            value={text}
            onChangeText={write}
            maxLength={LIMIT}
            keyboardAppearance={scheme}
            placeholderTextColor={color.ink3}
            selectionColor={color.accent}
            maxFontSizeMultiplier={maxScale}
            style={{
              ...look, lineHeight: 22, minHeight: 44, maxHeight: 132, paddingHorizontal: 12, paddingTop: 10, paddingBottom: 10, textAlignVertical: 'center',
              color: color.ink, backgroundColor: color.surface, borderWidth: 1, borderColor: color.ruleStrong, borderRadius: radius.sm, outlineWidth: 0,
            }}
          />
          {text.length > COUNT_FROM ? (
            <Text variant="caption" color={text.length >= LIMIT ? 'danger' : 'ink3'} accessibilityLabel={`${LIMIT - text.length} characters left`} style={{ paddingTop: 4, textAlign: 'right' }}>
              {text.length} / {LIMIT}
            </Text>
          ) : null}
        </View>
        <IconButton
          icon="send"
          label="Send"
          variant="key"
          active={isReady}
          disabled={!isReady}
          onPress={() => {
            send({ kind: 'text', text: text.trim() });
            write('');
          }}
        />
      </View>
      <GifSheet open={gifs} onClose={() => setGifs(false)} onChoose={send} />
    </View>
  );
}
