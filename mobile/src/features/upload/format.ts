import type { Kind } from './types';

// What a file is, by its first bytes. The name can lie: the photo picker of Android calls every HEIC photo ".jpeg", and
// the server goes by the ending.

export const HEAD = 64;

type Format = { kind: Kind; ending: string; /** Endings that fit the bytes, and may tell the server more. */ also: string[] };
const FORMATS = {
  jpg: { kind: 'image', ending: 'jpg', also: ['jpeg', 'mpo', 'jps', 'insp'] },
  png: { kind: 'image', ending: 'png', also: [] },
  webp: { kind: 'image', ending: 'webp', also: [] },
  heic: { kind: 'image', ending: 'heic', also: ['heif'] },
  mp4: { kind: 'video', ending: 'mp4', also: ['mov', 'insv'] },
  mov: { kind: 'video', ending: 'mov', also: ['mp4', 'insv'] },
  mkv: { kind: 'video', ending: 'mkv', also: [] },
  webm: { kind: 'video', ending: 'webm', also: ['mkv'] },
  avi: { kind: 'video', ending: 'avi', also: [] },
  wmv: { kind: 'video', ending: 'wmv', also: [] },
} satisfies Record<string, Format>;

const HEIC = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'];

function formatOf(head: Uint8Array): keyof typeof FORMATS | 'refused' | null {
  const text = String.fromCharCode(...head);
  const brand = text.slice(8, 12);
  if (text.startsWith('\xff\xd8\xff')) return 'jpg';
  if (text.startsWith('\x89PNG')) return 'png';
  if (text.startsWith('RIFF')) return brand === 'WEBP' ? 'webp' : brand === 'AVI ' ? 'avi' : null;
  if (text.startsWith('\x1a\x45\xdf\xa3')) return text.includes('webm') ? 'webm' : 'mkv';
  if (text.startsWith('\x30\x26\xb2\x75')) return 'wmv';
  // GIF; TIFF, which most raw photos are.
  if (/^(GIF8|II\*\0|MM\0\*)/.test(text)) return 'refused';
  const box = text.slice(4, 8);
  if (box === 'ftyp') {
    if (/avi[fs]/.test(text)) return 'refused';
    return HEIC.includes(brand) ? 'heic' : brand === 'qt  ' ? 'mov' : 'mp4';
  }
  // An old QuickTime file starts without naming its type.
  return ['moov', 'mdat', 'wide', 'free', 'skip'].includes(box) ? 'mov' : null;
}

/** The kind of a file and the name to send it under, or null when ECHO does not take it. */
export function identify(head: Uint8Array, name: string | null | undefined): { kind: Kind; name: string } | null {
  const found = formatOf(head);
  const ending = /\.([a-z0-9]+)$/i.exec(name ?? '')?.[1].toLowerCase() ?? '';
  if (found === 'refused') return null;
  if (!found) {
    // Bytes that say nothing: the server has the last word on a name it knows.
    const format = Object.values<Format>(FORMATS).find((each) => each.ending === ending || each.also.includes(ending));
    return format ? { kind: format.kind, name: name! } : null;
  }
  const format: Format = FORMATS[found];
  if (name && (ending === format.ending || format.also.includes(ending))) return { kind: format.kind, name };
  const base = (name ?? '').replace(/\.[^.]*$/, '') || (format.kind === 'image' ? 'photo' : 'video');
  return { kind: format.kind, name: `${base}.${format.ending}` };
}
