import * as Haptics from 'expo-haptics';
import { Platform } from 'react-native';

const ios = {
  tick: () => Haptics.selectionAsync(),
  tap: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light),
  thud: () => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium),
  success: () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success),
  error: () => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error),
};
const android = {
  tick: Haptics.AndroidHaptics.Segment_Tick,
  tap: Haptics.AndroidHaptics.Context_Click,
  thud: Haptics.AndroidHaptics.Long_Press,
  success: Haptics.AndroidHaptics.Confirm,
  error: Haptics.AndroidHaptics.Reject,
};

/** tick: a value changes. tap: like, save, follow. thud: a long press takes hold. success and error: a long job ends. */
export function haptic(kind: keyof typeof ios) {
  if (Platform.OS === 'web') return;
  const run = Platform.OS === 'ios' ? ios[kind]() : Haptics.performAndroidHapticsAsync(android[kind]);
  // Some phones have no motor or have it switched off.
  run.catch(() => {});
}
