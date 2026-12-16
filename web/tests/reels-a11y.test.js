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
