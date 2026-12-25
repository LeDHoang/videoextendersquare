import type { ReactNode } from 'react';
import { ScrollView } from 'react-native';

/** Chips on one line that slides sideways to the edge of the screen. */
export function ChipRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ScrollView
      horizontal
      accessibilityLabel={label}
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 4, gap: 8 }}>
      {children}
    </ScrollView>
  );
}
