import { buildPage, webAsset } from './build';
import { LOOK_PAGE } from './generated';
import { lookPage } from './index';

const config = {
  kind: 'video' as const,
  sources: [{ url: 'https://media.example/a.mp4', layout: 'mono' as const }],
  projection: 'equirect360' as const,
  geometry: null,
  windowAspect: 2,
  start: 0,
  muted: true,
  paused: false,
  still: false,
};

test('the page the app ships is the one its sources make', () => {
  // Fails after a change to ui/assets/vr_lens.js or to this folder: run `node src/features/look/page/build.js`.
  expect(LOOK_PAGE === buildPage()).toBe(true);
});

test("the web player's lens maths is inside, whole", () => {
  expect(lookPage(config)).toContain(webAsset('vr_lens.js'));
});

test('a post cannot put markup into the page', () => {
  const page = lookPage({ ...config, sources: [{ url: 'https://media.example/</script><script>alert(1)</script>', layout: 'mono' }] });
  expect(page).not.toContain('<script>alert(1)');
  const block = page.match(/<script id="config" type="application\/json">(.*?)<\/script>/)![1];
  expect(JSON.parse(block).sources[0].url).toBe('https://media.example/</script><script>alert(1)</script>');
});
