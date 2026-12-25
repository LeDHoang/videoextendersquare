import { useFonts } from 'expo-font';
import { SplashScreen, Stack, ThemeProvider as NavigationTheme, DarkTheme, DefaultTheme, type ErrorBoundaryProps } from 'expo-router';
import { getFocusedRouteNameFromRoute } from 'expo-router/react-navigation';
import { useEffect } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { AppGate } from '@/features/auth/AppGate';
import { MessagesProvider } from '@/features/messages/MessagesProvider';
import { AppNotifications } from '@/features/notifications/Notifications';
import { finishClearing } from '@/features/settings/storage';
import { UploadQueue } from '@/features/upload';
import { SessionProvider } from '@/session';
import { ThemeProvider, fontFiles, useTheme } from '@/theme';
import { Button, Screen, Text, ToastProvider } from '@/ui';

// Every screen names the colour of the status bar here: on the iPhone the navigator decides it, and <StatusBar> inside a
// screen does nothing. Never 'auto': on Android the navigator reads that as 'light'.
const FIRST_TAB = 'reels/index';

SplashScreen.preventAutoHideAsync();
void finishClearing();

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <KeyboardProvider>
        <ThemeProvider>
          <SessionProvider>
            <MessagesProvider>
              <ToastProvider>
                <Pages />
              </ToastProvider>
            </MessagesProvider>
          </SessionProvider>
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
  const statusBar = scheme === 'dark' ? 'light' : 'dark';
  return (
    <NavigationTheme value={{ ...base, colors: { ...base.colors, background: color.bg, card: color.bg, text: color.ink, border: color.rule, primary: color.accent } }}>
      <AppGate>
        <Stack screenOptions={{ headerShown: false, statusBarStyle: statusBar }}>
          <Stack.Screen name="(tabs)" options={({ route }) => ({ statusBarStyle: (getFocusedRouteNameFromRoute(route) ?? FIRST_TAB) === FIRST_TAB ? 'light' : statusBar })} />
          <Stack.Screen name="reels/[postId]" options={{ statusBarStyle: 'light' }} />
          <Stack.Screen name="look/[postId]" options={{ presentation: 'fullScreenModal', statusBarStyle: 'light' }} />
        </Stack>
        <AppNotifications />
        <UploadQueue />
      </AppGate>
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
