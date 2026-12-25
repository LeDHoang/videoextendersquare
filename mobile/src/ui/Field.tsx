import { useState, type ComponentRef, type ReactNode, type Ref } from 'react';
import { Pressable, TextInput, View, type StyleProp, type TextInputProps, type ViewStyle } from 'react-native';
import { Icon } from '@/icons';
import { useTheme } from '@/theme';
import { Text } from './Text';

// In a browser an input has a width of its own and an outline while it has the focus.
const plain = { minWidth: 0, outlineWidth: 0, outlineStyle: 'solid' } as const;

/** Pass a ref to move the focus to the next field. */
type InputRef = Ref<ComponentRef<typeof TextInput>>;

type FieldProps = Omit<TextInputProps, 'style' | 'ref'> & {
  ref?: InputRef;
  /** Small mono capitals above the field; also its name for a screen reader. */
  label: string;
  /** A rule or an example under the field. An error takes its place. */
  hint?: string;
  error?: string | null;
  /** Fixed text before the value: "@", "https://". */
  prefix?: string;
  /** A password: hidden, with a SHOW key. */
  secret?: boolean;
  /** Shows "12 / 80" when the text nears `maxLength`. */
  counter?: boolean;
  /** Beside the label, on the right: "Forgot it?". */
  aside?: ReactNode;
  style?: StyleProp<ViewStyle>;
};

export function Field({ label, hint, error, prefix, secret = false, counter = false, aside, style, multiline, onFocus, onBlur, ...input }: FieldProps) {
  const { scheme, color, type, radius } = useTheme();
  const [focused, setFocused] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const { maxScale, ...look } = type.body;
  const length = input.value?.length ?? 0;
  const showCounter = counter && input.maxLength !== undefined && length > input.maxLength * 0.8;
  const edge = error ? color.danger : focused ? color.accent : color.ruleStrong;

  return (
    <View style={[{ gap: 6 }, style]}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-end', gap: 12 }}>
        <Text variant="kicker" color="ink2" style={{ flexShrink: 1 }} aria-hidden>
          {label}
        </Text>
        {aside}
      </View>
      <View
        style={{
          flexDirection: 'row',
          alignItems: multiline ? 'flex-start' : 'center',
          minHeight: 48,
          borderWidth: 1,
          borderColor: edge,
          // A second line, not a thicker one, so nothing moves when the field takes focus.
          boxShadow: focused || error ? `0 0 0 1px ${edge}` : undefined,
          borderRadius: radius.sm,
          backgroundColor: color.surface,
          opacity: input.editable === false ? 0.5 : 1,
        }}>
        {prefix ? (
          <Text color="ink3" maxFontSizeMultiplier={maxScale} style={{ paddingLeft: 12 }}>
            {prefix}
          </Text>
        ) : null}
        <TextInput
          {...input}
          multiline={multiline}
          secureTextEntry={secret && !revealed}
          accessibilityLabel={label}
          accessibilityHint={error || hint}
          aria-invalid={error ? true : undefined}
          onFocus={(event) => {
            setFocused(true);
            onFocus?.(event);
          }}
          onBlur={(event) => {
            setFocused(false);
            onBlur?.(event);
          }}
          keyboardAppearance={scheme}
          placeholderTextColor={color.ink3}
          selectionColor={color.accent}
          maxFontSizeMultiplier={maxScale}
          style={[
            // Without a line height: iOS draws the text of a one-line field low when it has one.
            { ...look, lineHeight: multiline ? look.lineHeight : undefined, flex: 1, ...plain, color: color.ink },
            { minHeight: multiline ? 104 : 46, paddingVertical: multiline ? 11 : 0, paddingLeft: prefix ? 2 : 12, paddingRight: 12 },
            { textAlignVertical: multiline ? 'top' : 'center' },
          ]}
        />
        {secret ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={revealed ? 'Hide password' : 'Show password'}
            onPress={() => setRevealed(!revealed)}
            style={{ alignSelf: 'stretch', minWidth: 56, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 }}>
            <Text variant="kicker" color="ink2">
              {revealed ? 'Hide' : 'Show'}
            </Text>
          </Pressable>
        ) : null}
      </View>
      {error || hint || showCounter ? (
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
          <Text variant="small" color={error ? 'danger' : 'ink3'} accessibilityRole={error ? 'alert' : undefined} accessibilityLiveRegion="polite" style={{ flex: 1 }}>
            {error || hint}
          </Text>
          {showCounter ? (
            <Text variant="caption" color={length >= input.maxLength! ? 'danger' : 'ink3'} accessibilityLabel={`${input.maxLength! - length} characters left`}>
              {length} / {input.maxLength}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

type SearchFieldProps = Omit<TextInputProps, 'style' | 'ref' | 'value' | 'onChangeText'> & {
  ref?: InputRef;
  value: string;
  onChangeText: (value: string) => void;
  /** Its name for a screen reader; the placeholder is only a hint. */
  label: string;
  style?: StyleProp<ViewStyle>;
};

export function SearchField({ value, onChangeText, label, style, ...input }: SearchFieldProps) {
  const { scheme, color, type, radius } = useTheme();
  const { maxScale, lineHeight: _, ...look } = type.body;
  return (
    <View
      style={[
        { flexDirection: 'row', alignItems: 'center', minHeight: 44, borderWidth: 1, borderColor: color.ruleStrong, borderRadius: radius.sm, backgroundColor: color.surface, paddingLeft: 10 },
        style,
      ]}>
      <Icon name="search" size={20} />
      <TextInput
        autoCapitalize="none"
        autoCorrect={false}
        returnKeyType="search"
        {...input}
        value={value}
        onChangeText={onChangeText}
        accessibilityLabel={label}
        keyboardAppearance={scheme}
        placeholderTextColor={color.ink3}
        selectionColor={color.accent}
        maxFontSizeMultiplier={maxScale}
        style={{ ...look, flex: 1, minHeight: 42, paddingVertical: 0, paddingHorizontal: 8, ...plain, color: color.ink }}
      />
      {value ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Clear search"
          onPress={() => onChangeText('')}
          style={{ width: 44, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center' }}>
          <Icon name="close" size={16} />
        </Pressable>
      ) : null}
    </View>
  );
}
