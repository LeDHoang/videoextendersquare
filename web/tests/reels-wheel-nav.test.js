import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', '..', 'ui', 'assets', 'reels.html'), 'utf-8');

function block(name) {
  const match = html.match(new RegExp(`// <${name}>\\n([\\s\\S]*?)// </${name}>`));
  assert.ok(match, `${name} markers present`);
  return match[1];
}

// The wheel over the reel: a mouse wheel, a trackpad, or the Quest joystick
// pointed at the reel in Quest Browser.
function loadWheel() {
  const listeners = {};
  const clock = { now: 0, timers: [] };
  const moves = [];
  const context = {
    setTimeout(fn, ms) { const timer = { fn, at: clock.now + ms }; clock.timers.push(timer); return timer; },
    clearTimeout(timer) { clock.timers = clock.timers.filter((t) => t !== timer); },
    frame: { addEventListener(type, fn) { listeners[type] = fn; } },
    drawerBlocksPlayer: () => false,
    isCurrentFullscreen: () => false,
    applyPan() {},
    panX: 0,
    nextVideo: () => moves.push('next'),
    prevVideo: () => moves.push('prev'),
  };
  vm.createContext(context);
  vm.runInContext(block('reels-wheel-nav'), context);
  const advance = (ms) => {
    clock.now += ms;
    const due = clock.timers.filter((t) => t.at <= clock.now);
    clock.timers = clock.timers.filter((t) => t.at > clock.now);
    due.forEach((t) => t.fn());
  };
  const wheel = (deltaY, extra = {}) => {
    const event = { deltaY, deltaX: 0, deltaMode: 0, prevented: false, preventDefault() { this.prevented = true; }, ...extra };
    listeners.wheel(event);
    return event;
  };
  return { wheel, advance, moves };
}

test('one wheel notch moves one reel each way', () => {
  const { wheel, advance, moves } = loadWheel();
  assert.equal(wheel(120).prevented, true, 'the page does not scroll under the reel');
  advance(500);
  wheel(-120);
  advance(500);
  assert.deepEqual(moves, ['next', 'prev']);
});

test('small steps add up: a joystick push or trackpad swipe moves one reel', () => {
  const { wheel, advance, moves } = loadWheel();
  for (let i = 0; i < 30; i++) { wheel(8); advance(16); }
  assert.deepEqual(moves, ['next'], 'one reel for the whole push');
  advance(500);
  for (let i = 0; i < 30; i++) { wheel(-8); advance(16); }
  assert.deepEqual(moves, ['next', 'prev']);
});

test('a tiny nudge or a quick spin of the wheel moves at most one reel', () => {
  const { wheel, advance, moves } = loadWheel();
  wheel(4); advance(16); wheel(4);
  advance(500);
  assert.deepEqual(moves, [], 'a nudge is not a swipe');
  for (let i = 0; i < 5; i++) { wheel(120); advance(40); }
  assert.deepEqual(moves, ['next']);
});

test('line-mode wheels (Firefox) count in lines', () => {
  const { wheel, moves } = loadWheel();
  wheel(3, { deltaMode: 1 });
  assert.deepEqual(moves, ['next']);
});
