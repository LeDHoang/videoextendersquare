import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';

// Screen-reader fixes from the 2026-12-17 browser and accessibility pass
// (docs/verify-2026-12-17/browsers-a11y.md, area 3).
const here = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(join(here, '..', '..', 'ui', 'assets', 'reels.html'), 'utf-8');

function cssRule(selector) {
  const match = html.match(new RegExp(`\\n  ${selector.replace(/[.#]/g, '\\$&')} \\{([^}]*)\\}`));
  assert.ok(match, `${selector} rule present`);
  return match[1];
}

test('the hidden error overlay is out of the accessibility tree and the Tab order', () => {
  assert.match(cssRule('.video-error-overlay'), /visibility: hidden;/);
  assert.match(cssRule('.video-error-overlay.show'), /visibility: visible;/);
});

test('the focusable player frame has a role and a name', () => {
  assert.match(html, /<div class="reels-phone-frame" id="reelsFrame" tabindex="0" role="region" aria-label="Reels player">/);
});

test('showFlash announces words but not bare icons', () => {
  assert.match(html, /<div class="sx-sr-only" id="playerStatus" role="status" aria-live="polite"><\/div>/);
  assert.match(cssRule('#playerStatus'), /clip: rect\(0, 0, 0, 0\);/);
  const fn = html.match(/    function showFlash\(icon\) \{[\s\S]*?\n    \}\n/);
  assert.ok(fn, 'showFlash present');
  const status = { textContent: '' };
  const flash = { textContent: '', classList: { add() {}, remove() {} } };
  const ctx = {
    document: { getElementById: (id) => (id === 'playerStatus' ? status : null) },
    centerFlash: flash,
    setTimeout: () => {},
  };
  vm.runInNewContext(`${fn[0]}\nshowFlash('▶');`, ctx);
  assert.equal(status.textContent, '');
  assert.equal(flash.textContent, '▶');
  vm.runInNewContext(`${fn[0]}\nshowFlash('REPORT SUBMITTED');`, ctx);
  assert.equal(status.textContent, 'REPORT SUBMITTED');
});

test('closing the save dialog sends focus back to its opener', () => {
  const fn = html.match(/    function closeCollectOverlay\(\) \{[\s\S]*?\n    \}\n/);
  assert.ok(fn, 'closeCollectOverlay present');
  assert.match(fn[0], /const focusWasInDialog = !!collectMenuPanel && \(collectMenuPanel\.contains\(document\.activeElement\)/);
  assert.match(fn[0], /if \(focusWasInDialog\) \{\n\s+try \{ if \(saveBtn && !saveBtn\.closest\('\[hidden\]'\)\) saveBtn\.focus\(\{ preventScroll: true \}\); else if \(moreBtn\) moreBtn\.focus/);
  // Focus moves before the panel's own state is torn down further.
  assert.ok(fn[0].indexOf('focusWasInDialog) {') < fn[0].indexOf("frame.classList.remove('sx-collect-open')"));
});

// Narrow-width (375/320 px) and reduced-motion fixes from the same pass (areas 4 and 5).
const globalCss = readFileSync(join(here, '..', 'src', 'styles', 'global.css'), 'utf-8');

test('comment header wraps its actions instead of covering the name', () => {
  assert.match(cssRule('.comment-item-head'), /flex-wrap: wrap;/);
  assert.match(html, /\.comment-item-head-left \{ display: flex; align-items: center; gap: 8px; min-width: auto; flex: 1 1 auto; \}/);
});

test('reel titles break between words, not mid-word', () => {
  const rule = cssRule('.meta-title');
  assert.doesNotMatch(rule, /break-all/);
  assert.match(rule, /overflow-wrap: anywhere;/);
});

test('the report dialog keeps margin:auto so it is centred despite the player reset', () => {
  assert.match(html, /\.reels-report-dialog \{ margin:auto;/);
});

test('jumping to a comment does not smooth-scroll under reduced motion', () => {
  assert.match(html, /scrollIntoView\(\{ block: 'center', behavior: prefersReducedMotion\(\) \? 'auto' : 'smooth' \}\)/);
  assert.doesNotMatch(html, /behavior: 'smooth'/);
});

test('share dialog header lets its title shrink; minimised dock fits a 320 px screen', () => {
  const header = globalCss.match(/\n\.sx-share-dialog > header div \{([^}]*)\}/);
  assert.ok(header, 'share dialog header rule present');
  assert.match(header[1], /flex: 1;/);
  assert.match(header[1], /min-width: 0;/);
  assert.match(globalCss, /\.sx-message-dock\.sx-minimized \{ inset: auto 0 0 auto; width: min\(340px, 100vw\);/);
});

// iOS Safari findings from the same pass (areas 1-2).
test('a hidden follow pill stays hidden despite its display rule', () => {
  assert.match(cssRule('.follow-pill'), /display: inline-flex;/);
  assert.match(html, /\n  \.follow-pill\[hidden\] \{ display: none; \}/);
});

test('holding the picture starts no iOS text selection or callout', () => {
  assert.match(html, /\n  #videoWrap, #videoWrap \* \{ -webkit-user-select: none; -webkit-touch-callout: none; \}/);
});

// Mobile UX pass in the iOS Simulator (2026-12-17, iPhone SE / 17 / 17 Pro Max).
test('opening comments on a phone or signed out does not raise the keyboard', () => {
  const fn = html.match(/    function drawerFocusTarget\(\) \{[\s\S]*?\n    \}\n/);
  assert.ok(fn, 'drawerFocusTarget present');
  const run = (coarse, user) => vm.runInNewContext(`${fn[0]}\ndrawerFocusTarget();`, {
    window: { matchMedia: () => ({ matches: coarse }) },
    currentUser: user,
    commentInput: 'input',
    closeDrawerBtn: 'close',
  });
  assert.equal(run(false, { username: 'a' }), 'input');
  assert.equal(run(true, { username: 'a' }), 'close');
  assert.equal(run(false, null), 'close');
  assert.match(html, /const target = drawerFocusTarget\(\);/);
  assert.doesNotMatch(html, /setTimeout\(\(\) => commentInput && commentInput\.focus\(\), 150\)/);
});

test('a reel ending with the comments drawer open replays instead of moving on', () => {
  assert.match(html, /if \(isAutoNext && !look\.on && !drawerBlocksPlayer\(\)\) \{/);
  // Image posts end on a timer, not 'ended'; they hold too.
  assert.match(html, /if \(isAutoNext && !drawerBlocksPlayer\(\)\) nextVideo\('autoplay'\);/);
});

test('the creator name gets a thumb-sized target on touch screens', () => {
  const coarse = html.match(/@media \(pointer: coarse\) \{\n[\s\S]*?\.meta-creator \{([^}]*)\}/);
  assert.ok(coarse, 'coarse .meta-creator rule present');
  assert.match(coarse[1], /padding: 12px 0;/);
  assert.match(coarse[1], /margin: -12px 0;/);
});

test('footer links are padded to a tap target on phones', () => {
  assert.match(globalCss, /\.sx-footer-link \{\n    display: inline-block;\n    padding: 10px 4px;\n  \}/);
});

test('sans text falls back to Menlo for the symbols iOS sans fonts lack', () => {
  const tokens = readFileSync(join(here, '..', 'src', 'styles', 'tokens.css'), 'utf-8');
  const face = tokens.match(/@font-face \{\n  font-family: 'SX Symbols';([^}]*)\}/);
  assert.ok(face, 'SX Symbols face present');
  assert.match(face[1], /src: local\('Menlo-Regular'\), local\('Menlo'\);/);
  // Only the listed symbols: letters and other scripts must keep Instrument Sans / the system font.
  assert.match(face[1], /unicode-range: U\+21B5, U\+21C4, U\+2315, U\+2500, U\+2550, U\+25A6, U\+25B6, U\+263A, U\+26A1, U\+2715, U\+2794;/);
  assert.match(tokens, /--sx-font-sans: 'Instrument Sans', 'SX Symbols', ui-sans-serif/);
  // Serif labels (search result marks, the menu's close button) need the same fallback.
  assert.match(tokens, /--sx-font-display: 'Fraunces', 'SX Symbols', Georgia/);
});
