import { richParts } from '@/features/profile/richParts';

const kinds = (text: string) => richParts(text).map((part) => [part.kind, part.text]);

test('finds tags, names and links, and leaves the punctuation after a link', () => {
  expect(kinds('Boats #são_paulo by @mina, see www.example.com/me).')).toEqual([
    ['text', 'Boats '],
    ['tag', '#são_paulo'],
    ['text', ' by '],
    ['mention', '@mina'],
    ['text', ', see '],
    ['link', 'example.com/me'],
    ['text', ').'],
  ]);
  expect(richParts('www.example.com')).toEqual([{ kind: 'link', text: 'example.com', url: 'https://www.example.com' }]);
});

test('an address of mail and other schemes stay text', () => {
  expect(kinds('me@example.com javascript:alert(1) a#b')).toEqual([['text', 'me@example.com javascript:alert(1) a#b']]);
});
