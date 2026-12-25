import { Directory, File, Paths } from 'expo-file-system';
import { Platform, Share } from 'react-native';

/** Hands a text file to the person: the share sheet on iOS, a folder of their choice on Android, whose share sheet takes no files from React Native. False when they changed their mind. */
export async function giveFile(name: string, text: string): Promise<boolean> {
  if (Platform.OS === 'android') {
    let folder: Directory;
    try {
      folder = await Directory.pickDirectoryAsync();
    } catch (error) {
      if ((error as { code?: string }).code === 'ERR_PICKER_CANCELLED') return false;
      throw error;
    }
    await folder.createFile(name, 'application/json').write(text);
    return true;
  }
  const file = new File(Paths.cache, name);
  file.create({ overwrite: true });
  try {
    await file.write(text);
    return (await Share.share({ url: file.uri })).action !== Share.dismissedAction;
  } finally {
    file.delete();
  }
}
