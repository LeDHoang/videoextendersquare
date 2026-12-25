// The web simulation keeps the picked files in the page: after a reload they are gone.

const files = new Map<string, File>();

/** Keeps a picked file under its uri. */
export function hold(uri: string, file: File): void {
  files.set(uri, file);
}

export function picked(uri: string): File {
  const file = files.get(uri);
  if (!file) throw new Error('The file is gone');
  return file;
}

export const exists = (uri: string): boolean => files.has(uri);
export const sizeOf = (uri: string): number => picked(uri).size;
export const firstBytes = async (uri: string, length: number): Promise<Uint8Array> => new Uint8Array(await picked(uri).slice(0, length).arrayBuffer());
export const remove = (uri: string): void => void files.delete(uri);
export const copyDocument = async (uri: string, _name: string): Promise<string> => uri;
export const current = (uri: string): string => uri;
export const sweep = (_keep: string[]): void => {};
