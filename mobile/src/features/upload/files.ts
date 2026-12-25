import { Directory, File, FileMode, Paths } from 'expo-file-system';

// The picked files on the phone. The pickers put a copy into the app's cache folder, and it stays there until the post exists.

/** Folder names in the cache: copies of the two pickers, and the pieces under way. */
export const PIECES = 'UploadPieces';
const COPIES = ['ImagePicker', 'DocumentPicker'];

export const exists = (uri: string): boolean => new File(uri).exists;

export const sizeOf = (uri: string): number => new File(uri).size;

export async function firstBytes(uri: string, length: number): Promise<Uint8Array> {
  const handle = new File(uri).open(FileMode.ReadOnly);
  try {
    return await handle.readBytes(length);
  } finally {
    handle.close();
  }
}

export function remove(uri: string): void {
  const file = new File(uri);
  if (file.exists) file.delete();
}

/**
 * Makes sure that a picked file stays readable, and returns its uri. The pickers leave a copy, except for documents on
 * Android: there the right to read one ends with the app's process, so it is copied under `name`.
 */
export async function keep(uri: string, name: string, _file?: Blob): Promise<string> {
  if (!uri.startsWith('content:')) return uri;
  const folder = new Directory(Paths.cache, 'DocumentPicker');
  folder.create({ intermediates: true, idempotent: true });
  const copy = new File(folder, name);
  await new File(uri).copy(copy);
  return copy.uri;
}

/** Which folder a copy is in, and its path from there. */
function placeOf(uri: string): [folder: string, rest: string] | null {
  const folder = COPIES.find((name) => uri.includes(`/${name}/`));
  return folder ? [folder, uri.slice(uri.lastIndexOf(`/${folder}/`) + folder.length + 2)] : null;
}

/** The same file after a restart: an app update gives the app's folders a new path on iOS. */
export function current(uri: string): string {
  const place = placeOf(uri);
  return place ? `${Paths.cache.uri.replace(/\/*$/, '')}/${place.join('/')}` : uri;
}

/** Deletes the pieces that an earlier run was sending. Not while one is under way. */
export function sweepPieces(): void {
  const folder = new Directory(Paths.cache, PIECES);
  if (folder.exists) folder.delete();
}

/** Deletes the copies that earlier runs left behind, except the files in `keep`. */
export function sweep(keep: string[]): void {
  // By name, not by uri: iOS writes the same folder as /var and as /private/var. Every copy has a random name.
  const kept = new Set(keep.map((uri) => placeOf(uri)?.[1]));
  for (const name of COPIES) {
    const folder = new Directory(Paths.cache, name);
    if (!folder.exists) continue;
    for (const entry of folder.list()) {
      if (!kept.has(entry.name)) entry.delete();
    }
  }
}
