import { Stack } from 'expo-router';

export default function RootLayout() {
  return (
    <Stack screenOptions={{ headerShown: false }}>
      <Stack.Screen name="(tabs)" />
      <Stack.Screen name="look/[postId]" options={{ presentation: 'fullScreenModal' }} />
    </Stack>
  );
}
