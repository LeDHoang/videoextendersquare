// The web simulation keeps the picked files in the page: after a reload they are gone.

const files = new Map<string, Blob>();

export function picked(uri: string): Blob {
  const file = files.get(uri);
  if (!file) throw new Error('The file is gone');
  return file;
}

export const exists = (uri: string): boolean => files.has(uri);
export const sizeOf = (uri: string): number => picked(uri).size;
export const firstBytes = async (uri: string, length: number): Promise<Uint8Array> => new Uint8Array(await picked(uri).slice(0, length).arrayBuffer());
export const remove = (uri: string): void => void files.delete(uri);
export async function keep(uri: string, _name: string, file?: Blob): Promise<string> {
  if (file) files.set(uri, file);
  return uri;
}
export const current = (uri: string): string => uri;
export const sweepPieces = (): void => {};
export const sweep = (_keep: string[]): void => {};
