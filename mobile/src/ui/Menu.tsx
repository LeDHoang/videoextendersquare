import { useRef } from 'react';
import { Pressable, View } from 'react-native';
import { Icon, type IconName } from '@/icons';
import { useTheme } from '@/theme';
import { Sheet } from './Sheet';
import { Text } from './Text';

export type MenuItem = {
  label: string;
  onPress: () => void;
  icon?: IconName;
  /** A second line: why it is off, or what it does. */
  hint?: string;
  destructive?: boolean;
  /** For a setting: on or off. */
  checked?: boolean;
  disabled?: boolean;
};

type MenuProps = { open: boolean; onClose: () => void; title: string; items: MenuItem[] };

/** Actions for one thing, behind its "more" key. An item runs when the menu is gone, so it may open a sheet or a dialog. */
export function Menu({ open, onClose, title, items }: MenuProps) {
  const { color } = useTheme();
  const chosen = useRef<(() => void) | null>(null);
  return (
    <Sheet
      open={open}
      onClose={onClose}
      onClosed={() => {
        const run = chosen.current;
        chosen.current = null;
        run?.();
      }}
      title={title}>
      {items.map((item, index) => (
        <Pressable
          key={item.label}
          accessibilityRole={item.checked === undefined ? 'button' : 'checkbox'}
          accessibilityLabel={item.label}
          accessibilityHint={item.hint}
          accessibilityState={{ disabled: item.disabled, checked: item.checked }}
          disabled={item.disabled}
          onPress={() => {
            chosen.current = item.onPress;
            onClose();
          }}
          style={({ pressed }) => ({
            flexDirection: 'row',
            alignItems: 'center',
            gap: 14,
            minHeight: 54,
            paddingHorizontal: 16,
            paddingVertical: 8,
            borderTopWidth: index ? 1 : 0,
            borderColor: color.rule,
            backgroundColor: pressed ? color.pressed : 'transparent',
            opacity: item.disabled ? 0.45 : 1,
          })}>
          {item.icon ? <Icon name={item.icon} size={22} color={item.destructive ? 'danger' : 'ink'} accent={item.destructive ? 'danger' : 'accent'} /> : null}
          <View style={{ flex: 1 }}>
            <Text variant="bodyStrong" color={item.destructive ? 'danger' : 'ink'}>
              {item.label}
            </Text>
            {item.hint ? (
              <Text variant="small" color="ink3">
                {item.hint}
              </Text>
            ) : null}
          </View>
          {item.checked === undefined ? null : (
            <Text variant="kicker" color={item.checked ? 'accent' : 'ink3'}>
              {item.checked ? 'On' : 'Off'}
            </Text>
          )}
        </Pressable>
      ))}
    </Sheet>
  );
}
