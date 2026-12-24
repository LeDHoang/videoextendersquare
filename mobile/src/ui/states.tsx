import { useEffect, type ReactNode } from 'react';
import { AccessibilityInfo, Platform, View, type DimensionValue, type StyleProp, type ViewStyle } from 'react-native';
import Animated from 'react-native-reanimated';
import { ApiError } from '@/api/client';
import { EchoMark, Icon } from '@/icons';
import { useTheme } from '@/theme';
import { Button } from './Button';
import { Rule } from './Rule';
import { Text } from './Text';
import { useReduceMotion } from './useReduceMotion';

function usePulse() {
  const reduceMotion = useReduceMotion();
  if (reduceMotion) return null;
  return {
    animationName: { from: { opacity: 1 }, to: { opacity: 0.45 } },
    animationDuration: '800ms',
    animationIterationCount: 'infinite',
    animationDirection: 'alternate',
    animationTimingFunction: 'ease-in-out',
  } as const;
}

type SkeletonProps = { width?: DimensionValue; height?: DimensionValue; style?: StyleProp<ViewStyle> };

/** A grey block in the shape of what is coming. Put a page of them inside `Loading`. */
export function Skeleton({ width = '100%', height = 16, style }: SkeletonProps) {
  const { color, radius } = useTheme();
  const pulse = usePulse();
  return <Animated.View aria-hidden style={[{ width, height, borderRadius: radius.sm, backgroundColor: color.surface3 }, style, pulse]} />;
}

/** Tells a screen reader that the page is loading. Without children it shows the mark, for a page that has no shape yet. */
export function Loading({ label = 'Loading', children, style }: { label?: string; children?: ReactNode; style?: StyleProp<ViewStyle> }) {
  const pulse = usePulse();
  return (
    <View accessible accessibilityRole="progressbar" accessibilityLabel={label} accessibilityState={{ busy: true }} style={[children ? null : { flex: 1, minHeight: 160, alignItems: 'center', justifyContent: 'center' }, style]}>
      {children ?? (
        <Animated.View style={pulse}>
          <EchoMark size={56} />
        </Animated.View>
      )}
    </View>
  );
}

type EmptyStateProps = {
  /** The magazine speaks: "Nothing in print yet." */
  title: string;
  /** What would be here, or how to fill it. */
  body?: string;
  action?: { label: string; onPress: () => void };
  style?: StyleProp<ViewStyle>;
};

/** A page or a section with nothing in it. */
export function EmptyState({ title, body, action, style }: EmptyStateProps) {
  return (
    <View style={[{ alignItems: 'stretch', gap: 14, paddingHorizontal: 24, paddingVertical: 40 }, style]}>
      <Rule variant="ink" />
      <Text variant="voice">{title}</Text>
      {body ? <Text color="ink2">{body}</Text> : null}
      <Rule />
      {action ? <Button label={action.label} onPress={action.onPress} style={{ alignSelf: 'flex-start', marginTop: 4 }} /> : null}
    </View>
  );
}

/** What to tell a person about a failed request. The server's own 4xx messages are written for people. */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 429) return 'ECHO is busy right now. Wait a moment, then try again.';
    if (error.status >= 400 && error.status < 500) return error.message;
  }
  return 'ECHO did not answer. Check your connection, then try again.';
}

type ErrorStateProps = {
  /** What was thrown: a query's `error`. */
  error: unknown;
  /** Left out when trying again cannot help. */
  onRetry?: () => void;
  retrying?: boolean;
  title?: string;
  style?: StyleProp<ViewStyle>;
};

/** A page or a section that could not load. */
export function ErrorState({ error, onRetry, retrying = false, title = 'This page did not load.', style }: ErrorStateProps) {
  return (
    <View accessibilityLiveRegion="polite" style={[{ gap: 14, paddingHorizontal: 24, paddingVertical: 40 }, style]}>
      <Rule variant="ink" />
      <Text variant="voice">{title}</Text>
      <Text color="ink2">{errorText(error)}</Text>
      <Rule />
      {onRetry ? <Button label="Try again" icon="redo" loading={retrying} onPress={onRetry} style={{ alignSelf: 'flex-start', marginTop: 4 }} /> : null}
    </View>
  );
}

type NoticeProps = {
  tone?: 'info' | 'success' | 'warn' | 'danger';
  children: string;
  action?: { label: string; onPress: () => void };
  style?: StyleProp<ViewStyle>;
};

/** A message that stays beside what it is about. A danger notice is read out at once. */
export function Notice({ tone = 'info', children, action, style }: NoticeProps) {
  const { color, radius } = useTheme();
  const look = {
    info: { edge: color.ink, fill: color.surface2, icon: 'about' },
    success: { edge: color.success, fill: color.successDim, icon: 'check' },
    warn: { edge: color.warn, fill: color.warnDim, icon: 'alert' },
    danger: { edge: color.danger, fill: color.dangerDim, icon: 'alert' },
  } as const;
  const { edge, fill, icon } = look[tone];
  const ink = tone === 'info' ? 'ink' : tone;
  const isAlert = tone === 'danger';
  useEffect(() => {
    // Android and browsers read a live region; iOS has none.
    if (isAlert && Platform.OS === 'ios') AccessibilityInfo.announceForAccessibility(children);
  }, [isAlert, children]);
  return (
    <View
      accessibilityLiveRegion={isAlert ? 'assertive' : 'polite'}
      style={[{ flexDirection: 'row', gap: 10, paddingVertical: 11, paddingHorizontal: 12, borderLeftWidth: 4, borderColor: edge, borderRadius: radius.sm, backgroundColor: fill }, style]}>
      <Icon name={icon} size={20} color={ink} accent={ink} />
      <View style={{ flex: 1, gap: 8 }}>
        <Text variant="small" accessibilityRole={isAlert ? 'alert' : undefined}>
          {children}
        </Text>
        {action ? <Button label={action.label} size="sm" onPress={action.onPress} style={{ alignSelf: 'flex-start' }} /> : null}
      </View>
    </View>
  );
}
