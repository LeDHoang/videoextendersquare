import AsyncStorage from '@react-native-async-storage/async-storage';
import { Image } from 'expo-image';
import { clearVideoCacheAsync } from 'expo-video';

import { rememberSignup } from '@/features/auth/signup';
import { forgetHidden } from '@/features/messages/hidden';
import { forgetEvents } from '@/features/reels/events';

const VIDEOS_LEFT = 'echo.videos.clear';

/** Deletes the pictures and videos that were kept for the next time. False: the videos go when the app starts again. */
export async function clearMedia(): Promise<boolean> {
  await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()]);
  return clearVideos();
}

/** Part of the app's start: the videos that could not go last time. */
export async function finishClearing(): Promise<void> {
  if (await AsyncStorage.getItem(VIDEOS_LEFT)) await clearVideos();
}

/** Works only while no player exists, and the Reels tab keeps some. */
async function clearVideos(): Promise<boolean> {
  try {
    await clearVideoCacheAsync();
    await AsyncStorage.removeItem(VIDEOS_LEFT);
    return true;
  } catch {
    await AsyncStorage.setItem(VIDEOS_LEFT, '1');
    return false;
  }
}

/** Deletes what a closed account left on this phone. Call it once nobody is signed in: until then its queues still write. */
export async function forgetAccount(id: string): Promise<void> {
  forgetEvents(id);
  forgetHidden();
  await rememberSignup(null);
  // Waiting messages and uploads are stored under the account's id.
  const keys = (await AsyncStorage.getAllKeys()).filter((key) => key.includes(id));
  await AsyncStorage.multiRemove(keys);
  await clearMedia();
}
