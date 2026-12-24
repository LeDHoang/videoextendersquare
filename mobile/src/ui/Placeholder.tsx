import { Text, View } from 'react-native';

/** Stands in for a screen its feature has not built yet. */
export function Placeholder({ title }: { title: string }) {
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
      <Text>{title}</Text>
    </View>
  );
}
