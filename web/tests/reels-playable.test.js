import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', '..', 'ui', 'assets', 'reels.html'), 'utf-8');
const match = html.match(/\/\/ <reels-playable>[^\n]*\n([\s\S]*?)\/\/ <\/reels-playable>/);

// Fresh sandbox per case: the HEVC probes cache their answer.
function player(supported) {
  assert.ok(match, 'reels-playable markers present');
  const video = { canPlayType: (type) => (supported.some((s) => type.includes(s)) ? 'probably' : '') };
  const ctx = vm.createContext({ video });
  vm.runInContext(`${match[1]}; this.masterPlayable = masterPlayable;`, ctx);
  return ctx.masterPlayable;
}

const L150 = 'L150';
const L180 = 'L180';

test('h264_3840_square_not_playable', () => {
  const playable = player([L150, L180, 'avc1']);
  assert.equal(playable({ master_codec: 'h264', width: 3840, height: 3840 }), false);
});

test('h264_1080_playable', () => {
  assert.equal(player([])({ master_codec: 'h264', width: 1920, height: 1080 }), true);
});

test('h264_without_size_playable', () => {
  assert.equal(player([])({ master_codec: 'h264', width: null, height: null }), true);
});

test('hevc_3840_needs_L180', () => {
  const entry = { master_codec: 'hevc', width: 3840, height: 3840 };
  assert.equal(player([L150])(entry), false);
  assert.equal(player([L150, L180])(entry), true);
});

test('hevc_2048_uses_L150', () => {
  const entry = { master_codec: 'hevc', width: 2048, height: 2048 };
  assert.equal(player([L150])(entry), true);
  assert.equal(player([L180])(entry), false);
});
