import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', '..', 'ui', 'assets', 'reels.html'), 'utf-8');
const match = html.match(/\/\/ <reels-error-card>[^\n]*\n([\s\S]*?)\/\/ <\/reels-error-card>/);

function player() {
  assert.ok(match, 'reels-error-card markers present');
  const classes = new Set();
  const video = { poster: '', removeAttribute(name) { if (name === 'poster') this.poster = ''; } };
  const nodes = { errorTitle: {}, errorText: {} };
  const errorOverlay = {
    classList: {
      add: (name) => classes.add(name),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)),
    },
  };
  const ctx = vm.createContext({ video, errorOverlay, setMotionPlay() {}, document: { getElementById: (id) => nodes[id] } });
  vm.runInContext(`${match[1]}; this.showError = showError; this.hideError = hideError;`, ctx);
  return { ...ctx, video, classes, nodes };
}

test('a reel that cannot play keeps its poster in the video under a small notice', () => {
  const p = player();
  p.showError('No luck.', '', 'https://m.test/a-poster.jpg');
  assert.equal(p.video.poster, 'https://m.test/a-poster.jpg');
  assert.deepEqual([...p.classes].sort(), ['over-poster', 'show']);
  assert.equal(p.nodes.errorTitle.textContent, "CAN'T PLAY THIS REEL");
});

test('without a poster the card covers the player', () => {
  const p = player();
  p.showError('Nothing here.', 'NO REELS YET');
  assert.equal(p.video.poster, '');
  assert.deepEqual([...p.classes], ['show']);
});

test('the next reel starts without the notice or the old poster', () => {
  const p = player();
  p.showError('No luck.', '', 'https://m.test/a-poster.jpg');
  p.hideError();
  assert.equal(p.video.poster, '');
  assert.equal(p.classes.size, 0);
});
