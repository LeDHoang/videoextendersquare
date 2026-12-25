/** The tags of a post or a pack, as typed: "night, #sea". */
export const tagsText = (tags: string[]) => tags.join(', ');

export function parseTags(text: string): string[] {
  const seen = new Set<string>();
  return text
    .split(/[,\n#]/)
    .map((tag) => tag.trim())
    .filter((tag) => tag && !seen.has(tag.toLowerCase()) && seen.add(tag.toLowerCase()));
}

export const TAGS_HINT = 'Up to 5, with a comma between them.';
export const tagsError = (text: string) => (parseTags(text).length > 5 ? 'Use 5 tags at most.' : null);

/** The server keeps no order. */
export const sameTags = (a: string[], b: string[]) => a.map((tag) => tag.toLowerCase()).sort().join() === b.map((tag) => tag.toLowerCase()).sort().join();
