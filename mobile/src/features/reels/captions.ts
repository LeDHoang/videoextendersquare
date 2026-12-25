import { useQuery } from '@tanstack/react-query';

export type Cue = { start: number; end: number; text: string };

const TIME = /(?:(\d+):)?(\d\d):(\d\d)[.,](\d{3})/;

function seconds(value: string): number {
  const match = TIME.exec(value);
  if (!match) return NaN;
  const [, hours = '0', minutes, whole, thousandths] = match;
  return Number(hours) * 3600 + Number(minutes) * 60 + Number(whole) + Number(thousandths) / 1000;
}

/** The cues of a WebVTT file, without its styling. */
export function parseCaptions(file: string): Cue[] {
  return file.split(/\r?\n[ \t]*\r?\n/).flatMap((block) => {
    const lines = block.split(/\r?\n/);
    const at = lines.findIndex((line) => line.includes('-->'));
    if (at < 0) return [];
    const [start, end] = lines[at].split('-->').map(seconds);
    const text = lines.slice(at + 1).join('\n').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
    return text && end > start ? [{ start, end, text }] : [];
  });
}

const NONE: Cue[] = [];

/** expo-video cannot add a caption file to an MP4, so the player draws the cues itself. */
export function useCaptions(url: string | null): Cue[] {
  const { data } = useQuery({
    queryKey: ['captions', url],
    enabled: url !== null,
    staleTime: Infinity,
    queryFn: async ({ signal }) => {
      const answer = await fetch(url!, { signal });
      return answer.ok ? parseCaptions(await answer.text()) : NONE;
    },
  });
  return data ?? NONE;
}
