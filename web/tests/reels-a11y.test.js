import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import { englishT } from './player-i18n.js';
import { JSDOM } from 'jsdom';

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
  assert.match(html, /<div class="reels-phone-frame" id="reelsFrame" tabindex="0" role="region" aria-label="Reels player"(?: data-i18n-aria="rp\.reelsPlayer")?>/);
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
  assert.match(fn[0], /if \(focusWasInDialog\) \{\n[^\n]*\n\s+setTimeout\(\(\) => \{\n\s+if \(collectOpen\) return;\n\s+try \{ if \(saveBtn && !saveBtn\.closest\('\[hidden\]'\)\) saveBtn\.focus\(\{ preventScroll: true \}\); else if \(moreBtn\) moreBtn\.focus/);
  // The rail is visibility:hidden while the dialog is up, and a hidden button cannot take focus.
  assert.ok(fn[0].indexOf("frame.classList.remove('sx-collect-open')") < fn[0].indexOf('collectMenuPanel.close()'));
  assert.ok(fn[0].indexOf('collectMenuPanel.close()') < fn[0].indexOf('focusWasInDialog) {'));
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
  const run = (coarse, user, reel = {}) => vm.runInNewContext(`${fn[0]}\ndrawerFocusTarget();`, {
    videoData: [reel],
    idx: 0,
    window: { matchMedia: () => ({ matches: coarse }) },
    currentUser: user,
    commentInput: 'input',
    closeDrawerBtn: 'close',
  });
  assert.equal(run(false, { username: 'a' }), 'input');
  assert.equal(run(true, { username: 'a' }), 'close');
  assert.equal(run(false, null), 'close');
  assert.equal(run(false, { username: 'a' }, { comments_enabled: false }), 'close', 'no form to focus while comments are off');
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

test('the reel creator shows @handle and display name on two lines on phones', () => {
  assert.match(html, /handle\.className = 'meta-creator-handle';\n\s*handle\.textContent = '@' \+ creator\.username;/);
  assert.match(html, /name\.className = 'meta-creator-name';\n\s*name\.textContent = creator\.display_name;/);
  assert.match(html, /\.meta-creator-name::before \{\n    content: ' · ';/);
  const phone = html.match(/@media \(max-width: 480px\) \{\n[\s\S]*?    \/\* @handle on one line[\s\S]*?\.meta-creator-name::before \{\n      content: none;/);
  assert.ok(phone, 'phone rule splits the creator onto two lines');
  assert.match(phone[0], /\.meta-creator-handle,\n    \.meta-creator-name \{\n      display: block;/);
});

test('signed-in Safari pass fixes: opaque toggled keys, no repeated name, card clear of the rail', () => {
  assert.match(html, /\.action-btn\.active \{\n    \/\*[\s\S]*?\*\/\n    background: color-mix\(in srgb, var\(--sx-accent\) 14%, var\(--sx-surface-2\)\);/);
  assert.doesNotMatch(html, /\.action-btn(\.active|:hover) \{\n    background: color-mix\(in srgb, var\(--sx-accent\) 14%, transparent\);/);
  assert.match(html, /creator\.display_name\.toLowerCase\(\) !== creator\.username\.toLowerCase\(\)/);
  assert.match(html, /currentUser && currentUser\.role === 'admin'\n\s*\? "Your browser can't play this reel's format\. Choose PLAYS EVERYWHERE/);
  assert.match(html, /: "Your browser can't play this reel's format\. Skip to the next reel\.", '', poster\);/);
  assert.match(html, /@media \(max-width: 480px\) \{\n    \/\* The card's text stays clear of the rail[\s\S]*?\.video-error-overlay \{\n      padding-left: 72px;\n      padding-right: 72px;/);
});

test('the player overlay shows no file size: it means nothing to a viewer', () => {
  assert.doesNotMatch(html, /id="metaSize"/);
  assert.doesNotMatch(html, /metaSize/);
});

test('profile on phones: REPORT and BLOCK behind a More key, less air in the hero', () => {
  assert.match(globalCss, /\.sx-pf-actions \.sx-pf-more-toggle \{\n  display: none;/);
  assert.match(globalCss, /@media \(max-width: 480px\) \{\n  \.sx-pf-actions \.sx-pf-more-toggle \{\n    display: inline-flex;\n  \}\n\n  \.sx-pf-more:not\(\.sx-open\) \{\n    display: none;/);
  assert.match(globalCss, /\.sx-wide-page \.sx-pf-hero \{\n    \/\* 24px clears[^*]*\*\/\n    padding-top: var\(--sx-5\);/);
  // Avatar the size of a highlighted pack tile (76px), and the highlights heading clear of the rule.
  assert.match(globalCss, /\.sx-pf-hero-main \.sx-profile-avatar--large \{\n    flex: 0 0 auto;\n    width: 76px;\n    height: 76px;/);
  assert.match(globalCss, /\.sx-pf-hero \+ \.sx-pf-highlights \{\n    margin-top: var\(--sx-4\);/);
  assert.match(globalCss, /\.sx-pf-hero-main \.sx-pf-identity \{\n    flex: 1 1 auto;\n    min-width: 0;/);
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

// Phone layout review in the iOS Simulator (2026-12-17, second round).
const editorialCss = readFileSync(join(here, '..', 'src', 'styles', 'editorial.css'), 'utf-8');

test('phones keep the rail keys at 44px: no 1.2x fullscreen scale and no card behind them', () => {
  const phone = html.match(/@media \(max-width: 480px\) \{\n    \.reels-phone-frame:fullscreen \.reels-actions,[\s\S]*?\n  \}\n\n/);
  assert.ok(phone, 'phone fullscreen rail rule present');
  assert.match(phone[0], /transform: none !important;/);
  assert.match(phone[0], /right: max\(66px, calc\(58px \+ env\(safe-area-inset-right\)\)\) !important;/);
  assert.match(html, /\.reels-cluster,\n    #railPrimary \{\n      background: transparent;/);
  // The paper theme draws its own card; phones drop that too.
  assert.match(editorialCss, /@media \(max-width: 480px\) \{\n  :root:not\(\[data-theme='dark'\]\) #sxReelsRoot#sxReelsRoot \.reels-cluster \{\n    background: transparent;/);
});

test('the comments header keys are the same 44px on touch screens', () => {
  assert.match(html, /\.drawer-close-btn,\n    \.drawer-sync-filter \{\n      min-width: 44px;\n      min-height: 44px;/);
});

test('opening comments from a tap moves focus without drawing a ring', () => {
  assert.match(html, /target\.focus\(touchOpen \? \{ preventScroll: true, focusVisible: false \} : \{ preventScroll: true \}\)/);
});

test('signed out, the comments footer shows one SIGN IN, not two', () => {
  const fn = html.match(/    function refreshAccountUI\(\) \{[\s\S]*?\n    \}\n/);
  assert.ok(fn, 'refreshAccountUI present');
  const el = () => ({ textContent: '', title: '', hidden: false, appendChild() {} });
  const ctx = { accountBtn: el(), accountAvatar: el(), accountName: el(), commentSubmitBtn: el(), currentUser: null, document: { createElement: el }, __t: englishT };
  vm.runInNewContext(`${fn[0]}\nrefreshAccountUI();`, ctx);
  assert.equal(ctx.accountBtn.hidden, true);
  assert.equal(ctx.commentSubmitBtn.textContent, 'SIGN IN');
  ctx.currentUser = { username: 'a' };
  vm.runInNewContext(`${fn[0]}\nrefreshAccountUI();`, ctx);
  assert.equal(ctx.accountBtn.hidden, false);
  assert.match(html, /\.account-btn\[hidden\] \{ display: none; \}/);
});

test('explore shows two tiles per row on phones, with no chip collisions', () => {
  const phone = globalCss.match(/@media \(max-width: 719px\) \{\n  \.sx-explore-grid:not\(\.sx-explore-grid--stack\) \{[\s\S]*?\n\}\n/);
  assert.ok(phone, 'phone explore grid rule present');
  assert.match(phone[0], /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(phone[0], /\.sx-explore-share \{\n    display: none;/);
  // One overlay row on top: avatar only, then the badge; your own posts drop the chip.
  assert.match(phone[0], /\.sx-explore-creator strong,\n[^{]*:has\(\.sx-explore-owner-actions\) \.sx-explore-creator,\n[^{]*\.sx-explore-stats > span:nth-child\(3\),[\s\S]*?\.sx-explore-kind\[data-context-only\] \{\n    display: none;/);
  assert.match(phone[0], /\.sx-explore-kind \{\n    top: 8px;\n    right: auto;\n    left: 8px;/);
  assert.match(phone[0], /:not\(:has\(\.sx-explore-owner-actions\)\) \.sx-explore-kind \{\n    left: calc\(8px \+ var\(--sx-chip\) \+ 6px\);/);
  assert.match(globalCss, /\.sx-explore-tile:has\(\.sx-explore-owner-actions\) \.sx-explore-kind \{\n  top: calc\(8px \+ var\(--sx-chip\) \+ 6px\);/);
});

test('profile header puts the avatar beside the name on phones', () => {
  assert.match(globalCss, /\.sx-pf-hero-main \.sx-profile-avatar--large \{\n    flex: 0 0 auto;\n    width: 76px;/);
  assert.doesNotMatch(globalCss, /\.sx-pf-hero-main \{\n    flex-direction: column;/);
});

test('touch controls reach 44px and phone fields never trigger iOS zoom', () => {
  const coarse = globalCss.match(/@media \(pointer: coarse\) \{\n  \.sx-btn,\n  \.sx-seg button,[\s\S]*?\}\n\}/);
  assert.ok(coarse, 'coarse min-height rule present');
  for (const sel of ['.sx-ps-btn', '.sx-cr-switch button', '.sx-pf-select', '.sx-pf-more-btn']) {
    assert.ok(coarse[0].includes(sel), `${sel} in the 44px list`);
  }
  // These are drawn in later stylesheets, so their touch size lives there.
  assert.match(editorialCss, /@media \(pointer: coarse\) \{\n  \.sx-xh-tab,\n  \.sx-xh-chip \{\n    min-height: var\(--sx-control-h-lg, 44px\);/);
  const uploadCss = readFileSync(join(here, '..', 'src', 'styles', 'upload-media.css'), 'utf-8');
  assert.match(uploadCss, /@media \(pointer: coarse\) \{\n  \.sx-media-tabs button \{\n    min-height: var\(--sx-control-h-lg, 44px\);/);
  assert.match(globalCss, /textarea\.sx-ps-input,\n  select\.sx-pf-select,\n  textarea\.sx-textarea \{\n    font-size: max\(16px, 1em\);/);
});

test('Explore on phones: SHUFFLE is a 44px icon key, filters stay in view in one short strip', () => {
  const phone = globalCss.match(/@media \(max-width: 600px\) \{\n  \/\* SHUFFLE shrinks[\s\S]*?\n\}\n/);
  assert.ok(phone, 'phone explore rule present');
  assert.match(phone[0], /\.sx-xh-btn--icon-phone \{\n    width: 44px;\n    min-height: 44px;/);
  assert.match(phone[0], /\.sx-xh-btn--icon-phone > span:not\(\.sx-xh-btn-icon\) \{\n    position: absolute;[\s\S]*?clip: rect\(0, 0, 0, 0\);/);
  assert.match(phone[0], /\.sx-explore-filters \.sx-xh-stats \{\n    display: none;/);
  assert.match(phone[0], /\.sx-explore-filters \.sx-xh-chip \{\n    flex: 0 0 auto;\n    min-width: 0;\n    max-width: 30%;/);
  assert.match(globalCss, /\.sx-xh-chips-list \{[^}]*overflow-x: auto;/);
  assert.match(phone[0], /\.sx-explore-filters \.sx-xh-tab \{\n    min-height: 34px;/);
  assert.doesNotMatch(globalCss, /\.sx-explore-filters:not\(\.sx-open\)/);
  // Tag and Location pages keep the stats marked phone (VIEWS, LIKES) as one line.
  assert.match(phone[0], /\.sx-explore-filters \.sx-xh-stats:has\(\.sx-xh-stat--phone\) \{\n    display: flex;/);
  assert.match(phone[0], /\.sx-explore-filters \.sx-xh-stat:not\(\.sx-xh-stat--phone\) \{\n    display: none;/);
  // A tapped key must not keep the dark hover fill on iOS.
  assert.match(editorialCss, /@media \(hover: hover\) \{\n  \.sx-xh-btn:hover:not\(:disabled\) \{/);
});

test('small phones drop the header credits pill; the balance is in the account menu', () => {
  assert.match(globalCss, /@media \(max-width: 480px\) \{\n    \.sx-top-credits-pill \{\n      display: none;/);
});

test('Settings head with only its title has no rule or padding above the first panel', () => {
  assert.match(globalCss, /\.sx-ps-head--title-only \{\n  padding-bottom: 0;\n  border-bottom: 0;\n\}/);
});

test('the Settings avatar shows CHANGE and lifts only where a pointer hovers', () => {
  const hoverBlock = globalCss.match(/@media \(hover: hover\) \{\n  \.sx-ps-avatar-dock:hover:not\(:disabled\) \{[\s\S]*?\n\}\n/);
  assert.ok(hoverBlock, 'avatar hover rules sit in @media (hover: hover)');
  assert.match(hoverBlock[0], /\.sx-ps-avatar-dock:hover \.sx-ps-avatar-overlay \{\n    opacity: 1;/);
  assert.match(hoverBlock[0], /\.sx-ps-avatar-badge \{ transform: rotate\(-12deg\) scale\(1\.12\); \}/);
  const outside = globalCss.replace(hoverBlock[0], '').replace(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\n\}/g, '');
  assert.doesNotMatch(outside, /\.sx-ps-avatar-dock:hover/);
});

// Open items of the 2026-12-17 pass: modal dialogs, hidden Tab stops, targets, names and contrast.
test('Save and the VR notice are native modal dialogs, so Tab stays inside', () => {
  for (const id of ['collectMenuPanel', 'vrNoticePanel']) {
    assert.match(html, new RegExp(`<dialog class="reels-collect-dialog" id="${id}"[^>]*>[\\s\\S]*?</dialog>`), id);
  }
  assert.doesNotMatch(html, /reels-collect-backdrop|collectMenuBackdrop|vrNoticeBackdrop/);
  assert.match(html, /\.reels-collect-dialog::backdrop \{/);
  // display on the class itself would show a closed <dialog>.
  assert.doesNotMatch(cssRule('.reels-collect-dialog'), /display:/);
  assert.match(html, /\.reels-collect-dialog\[open\] \{ display:flex; \}/);
  assert.match(html, /collectMenuPanel\.showModal\(\);/);
  // Escape, Android Back and any other native close all end here.
  assert.match(html, /collectMenuPanel\.addEventListener\('close', \(\) => closeCollectOverlay\(\)\);/);
});

test('player shortcuts stay off while a native dialog is open', () => {
  const body = html.slice(html.indexOf('function onKeydown(e)'), html.indexOf('window.__sxReelsKeydown = onKeydown'));
  assert.match(body, /querySelectorAll\('dialog\[open\], \[role="dialog"\]\[aria-modal="true"\]'\)/);
  assert.match(body, /dialog\.open \|\| \(!dialog\.hidden && !keyHost\.contains\(dialog\)\)/);
});

// Runs the real <reels-inert> block over a small copy of the page.
function loadInert({ docked = false } = {}) {
  const { document } = new JSDOM(`<body>
    <div id="root">
      <header id="header"></header>
      <main id="main"><div id="page"><div id="hero"></div><div id="filters" inert></div><div id="mount">
        <div id="host"><div id="frame"><div id="status" aria-live="polite"></div><div id="rail"></div>
          <dialog id="report"></dialog><div id="drawer"></div></div></div></div></div></main>
      <nav class="sx-bottom-nav" id="nav"></nav><dialog id="share"></dialog><div id="toasts" aria-live="polite"></div>
    </div></body>`).window;
  const $ = (id) => document.getElementById(id);
  $('filters').inert = true; // inert for a reason of its own
  $('drawer').inert = true; // as in the markup
  const state = { document, commentsDrawer: $('drawer'), frame: $('frame'), isDocked: docked, open: false, full: false, narrow: true };
  state.drawerBlocksPlayer = () => state.open;
  state.isCurrentFullscreen = () => state.full;
  state.sheetMQ = { get matches() { return state.narrow; } };
  const block = html.match(/\/\/ <reels-inert>[^\n]*\n([\s\S]*?)\/\/ <\/reels-inert>/);
  assert.ok(block, 'reels-inert markers present');
  vm.createContext(state);
  vm.runInContext(`${block[1]}\nthis.syncInert = syncInert; this.releaseInert = releaseInert;`, state);
  const inert = () => [...document.querySelectorAll('[id]')].filter((node) => node.inert).map((node) => node.id).join(' ');
  return { state, inert };
}

test('Tab reaches nothing the reader cannot see: closed sheet, covered player, page behind fullscreen', () => {
  const { state, inert } = loadInert();
  const expectInert = (change, ids, label) => {
    Object.assign(state, change);
    state.syncInert();
    assert.equal(inert(), ids, label);
  };
  expectInert({}, 'filters drawer', 'closed sheet');
  expectInert({ open: true }, 'filters rail', 'the open sheet covers the player only');
  expectInert({ open: true, narrow: false }, 'filters', 'a sheet over part of a wide player takes nothing away');
  expectInert({ open: false, narrow: true, full: true }, 'header hero filters drawer', 'fullscreen: the page behind it');
  expectInert({ open: true }, 'header hero filters rail', 'fullscreen sheet');
  expectInert({ isDocked: true, open: false, full: false }, 'filters', 'docked: the column is an ordinary region');
  expectInert({ isDocked: false, full: true }, 'header hero filters drawer', 'undocked again');
  state.releaseInert();
  assert.equal(inert(), 'filters', 'leaving the player gives everything back');
});

test('a player that starts docked frees the comments column', () => {
  const { state, inert } = loadInert({ docked: true });
  state.syncInert();
  assert.equal(inert(), 'filters');
});

test('the sheet starts inert and every change of state syncs it', () => {
  assert.match(html, /<div class="reels-comments-drawer" id="commentsDrawer"[^>]* inert>/);
  const toggle = html.match(/    function toggleDrawer\(open\) \{[\s\S]*?\n    \}\n/)[0];
  assert.equal((toggle.match(/syncInert\(\);/g) || []).length, 2);
  // The opener is inert while the sheet covers it: give it back before focusing it.
  assert.ok(toggle.lastIndexOf('syncInert();') < toggle.lastIndexOf('target.focus({ preventScroll: true });'));
  const dock = html.slice(html.indexOf('function applyDock()'), html.indexOf('function teardownDock()'));
  assert.equal((dock.match(/syncInert\(\);/g) || []).length, 2);
  assert.match(html, /function teardownDock\(\) \{\n\s+releaseInert\(\);/);
});

test('the seek bar is a target of its own size, drawn 6px tall', () => {
  const bar = cssRule('.reels-progress-bar');
  assert.match(bar, /height: 6px;/);
  // Its flex parent is 26px tall and would squeeze the drawn part away.
  assert.match(bar, /flex-shrink: 0;/);
  assert.match(bar, /box-sizing: content-box;/);
  assert.match(bar, /padding-top: 18px;/);
  assert.match(bar, /background-clip: content-box;/);
  assert.match(html, /@media \(pointer: coarse\) \{[\s\S]*?\.reels-progress-bar \{\n\s+padding-top: 30px;/);
});

test('the like button is named with the count it shows', () => {
  assert.match(html, /likeBtn\.setAttribute\('aria-label', \(item\._liked \? __t\('rp\.unlikeReel', 'Unlike reel'\) : __t\('rp\.likeReel', 'Like reel'\)\) \+ ', ' \+ __t\('rp\.likesCount', '\{count\} likes', \{ count: fmtCount\(item\.likes\) \}\)\);/);
});

test('the comments panel text passes 4.5:1', () => {
  assert.doesNotMatch(cssRule('.drawer-title-count'), /opacity/);
  assert.match(html, /\n  \.sync-time-toggle \{[^}]*color: var\(--sx-accent-hi\);/);
  assert.match(html, /\n  \.sync-time-toggle:not\(\.inactive\) \{[^}]*color: var\(--sx-accent-hi\);/);
  // Off is grey, not a dimmed red: at 0.6 opacity the red was about 2.5:1.
  assert.match(cssRule('.sync-time-toggle.inactive'), /color: var\(--sx-ink-3\);/);
  assert.doesNotMatch(cssRule('.sync-time-toggle.inactive'), /opacity/);
});

test('reduced motion stops every animation in the standalone player too', () => {
  assert.match(html, /@media \(prefers-reduced-motion: reduce\) \{\n    \*, \*::before, \*::after \{\n      animation-duration: 0\.01ms !important;/);
});

test('the comment placeholder fits a 320px phone and says the rest in its label', () => {
  // 16px mono is 9.6px a letter and the box has 148px: 15 letters.
  const shown = [...html.matchAll(/commentInput\.placeholder = __t\('([\w.]+)', '([^']*)'/g)].map((match) => [match[1], match[2].replace('{time}', '0:00')]);
  const own = shown.filter(([, text]) => !text.startsWith('Reply'));
  assert.ok(own.some(([, text]) => text === 'Comment at 0:00') && own.length >= 5);
  const box = html.match(/id="commentInput"[^>]* placeholder="([^"]*)" data-i18n-ph="([\w.]+)"/);
  for (const [, text] of [...own, [box[2], box[1]]]) assert.ok(text.length <= 15, text);
  assert.match(html, /commentInput\.setAttribute\('aria-label', __t\('rp\.addAComment', 'Add a comment'\)\);/);
  // Every language fits the same box: a CJK letter is as wide as two Latin ones.
  const width = (text) => [...text].reduce((sum, ch) => sum + (/[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/.test(ch) ? 2 : 1), 0);
  const keys = new Set([...own.map(([key]) => key), box[2]]);
  for (const code of ['vi', 'ja', 'ko', 'zh-Hans', 'zh-Hant', 'de', 'fr']) {
    const table = readFileSync(join(here, '..', 'src', 'i18n', 'locales', `${code}.js`), 'utf-8');
    for (const key of keys) {
      const found = table.match(new RegExp(`"${key.replace(/\./g, '\\.')}": "([^"]*)"`));
      assert.ok(found, `${code} has ${key}`);
      assert.ok(width(found[1].replace('{time}', '0:00')) <= 15, `${code} ${key}: ${found[1]}`);
    }
  }
});

test('ENTER VR reads at 4.5:1 in every theme, hover included', () => {
  const tokens = readFileSync(join(here, '..', 'src', 'styles', 'tokens.css'), 'utf-8');
  const luminance = (rgb) => rgb.map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const text = luminance(rgb(tokens.match(/--sx-on-vr: (#[0-9a-f]{6});/)[1]));
  const fills = [...tokens.matchAll(/--sx-vr: (#[0-9a-f]{6});/g)].map((match) => rgb(match[1]));
  assert.equal(fills.length, 3);
  for (const fill of fills) {
    const ratio = (text + 0.05) / (luminance(fill) + 0.05);
    assert.ok(ratio >= 4.5, `${fill}: ${ratio.toFixed(2)}`);
  }
  assert.match(globalCss, /\.sx-top-vr-btn:focus-visible \{\n  box-shadow: 0 0 12px var\(--sx-vr-glow\);\n\}/);
});

test('ENTER VR and the message keys have a 44px target on touch screens', () => {
  assert.match(globalCss, /\.sx-top-vr-btn::after \{\n  content: '';\n  position: absolute;\n  inset: min\(0px, \(100% - var\(--sx-control-h-lg\)\) \/ 2\);/);
  assert.match(globalCss, /@media \(pointer: coarse\) \{[^@]*\.sx-message-bubble footer button::after \{\n    content: '';\n    position: absolute;\n    inset: -16px -4px;/);
});

test('a title the server cut at 100 letters ends in an ellipsis', () => {
  const fn = html.match(/    function reelTitle\(item\) \{[\s\S]*?\n    \}\n/);
  assert.ok(fn, 'reelTitle present');
  const ctx = {};
  vm.runInNewContext(`${fn[0]}\nthis.reelTitle = reelTitle;`, ctx);
  assert.equal(ctx.reelTitle({ title: 'x'.repeat(98) + ' A' }), 'x'.repeat(98) + ' A…');
  assert.equal(ctx.reelTitle({ title: 'x'.repeat(98) + 'y ' }), 'x'.repeat(98) + 'y…');
  assert.equal(ctx.reelTitle({ title: 'x'.repeat(99) + '.' }), 'x'.repeat(99) + '.');
  assert.equal(ctx.reelTitle({ title: 'Short' }), 'Short');
  assert.equal(ctx.reelTitle({ filename: 'a.mp4' }), 'a.mp4');
  assert.equal(ctx.reelTitle({}), '');
  assert.match(html, /metaTitle\.textContent = reelTitle\(item\);/);
  assert.match(html, /sideTitle\.textContent = unavailable \? __t\('rp\.reelUnavailable', 'Reel unavailable'\) : reelTitle\(item\);/);
});
