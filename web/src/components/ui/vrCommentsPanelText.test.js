import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

// UMD module: under Node it exports through module.exports.
const ui = createRequire(import.meta.url)('../../../../ui/assets/vr_ui_canvas.js');

// Canvas stub: records every fillText with the font in force; text measures
// 0.6em per glyph, the mono advance the panel's layout assumes.
function recordingCtx() {
  const calls = [];
  const state = { font: '10px sans-serif', textBaseline: 'alphabetic' };
  const px = () => Number(/([\d.]+)px/.exec(state.font)[1]);
  const noop = () => ({ addColorStop() {} });
  const target = {
    calls,
    measureText: (text) => ({ width: String(text).length * 0.6 * px() }),
    fillText: (text, x, y) => calls.push({ text: String(text), x, y, font: state.font, size: px(), baseline: state.textBaseline }),
  };
  return new Proxy(target, {
    get: (t, k) => (k in t ? t[k] : k in state ? state[k] : noop),
    set: (t, k, v) => { state[k] = v; return true; },
  });
}

const ITEM = {
  available: true,
  title: 'A long reel title that wraps onto a second line of the creator block for sure',
  caption: 'A caption long enough to need two lines in the panel, so the block is at its fullest height here',
  tags: ['travel', 'city'],
  location: { city: 'Hanoi', country: 'Vietnam' },
  stereo_layout: 'sbs',
  width: 3840,
  height: 1080,
  likes: 1234,
  views: 56789,
  created_at: new Date().toISOString(),
  creator: { username: 'maker', display_name: 'Maker Name' },
};
const COMMENTS = [
  { id: 'c1', author_name: 'Sixteen chars ab', text: 'First comment body that runs long enough to wrap onto a second line of the card', timestamp: 3725, likes: 12 },
  { id: 'c2', parent_id: 'c1', author_name: 'Replier', text: 'A reply', timestamp: null, likes: 0 },
];

function render() {
  const ctx = recordingCtx();
  ui.renderCommentsPanelCanvas(ctx, { comments: COMMENTS, item: ITEM, itemState: { canFollow: true }, user: { id: 'u' } });
  const find = (text) => ctx.calls.find((c) => c.text === text);
  return { ctx, find };
}

describe('VR comments panel text (C1: about 10% bigger)', () => {
  it('draws each text 10% above its base size', () => {
    const { find, ctx } = render();
    const sizes = {
      'Sixteen chars ab': 12.1, // author name (11px base)
      REPLY: 11, // 10px base
      12: 13.2, // like count (12px base)
      COMMENTS: 12.1,
      '(2)': 12.1,
      '+ ADD COMMENT': 12.1, // input hint (11px base)
      'Maker Name': 17.6, // creator (16px base)
      M: 22, // avatar initial (20px base)
      FOLLOW: 12.1,
      '✕': 15.4,
      '#travel': 11,
    };
    for (const [text, size] of Object.entries(sizes)) {
      expect(find(String(text)), text).toBeTruthy();
      expect(find(String(text)).size, text).toBe(size);
    }
    // Body text 13px → 14.3px; title 15px → 16.5px; caption 12px → 13.2px.
    expect(ctx.calls.find((c) => c.text.startsWith('First comment')).size).toBe(14.3);
    expect(ctx.calls.find((c) => c.text.startsWith('A LONG REEL')).size).toBe(16.5);
    expect(ctx.calls.find((c) => c.text.startsWith('A caption')).size).toBe(13.2);
    // Nothing in the panel is drawn below 11px.
    expect(Math.min(...ctx.calls.map((c) => c.size))).toBeGreaterThanOrEqual(11);
  });

  it('keeps the panel size and fits the fullest creator block', () => {
    render();
    expect([ui.CPANEL_W, ui.CPANEL_H]).toEqual([560, 920]);
    // The fullest creator block still ends within its budget (CP_INFO_H).
    expect(ui.commentsListTop()).toBeLessThanOrEqual(ui.CP_LIST_TOP);
  });

  it('wrapped lines do not overlap and stay inside their row', () => {
    const { ctx } = render();
    const title = ctx.calls.filter((c) => c.baseline === 'top' && c.size === 16.5);
    const caption = ctx.calls.filter((c) => c.baseline === 'top' && c.size === 13.2);
    const body = ctx.calls.filter((c) => c.baseline === 'top' && c.size === 14.3 && c.y > ui.commentsListTop()
      && c.y < ui.commentsListTop() + ui.CP_ITEM_H);
    for (const lines of [title, caption, body]) {
      expect(lines.length).toBe(2);
      expect(lines[1].y - lines[0].y).toBeGreaterThanOrEqual(lines[0].size * 1.2);
    }
    expect(caption[0].y).toBeGreaterThanOrEqual(title[1].y + title[1].size * 1.2);
    const rowTop = ui.commentsListTop();
    expect(body[1].y + body[1].size * 1.2).toBeLessThanOrEqual(rowTop + ui.CP_ITEM_H - 4);
  });

  it('name and time-pill hit areas cover the bigger text', () => {
    const { find } = render();
    const name = find('Sixteen chars ab');
    const nameEnd = name.x + name.text.length * 0.6 * name.size;
    const opts = { comments: COMMENTS, item: ITEM, itemState: { canFollow: true } };
    expect(ui.resolveCommentsPanelRegion(nameEnd - 1, name.y, opts)).toBe('profile:Sixteen chars ab');
    const time = find(ui.formatTime(3725));
    const timeEnd = time.x + time.text.length * 0.6 * time.size;
    expect(ui.resolveCommentsPanelRegion(timeEnd + 1, time.y, opts)).toBe('seek:c1');
    const follow = find('FOLLOW');
    const followEnd = follow.x + follow.text.length * 0.6 * follow.size;
    expect(ui.resolveCommentsPanelRegion(followEnd + 1, follow.y, opts)).toBe('follow');
  });
});
