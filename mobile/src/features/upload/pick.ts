import AsyncStorage from '@react-native-async-storage/async-storage';
import { getDocumentAsync } from 'expo-document-picker';
import { getPendingResultAsync, launchImageLibraryAsync, UIImagePickerPreferredAssetRepresentationMode, VideoExportPreset, type ImagePickerAsset } from 'expo-image-picker';
import { Platform } from 'react-native';

import type { Config } from '@/api/types';

import { firstBytes, keep, remove, sizeOf } from './files';
import { PHOTOS_MAX, groupProblem } from './form';
import { HEAD, identify } from './format';
import type { Kind, LocalFile } from './types';

// The system's pickers, which need no permission. They must hand over the original file: a copy that the picker makes
// smaller or turns into a JPEG loses the second eye, the HDR and the 360° marks.

export type Source = 'library' | 'files';
/** `refused` has a sentence for each file that cannot be posted. The others are fine. */
export type Picked = { files: LocalFile[]; refused: string[] };
type Limits = Config['upload_limits'] | undefined;
type Asset = { uri: string; name?: string | null; width?: number; height?: number; file?: Blob };

const MB = 1024 * 1024;
let count = 0;
export const fileKey = () => `${Date.now().toString(36)}${(count += 1).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

function refusalOf({ kind, size, width, height }: Omit<LocalFile, 'key' | 'uri' | 'name'>, group: Kind[], limits: Limits): string | null {
  if (!size) return 'This file is empty.';
  const limit = limits?.[`${kind}_mb`];
  if (limit && size > limit * MB) {
    const thing = kind === 'image' ? 'photos' : 'videos';
    return `It is ${Math.ceil(size / MB)} MB, and ECHO takes ${thing} up to ${limit} MB.${kind === 'video' ? ' Make it shorter in your photo app, then choose it again.' : ''}`;
  }
  const pixels = limits?.image_pixels;
  if (kind === 'image' && pixels && width * height > pixels) return `It has ${Math.ceil((width * height) / 1_000_000)} megapixels, and ECHO takes photos up to ${pixels / 1_000_000}.`;
  return groupProblem(group, kind);
}

/** Checks what was picked, before a byte is sent. `group` is what the post has already. */
export async function take(assets: Asset[], group: Kind[], limits: Limits): Promise<Picked> {
  const files: LocalFile[] = [];
  const refused: string[] = [];
  for (const { uri: from, name: given, width = 0, height = 0, file } of assets) {
    const key = fileKey();
    const label = given || 'One file';
    try {
      const uri = await keep(from, key, file);
      const found = identify(await firstBytes(uri, HEAD), given);
      const size = sizeOf(uri);
      const problem = found ? refusalOf({ kind: found.kind, size, width, height }, [...group, ...files.map(({ kind }) => kind)], limits) : 'ECHO cannot use this kind of file. Save it as JPEG or MP4 first.';
      if (found && !problem) files.push({ key, uri, name: found.name, size, kind: found.kind, width, height });
      else {
        refused.push(`${label}: ${problem}`);
        remove(uri);
      }
    } catch {
      refused.push(`${label}: Your phone could not open it.`);
    }
  }
  return { files, refused };
}

const fromLibrary = ({ uri, fileName, width, height, file }: ImagePickerAsset): Asset => ({ uri, name: fileName, width, height, file });

/** Opens a picker. Null when the person closed it. */
export async function pick(source: Source, group: Kind[], limits: Limits): Promise<Picked | null> {
  try {
    if (source === 'files') {
      const { assets } = await getDocumentAsync({
        // Everything, because the systems do not know the files of 360° cameras and would grey them out.
        type: '*/*',
        multiple: true,
        base64: false,
        // On Android the picker copies on the main thread, which freezes the app: `keep` does it there.
        copyToCacheDirectory: Platform.OS === 'ios',
      });
      return assets && (await take(assets, group, limits));
    }
    const { assets } = await launchImageLibraryAsync({
      mediaTypes: group.length ? ['images'] : ['images', 'videos'],
      allowsMultipleSelection: true,
      selectionLimit: PHOTOS_MAX - group.length,
      orderedSelection: true,
      // All of these keep the file as it is.
      allowsEditing: false,
      quality: 1,
      exif: false,
      base64: false,
      preferredAssetRepresentationMode: UIImagePickerPreferredAssetRepresentationMode.Current,
      videoExportPreset: VideoExportPreset.Passthrough,
      shouldDownloadFromNetwork: true,
    });
    return assets && (await take(assets.map(fromLibrary), group, limits));
  } catch {
    // Android refuses the whole pick when one video cannot be read.
    return { files: [], refused: ['Your phone could not open one of these files. Choose again without it.'] };
  }
}

const PICKING = 'echo.upload-picking';
type Mark = { account: string; post: string | null };

/** Notes who is picking for which post, because Android may end the app while its picker is open. */
export const markPick = (mark: Mark | null) => (mark ? AsyncStorage.setItem(PICKING, JSON.stringify(mark)) : AsyncStorage.removeItem(PICKING)).catch(() => {});

/** The pick that was under way when Android ended the app. */
export async function lostPick(account: string, limits: Limits): Promise<(Picked & Pick<Mark, 'post'>) | null> {
  if (Platform.OS !== 'android') return null;
  const mark: Mark | null = JSON.parse((await AsyncStorage.getItem(PICKING)) ?? 'null');
  if (mark?.account !== account) return null;
  await markPick(null);
  const result = await getPendingResultAsync();
  return result && 'assets' in result && result.assets ? { ...(await take(result.assets.map(fromLibrary), [], limits)), post: mark.post } : null;
}
