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

/** A copy of our own of a document, under a new `name`. On Android the right to read the original ends with the app's process. */
export async function copyDocument(uri: string, name: string): Promise<string> {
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

/** Deletes what earlier runs left behind, except the files in `keep`. */
export function sweep(keep: string[]): void {
  // By name, not by uri: iOS writes the same folder as /var and as /private/var. Both pickers use random names.
  const kept = new Set(keep.map((uri) => placeOf(uri)?.[1].split('/')[0]));
  for (const name of [PIECES, ...COPIES]) {
    const folder = new Directory(Paths.cache, name);
    if (!folder.exists) continue;
    for (const entry of folder.list()) {
      if (!kept.has(entry.name)) entry.delete();
    }
  }
}
