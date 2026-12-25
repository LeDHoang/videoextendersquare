export type RichPart = { text: string } & ({ kind: 'text' } | { kind: 'tag' | 'mention'; name: string } | { kind: 'link'; url: string });

const TOKEN = /(https?:\/\/[^\s<]+|www\.[^\s<]+)|#([\p{L}\p{N}_-]*[\p{L}\p{N}_])|@([A-Za-z0-9_]{3,30})(?![A-Za-z0-9_])/giu;
/** Punctuation of the sentence around a link. */
const TRAILING = /[.,;:!?)\]}'"»”’]+$/;

/** Splits what a person wrote into text, #tags, @names and web links. */
export function richParts(input: string): RichPart[] {
  const parts: RichPart[] = [];
  let end = 0;
  for (const match of input.matchAll(TOKEN)) {
    // "a#b" and "me@example.com" are neither a tag nor a name.
    if (match.index > 0 && /[\p{L}\p{N}_@#/.&-]/u.test(input[match.index - 1]!)) continue;
    const [whole, link, tag, mention] = match;
    const text = link ? whole.replace(TRAILING, '') : whole;
    if (match.index > end) parts.push({ kind: 'text', text: input.slice(end, match.index) });
    if (link) parts.push({ kind: 'link', text: shortLink(text), url: /^https?:/i.test(text) ? text : `https://${text}` });
    else if (tag) parts.push({ kind: 'tag', text, name: tag });
    else parts.push({ kind: 'mention', text, name: mention! });
    end = match.index + text.length;
  }
  if (end < input.length) parts.push({ kind: 'text', text: input.slice(end) });
  return parts;
}

/** A web address as people say it: "example.com/me". */
export const shortLink = (url: string) => url.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '');
