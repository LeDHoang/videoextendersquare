import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { useFonts } from 'expo-font';
import { SplashScreen, Stack, ThemeProvider as NavigationTheme, DarkTheme, DefaultTheme, type ErrorBoundaryProps } from 'expo-router';
import { useEffect } from 'react';
import { AppState, Platform } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { ApiError } from '@/api/client';
import { SessionProvider } from '@/session';
import { ThemeProvider, fontFiles, useTheme } from '@/theme';
import { Button, Screen, Text, ToastProvider } from '@/ui';

SplashScreen.preventAutoHideAsync();

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      // The server has answered with a refusal: asking again changes nothing.
      retry: (failures, error) => failures < 2 && !(error instanceof ApiError && error.status < 500),
    },
  },
});

// A browser tells the query client when its tab comes back; on a phone the app does.
if (Platform.OS !== 'web') {
  AppState.addEventListener('change', (state) => focusManager.setFocused(state === 'active'));
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <ThemeProvider>
          <QueryClientProvider client={queryClient}>
            <SessionProvider>
              <ToastProvider>
                <Pages />
              </ToastProvider>
            </SessionProvider>
          </QueryClientProvider>
        </ThemeProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}

function Pages() {
  const { scheme, color } = useTheme();
  const [loaded, error] = useFonts(fontFiles);
  const ready = loaded || error !== null;
  useEffect(() => {
    if (ready) SplashScreen.hide();
  }, [ready]);
  if (!ready) return null;

  const base = scheme === 'dark' ? DarkTheme : DefaultTheme;
  return (
    <NavigationTheme value={{ ...base, colors: { ...base.colors, background: color.bg, card: color.bg, text: color.ink, border: color.rule, primary: color.accent } }}>
      <Stack screenOptions={{ headerShown: false }}>
        <Stack.Screen name="(tabs)" />
        <Stack.Screen name="look/[postId]" options={{ presentation: 'fullScreenModal' }} />
      </Stack>
    </NavigationTheme>
  );
}

/** When a page throws. It stands outside the providers above, so it brings its own theme. */
export function ErrorBoundary({ retry }: ErrorBoundaryProps) {
  useEffect(() => {
    SplashScreen.hide();
  }, []);
  return (
    <ThemeProvider>
      <Screen padded style={{ justifyContent: 'center', gap: 16 }}>
        <Text variant="voice">This page tore.</Text>
        <Text color="ink2">Something went wrong in the app. Your reels and messages are safe on ECHO.</Text>
        <Button label="Try again" icon="redo" onPress={retry} style={{ alignSelf: 'flex-start' }} />
      </Screen>
    </ThemeProvider>
  );
}
