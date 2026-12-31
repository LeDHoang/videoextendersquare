/**
 * ECHO VR Shell Canvas — pure 2D renderers and hit resolvers for the in-VR
 * shell (nav bar + main panel). No THREE, no DOM beyond the ctx it is handed,
 * so it loads in a bare VM for tests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VRShellCanvas = factory();
  }
})(typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  const MAIN_W = 2048;
  const MAIN_H = 1152;
  const NAV_W = 1536;
  const NAV_H = 160;
  // Reel-reward popup, hung under the nav bar at the nav's scale.
  const REWARD_W = 1024;
  const REWARD_H = 112;

  // Fallbacks mirror the light VRUICanvas.TOKENS; the live tokens win when that module is loaded.
  const FALLBACK = {
    hex: { bg: '#f2ede3', surface: '#faf7f0', surface2: '#ebe5d8', surface3: '#e0d8c7', surfaceHover: '#e6dfd0',
      rule: '#d3cab8', ruleStrong: '#17140f', ink: '#17140f', ink2: '#45403a', ink3: '#5c554c', inkMuted: '#635b50',
      accent: '#c2250e', accentHi: '#a81f0b', onAccent: '#faf7f0', onMedia: '#ffffff',
      spot: '#f3d34a', onSpot: '#17140f', success: '#146638', danger: '#be123c' },
    rgba: { mediaScrim: 'rgba(12, 10, 8, 0.72)' },
    font: { display: "'Fraunces', 'SX Symbols', Georgia, 'Times New Roman', serif",
      sans: "'Instrument Sans', 'SX Symbols', ui-sans-serif, system-ui, -apple-system, sans-serif",
      mono: "'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace", brand: "'Fraunces', Georgia, serif" },
    radiusPx: 8,
  };
  function tokens() {
    const ui = typeof window !== 'undefined' && window.VRUICanvas;
    return (ui && ui.TOKENS) || FALLBACK;
  }

  // ECHO's own labels in the viewer's language. The React app publishes
  // window.ECHO_I18N (web/src/i18n); without it (a bare VM, a test) the English
  // fallback is drawn, so every label still reads.
  function i18n() {
    return typeof window !== 'undefined' && window.ECHO_I18N && typeof window.ECHO_I18N.t === 'function' ? window.ECHO_I18N : null;
  }
  function tr(key, fallback) {
    const api = i18n();
    if (!api) return fallback;
    try {
      const text = api.t(key, fallback);
      return typeof text === 'string' && text ? text : fallback;
    } catch (e) {
      return fallback;
    }
  }
  // An English label in the viewer's language; its key is 'vrc.' + its words, shared
  // with vr_ui_canvas.js (PLAY -> vrc.play). {name} in the text takes vars.name.
  function lbl(text, vars) {
    if (typeof text !== 'string' || !text) return text;
    const key = 'vrc.' + text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
    const api = i18n();
    let out = text;
    if (api) {
      try {
        const got = api.t(key, text, vars);
        if (typeof got === 'string' && got) out = got;
      } catch (e) { /* keep the English */ }
    }
    if (vars) out = out.replace(/\{(\w+)\}/g, (whole, name) => (vars[name] === undefined ? whole : String(vars[name])));
    return out;
  }
  function currentLang() {
    const api = i18n();
    return api && api.lang ? api.lang : 'en';
  }
  // The nav bar's language tile cycles through these; each shows its short name.
  function languageList() {
    const api = i18n();
    return api && Array.isArray(api.languages) && api.languages.length ? api.languages : [{ code: 'en', short: 'EN' }];
  }

  // Chinese, Japanese and Korean characters (and full-width forms) take a whole em
  // and need no space to break a line; Latin letters take about 0.6 em in Plex Mono.
  const WIDE_CHAR = /[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;
  // Text to wrap, cut into breakable pieces: a word, a run of spaces, or one wide character.
  function breakPieces(text) {
    return String(text || '').match(/[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|\s+|[^\s\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]+/g) || [];
  }

  // Nav bar tabs, left to right, after the ECHO mark. 'reels' and 'earth'
  // close the shell into that scene, the rest open sections. icon: a
  // VRUICanvas dock icon.
  const NAV_ITEMS = [
    { id: 'reels', label: 'REELS', icon: 'reels' },
    { id: 'earth', label: 'EARTH', icon: 'location' },
    { id: 'explore', label: 'EXPLORE', icon: 'compass' },
    { id: 'messages', label: 'MESSAGES', icon: 'message' },
    { id: 'wallet', label: 'CREDITS', icon: 'credits' },
    { id: 'profile', label: 'PROFILE', icon: 'profile' },
  ];
  const NAV_PAD = 16;
  const NAV_GAP = 12;
  const NAV_BRAND_W = 216;
  // The dock is the nav tiles plus a day / night switch and a language switch of the
  // same size at the right end, so the language switch sits top right as in 2D.
  const DOCK_W = (NAV_W - NAV_PAD - NAV_BRAND_W - NAV_GAP * (NAV_ITEMS.length + 1)) / (NAV_ITEMS.length + 2);
  function themeSwitchRect() {
    const n = NAV_ITEMS.length;
    return { x: NAV_BRAND_W + n * (DOCK_W + NAV_GAP), y: NAV_PAD, w: DOCK_W, h: NAV_H - NAV_PAD * 2 };
  }
  function langSwitchRect() {
    const n = NAV_ITEMS.length + 1;
    return { x: NAV_BRAND_W + n * (DOCK_W + NAV_GAP), y: NAV_PAD, w: DOCK_W, h: NAV_H - NAV_PAD * 2 };
  }
  // The language after the current one, wrapping round.
  function nextLanguage() {
    const list = languageList();
    const at = list.findIndex((lang) => lang.code === currentLang());
    return list[(at + 1) % list.length].code;
  }
  // The font size, from size down to min, at which text fits maxW.
  function fitSize(ctx, text, weight, size, min, family, maxW) {
    let px = size;
    ctx.font = weight + ' ' + px + 'px ' + family;
    while (px > min && ctx.measureText(text).width > maxW) {
      px -= 2;
      ctx.font = weight + ' ' + px + 'px ' + family;
    }
    return px;
  }
  function navRects() {
    return NAV_ITEMS.map((item, i) => ({
      id: item.id, label: item.label, icon: item.icon,
      x: NAV_BRAND_W + i * (DOCK_W + NAV_GAP), y: NAV_PAD, w: DOCK_W, h: NAV_H - NAV_PAD * 2,
    }));
  }

  // Main panel chrome (canvas px).
  const HEADER_H = 120;
  const CLOSE_BTN = { x: MAIN_W - 120 - 32, y: 20, w: 120, h: 80 };
  // SCAN QR, left of the close tile, on browsers that can open a camera.
  const QR_BTN = { x: CLOSE_BTN.x - 120 - 20, y: 20, w: 120, h: 80 };
  const HANDOFF_BTNS = [
    { action: 'handoff-confirm', label: 'EXIT VR & OPEN', key: 'vr.exitAndOpen', x: MAIN_W / 2 - 520, y: 760, w: 500, h: 120 },
    { action: 'handoff-cancel', label: 'STAY IN VR', key: 'vr.stayInVr', x: MAIN_W / 2 + 20, y: 760, w: 500, h: 120 },
  ];

  // Explore-style sections: a tool row (search bar or chips) above a scrolling tile grid.
  const GRID_SECTIONS = { explore: 1, search: 1, tag: 1, location: 1, profile: 1, pack: 1 };
  const GRID_COLS = 4;
  const GRID_ROWS = 2;
  const GRID_TOP = 280;
  const GRID_GAP = 24;
  const CARD_H = 400;
  const TILE_GAP = 8;
  const TILE_C = 10;
  const SEARCH_BAR = { x: 48, y: 148, w: MAIN_W - 216, h: 104 };
  const CHIP_W = 290;
  const CHIP_MAX = 6;
  const SCROLL_BTNS = [
    { arg: -1, label: '▲', x: MAIN_W - 144, y: GRID_TOP, w: 96, h: CARD_H },
    { arg: 1, label: '▼', x: MAIN_W - 144, y: GRID_TOP + CARD_H + GRID_GAP, w: 96, h: CARD_H },
  ];

  // Inbox and share sheet: one conversation per row beside the scroll column.
  const LIST_ROWS = 6;
  const LIST_GAP = 12;
  const LIST_ROW_H = (CARD_H * 2 + GRID_GAP - LIST_GAP * (LIST_ROWS - 1)) / LIST_ROWS;
  const BOX_TABS = [{ arg: 'inbox', label: 'INBOX', key: 'vr.inbox' }, { arg: 'requests', label: 'REQUESTS', key: 'vr.requests' }];
  const BOX_TAB_W = 400;

  function listRowRect(slot) {
    return { x: 48, y: GRID_TOP + slot * (LIST_ROW_H + LIST_GAP), w: MAIN_W - 48 - 168, h: LIST_ROW_H };
  }

  function boxTabRect(i) {
    return { x: 48 + i * (BOX_TAB_W + 16), y: SEARCH_BAR.y, w: BOX_TAB_W, h: SEARCH_BAR.h };
  }

  // Inbox: NEW MESSAGE at the right end of the box-tab row.
  const NEW_MSG_BTN = { x: SEARCH_BAR.x + SEARCH_BAR.w - BOX_TAB_W, y: SEARCH_BAR.y, w: BOX_TAB_W, h: SEARCH_BAR.h };

  // Thread: bubbles, quick replies, then the compose bar with SEND.
  const THREAD_ROWS = 6;
  const THREAD_ROW_H = 84;
  const THREAD_GAP = 12;
  const QUICK_REPLIES = ['👍', 'Nice!', 'Haha 😂', 'Love this', 'Thanks!'];
  const QUICK_Y = GRID_TOP + THREAD_ROWS * (THREAD_ROW_H + THREAD_GAP) + 8;
  const QUICK_W = 290;
  const SEND_W = 280;
  const COMPOSE_BAR = { x: 48, y: QUICK_Y + 84 + 24, w: SEARCH_BAR.w - SEND_W - 16, h: 104 };
  const SEND_BTN = { x: COMPOSE_BAR.x + COMPOSE_BAR.w + 16, y: COMPOSE_BAR.y, w: SEND_W, h: COMPOSE_BAR.h };
  const THREAD_SCROLL_H = (THREAD_ROWS * (THREAD_ROW_H + THREAD_GAP) - THREAD_GAP - GRID_GAP) / 2;
  const THREAD_SCROLL = [
    { arg: -1, label: '▲', x: MAIN_W - 144, y: GRID_TOP, w: 96, h: THREAD_SCROLL_H },
    { arg: 1, label: '▼', x: MAIN_W - 144, y: GRID_TOP + THREAD_SCROLL_H + GRID_GAP, w: 96, h: THREAD_SCROLL_H },
  ];

  function threadRowRect(slot) {
    return { x: 48, y: GRID_TOP + slot * (THREAD_ROW_H + THREAD_GAP), w: MAIN_W - 48 - 168, h: THREAD_ROW_H };
  }

  function quickRect(i) {
    return { x: 48 + i * (QUICK_W + 16), y: QUICK_Y, w: QUICK_W, h: 84 };
  }

  // Profile: a hero column (avatar, bio, tags, counts, follow) beside the
  // highlighted packs strip over a 3-column tile grid.
  const PROFILE_COL = { x: 48, y: 148, w: 520 };
  const PROFILE_X = 600;
  const PROFILE_COLS = 3;
  const TAG_W = (PROFILE_COL.w - 24) / 3;
  const HL_SIZE = 136;
  const HL_GAP = 16;
  const HL_MAX = 8;
  const HL_COVER_Y = 192;
  const HL_BOTTOM = 376;

  // Tile area of a grid route: below the tool row, or right of the profile
  // column (under the highlights strip when the profile has any).
  function gridLayout(route) {
    const bottom = GRID_TOP + CARD_H * 2 + GRID_GAP;
    const right = MAIN_W - 168;
    if (route && route.section === 'profile') {
      const y = (route.highlights || []).length ? HL_BOTTOM + 16 : PROFILE_COL.y;
      return { x: PROFILE_X, y, w: right - PROFILE_X, h: bottom - y, cols: PROFILE_COLS, rows: GRID_ROWS };
    }
    return { x: 48, y: GRID_TOP, w: right - 48, h: bottom - GRID_TOP, cols: GRID_COLS, rows: GRID_ROWS };
  }

  // Grid sections scroll in SCROLL_STEP canvas px (the drag step, so a drag
  // moves the tiles with the ray); an arrow moves about a tile row.
  const SCROLL_STEP = 140;
  const ARROW_STEP = 3;

  // Scroll column beside a grid: the up and down halves of its height.
  function gridScrollBtns(L) {
    const h = (L.h - GRID_GAP) / 2;
    return [
      { arg: -ARROW_STEP, label: '▲', x: MAIN_W - 144, y: L.y, w: 96, h },
      { arg: ARROW_STEP, label: '▼', x: MAIN_W - 144, y: L.y + h + GRID_GAP, w: 96, h },
    ];
  }

  // Tile shape as the 2D grid sizes it (utils/aspect.js tileAspect): the
  // reel's aspect clamped to 9:16..16:9, square without one.
  function tileAspect(item) {
    const a = Number(item && item.aspect);
    return Math.min(16 / 9, Math.max(9 / 16, Number.isFinite(a) && a > 0 ? a : 1));
  }

  // Grid tiles in 2D Explore order: each Reel Pack (route.packs) before the reel
  // at its slot, later ones after the reels. A reel keeps i, its route.items index.
  function gridEntries(route) {
    const packs = route.packs || [];
    const out = [];
    let next = 0;
    (route.items || []).forEach((item, i) => {
      while (next < packs.length && packs[next].slot <= i) out.push({ pack: packs[next++] });
      out.push({ item, i });
    });
    while (next < packs.length) out.push({ pack: packs[next++] });
    return out;
  }

  // True-shape masonry, as 2D useMasonry places it: greedy shortest column,
  // ties left, so appending a page keeps every earlier tile where it was.
  // Rects are in content space (y from the grid top). Cached per items array.
  // Pack tiles are square, as in 2D.
  const masonryCache = new WeakMap();
  function masonry(route) {
    const L = gridLayout(route);
    const items = route.items || [];
    const key = L.x + ':' + L.w + ':' + L.cols + ':' + items.length + ':' + (route.packs || []).length;
    const hit = masonryCache.get(items);
    if (hit && hit.key === key) return hit;
    const colW = (L.w - TILE_GAP * (L.cols - 1)) / L.cols;
    const heights = new Array(L.cols).fill(0);
    const entries = gridEntries(route);
    const rects = entries.map((e) => {
      const col = heights.indexOf(Math.min(...heights));
      const r = { x: L.x + col * (colW + TILE_GAP), y: heights[col], w: colW, h: Math.round(colW / tileAspect(e.item)) };
      heights[col] += r.h + TILE_GAP;
      return r;
    });
    const out = { key, rects, entries, height: Math.max(0, Math.max(...heights) - TILE_GAP) };
    masonryCache.set(items, out);
    return out;
  }

  // Scroll steps (fractional) until the tallest column's foot is on screen.
  function gridMaxScroll(route) {
    return Math.max(0, (masonry(route).height - gridLayout(route).h) / SCROLL_STEP);
  }

  // Tiles overlapping the grid area at the route's scroll: [{ r, i }] in panel
  // px, or [{ r, pack }] for a pack tile. Edge tiles overhang the area; renderGrid clips them. The last step
  // stops at the content's foot rather than past it.
  function gridTiles(route) {
    const L = gridLayout(route);
    const m = masonry(route);
    const top = L.y - Math.round(Math.min((route.scroll || 0) * SCROLL_STEP, Math.max(0, m.height - L.h)));
    const out = [];
    m.rects.forEach((c, i) => {
      const r = { x: c.x, y: top + c.y, w: c.w, h: c.h };
      if (r.y < L.y + L.h && r.y + r.h > L.y) out.push(m.entries[i].pack ? { r, pack: m.entries[i].pack } : { r, i: m.entries[i].i });
    });
    return out;
  }

  // Hero column, bottom up: follow button, 2×2 counts, top tags; the bio gets the rest.
  function profileLayout(route) {
    const det = (route && route.detail) || {};
    const c = PROFILE_COL;
    let bottom = GRID_TOP + CARD_H * 2 + GRID_GAP;
    const follow = det.is_me ? null : { x: c.x, y: bottom - 96, w: c.w, h: 96 };
    if (follow) bottom = follow.y - 16;
    const cellW = (c.w - 8) / 2;
    const statsY = bottom - 88 * 2 - 8;
    const stats = [0, 1, 2, 3].map((k) => ({ x: c.x + (k % 2) * (cellW + 8), y: statsY + Math.floor(k / 2) * 96, w: cellW, h: 88 }));
    const tags = (det.top_tags || []).slice(0, 3).map((tag, k) => ({ x: c.x + k * (TAG_W + 12), y: statsY - 80, w: TAG_W, h: 56, tag }));
    return { follow, stats, tags, bioTop: c.y + 184, bioBottom: (tags.length ? tags[0].y : statsY) - 24 };
  }

  function tagPath(tag) {
    return '/explore/tag/' + encodeURIComponent(tag.slug || tag.name || '');
  }

  // Highlighted pack covers; the rect takes in the title under the cover.
  function highlightRects(route) {
    return (route.highlights || []).slice(0, HL_MAX).map((pack, k) => ({
      x: PROFILE_X + k * (HL_SIZE + HL_GAP), y: HL_COVER_Y, w: HL_SIZE, h: HL_SIZE + 40, pack,
      path: '/packs/' + encodeURIComponent(pack.id),
    }));
  }

  // First cover member's poster or image, else the pack's own cover.
  function packCover(pack) {
    const first = ((pack && pack.cover_items) || []).map((e) => (e && e.post) || e)[0];
    return thumbUrl(first) || (pack && pack.cover_url) || '';
  }

  const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
  function joinedLabel(iso) {
    const d = iso ? new Date(iso) : null;
    if (!d || isNaN(d.getTime())) return '';
    // English keeps JOINED MAR 2024; other languages take Intl's month and year.
    const date = currentLang() === 'en' ? MONTHS[d.getMonth()] + ' ' + d.getFullYear()
      : d.toLocaleDateString(currentLang(), { month: 'short', year: 'numeric' }).toUpperCase();
    return tr('profile.joined', 'JOINED {date}').replace('{date}', date);
  }

  // Tile overlays use mono caps; its 0.6em advance gives pill widths from
  // character counts, so one rect serves both drawing and hit testing.
  const PILL_H = 48;
  const PILL_FONT = 24;
  function charW(ch, size) {
    return WIDE_CHAR.test(ch) ? size : size * 0.6;
  }
  function monoW(text, size) {
    return Array.from(text).reduce((sum, ch) => sum + charW(ch, size), 0);
  }
  function clipChars(text, maxW, size) {
    const chars = Array.from(text);
    if (monoW(text, size) <= maxW) return text;
    let w = size * 0.6;
    let n = 0;
    while (n < chars.length && w + charW(chars[n], size) <= maxW) { w += charW(chars[n], size); n++; }
    return chars.slice(0, Math.max(1, n)).join('') + '…';
  }

  // URL key of a reel's place, as the 2D explore tile builds it.
  function locationKey(loc) {
    const slug = (v) => String(v || '').normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
    const city = slug(loc && loc.city);
    if (!city) return '';
    const country = slug(loc.country);
    return city + (country ? '--' + country : '');
  }

  // Kind badge parts, as the 2D tile joins them with " · ": PRIVATE, the image
  // mark (with its count for a slideshow), 3D. A plain public video gets none.
  // Text parts are strings; the image mark is { image: n }.
  function kindParts(item) {
    const parts = [];
    if (item.visibility === 'private') parts.push(lbl('PRIVATE'));
    if (item.media_type === 'image') parts.push({ image: (item.images || []).length || 1 });
    if (item.stereo_layout === 'sbs' || item.stereo_layout === 'tb') parts.push('3D');
    return parts;
  }
  const KIND_FONT = 22;
  const KIND_ICON = 28;
  const KIND_SEP = ' · ';
  function kindPartW(p) {
    if (typeof p === 'string') return monoW(p, KIND_FONT);
    return KIND_ICON + (p.image > 1 ? 4 + monoW(String(p.image), KIND_FONT) : 0);
  }

  // Short tiles drop the title and place, like the 2D tile's 200px container query.
  const COMPACT_TILE_H = 320;

  // Overlay pills of a tile (2D ExploreTile): creator, then place, top-left; kind badge top-right.
  function tilePills(r, item) {
    const out = {};
    const kind = kindParts(item);
    let right = r.x + r.w - 12;
    if (kind.length) {
      const w = kind.reduce((s, p, k) => s + kindPartW(p) + (k ? monoW(KIND_SEP, KIND_FONT) : 0), 0) + 28;
      out.kind = { x: right - w, y: r.y + 12, w, h: 40, parts: kind };
      right = out.kind.x - 8;
    }
    let y = r.y + 12;
    const user = (item.creator && item.creator.username) || item.author_name;
    if (user) {
      const text = clipChars('@' + user, right - r.x - 12 - 72, PILL_FONT);
      out.creator = { x: r.x + 12, y, w: 72 + monoW(text, PILL_FONT), h: PILL_H, text, user };
      y += PILL_H + 8;
      right = r.x + r.w - 12;
    }
    const loc = item.location || {};
    const key = r.h < COMPACT_TILE_H ? '' : locationKey(loc);
    if (key) {
      const text = clipChars([loc.city, loc.country].filter(Boolean).join(', '), right - r.x - 12 - 64, PILL_FONT);
      out.loc = { x: r.x + 12, y, w: 64 + monoW(text, PILL_FONT), h: PILL_H, text, key };
    }
    return out;
  }

  // Creator and place pills open their pages; the rest of the tile plays.
  function tileHit(r, item, i, x, y) {
    const p = tilePills(r, item);
    if (p.creator && inRect(p.creator, x, y)) {
      return { action: 'chip', arg: '/profile/' + encodeURIComponent(p.creator.user), hover: 'creator:' + i };
    }
    if (p.loc && inRect(p.loc, x, y)) return { action: 'chip', arg: '/explore/location/' + p.loc.key, hover: 'loc:' + i };
    return { action: 'play', arg: i };
  }

  // A pack tile draws as a reel tile (2D PackTile): cover, creator pill, title, counts.
  function packTileItem(pack) {
    return { title: pack.title, creator: pack.creator, poster_url: packCover(pack), likes: pack.likes,
      views: pack.views, comments_count: pack.comments, liked_by_me: pack.liked_by_me };
  }

  // The creator pill opens the profile; the rest of a pack tile opens the pack.
  function packTileHit(r, pack, x, y) {
    const key = 'pack:' + pack.id;
    const hit = tileHit(r, packTileItem(pack), key, x, y);
    return hit.action === 'play' ? { action: 'chip', arg: '/packs/' + encodeURIComponent(pack.id), hover: 'play:' + key } : hit;
  }

  // Search tool row: place chips (route.related) take the right end; the field gets the rest.
  // Wider than tag chips so "São Paulo, Brazil" fits beside the pin. Tag and place pages
  // keep the field too, holding their tag or place, with their related chips beside it.
  const PLACE_W = 460;
  // Tag and place pages: smaller, quieter related chips under a caption, so they read as
  // extras beside the field rather than as part of it.
  const RELATED_W = 300;
  const RELATED_H = 64;
  const RELATED_CAPTIONS = { tag: 'RELATED TAGS', location: 'RELATED PLACES' };
  const BAR_SECTIONS = { explore: true, search: true, tag: true, location: true };
  function placeChips(route) {
    if (!route || !BAR_SECTIONS[route.section]) return [];
    return (route.related || []).slice(0, RELATED_CAPTIONS[route.section] ? 3 : 2);
  }
  // What the idle field shows: the search text, or the open tag or place.
  function barText(route) {
    if (route.section === 'search') return route.arg;
    return route.section === 'tag' || route.section === 'location' ? route.label || '' : '';
  }
  function searchBarRect(route) {
    const n = placeChips(route).length;
    const w = RELATED_CAPTIONS[route.section] ? RELATED_W : PLACE_W;
    return n ? Object.assign({}, SEARCH_BAR, { w: SEARCH_BAR.w - n * (w + 16) }) : SEARCH_BAR;
  }
  function placeChipRect(route, i) {
    const bar = searchBarRect(route);
    if (RELATED_CAPTIONS[route.section]) {
      return { x: bar.x + bar.w + 16 + i * (RELATED_W + 16), y: SEARCH_BAR.y + SEARCH_BAR.h - RELATED_H, w: RELATED_W, h: RELATED_H };
    }
    return { x: bar.x + bar.w + 16 + i * (PLACE_W + 16), y: SEARCH_BAR.y, w: PLACE_W, h: SEARCH_BAR.h };
  }

  function chipRect(i) {
    return { x: 48 + i * (CHIP_W + 16), y: SEARCH_BAR.y, w: CHIP_W, h: SEARCH_BAR.h };
  }

  // Detail action buttons, right-aligned in the tool row (profile: under its
  // hero column). Empty until the detail loads.
  const DETAIL_BTN_W = 260;
  function detailButtons(route) {
    const det = route && route.detail;
    if (!det) return [];
    const k = (n) => fmtCount(n);
    if (route.section === 'profile') {
      const f = profileLayout(route).follow;
      return f ? [Object.assign({ action: 'follow', label: det.is_following ? tr('vr.following', 'FOLLOWING') : tr('vr.follow', 'FOLLOW'), primary: !det.is_following }, f)] : [];
    }
    let btns = [];
    if (route.section === 'thread' && det.can_accept) {
      const busy = !!(route.pending && route.pending.decide);
      btns = [
        { action: 'accept', label: lbl('ACCEPT'), primary: true, disabled: busy },
        { action: 'decline', label: lbl('DECLINE'), disabled: busy || !det.can_decline },
      ];
    } else if (route.section === 'wallet') {
      btns = [{ action: 'buy', label: lbl('BUY CREDITS'), primary: true }];
    } else if (route.section === 'pack') {
      btns = [
        { action: 'play', arg: 0, label: '▶ PLAY ALL', primary: true, disabled: !(route.items || []).length },
        { action: 'pack-like', label: (det.liked_by_me ? '♥ ' : '♡ ') + k(det.likes), active: !!det.liked_by_me },
        { action: 'pack-save', label: (det.saved_by_me ? '★ ' : '☆ ') + k(det.saves), active: !!det.saved_by_me },
      ];
    }
    const right = SEARCH_BAR.x + SEARCH_BAR.w;
    return btns.map((b, i) => Object.assign(b, {
      x: right - (btns.length - i) * (DETAIL_BTN_W + 16) + 16, y: SEARCH_BAR.y, w: DETAIL_BTN_W, h: SEARCH_BAR.h,
    }));
  }

  function fmtCount(n) {
    const v = Number(n) || 0;
    if (v >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
    return String(v);
  }

  // Poster for videos, the image itself for image reels; '' draws the initials fallback.
  function thumbUrl(item) {
    if (!item) return '';
    return item.poster_url || (item.media_type === 'image' ? (item.preview_url || item.url) : '') || '';
  }

  const SECTION_TITLES = {
    explore: 'EXPLORE', search: 'SEARCH', tag: 'TAG', location: 'LOCATION', profile: 'PROFILE',
    pack: 'PACK', messages: 'MESSAGES', thread: 'CHAT', share: 'SHARE', newchat: 'NEW MESSAGE', wallet: 'CREDITS', rewards: 'REWARDS',
    scan: 'SCAN ECHO QR',
  };
  // Header icon per section (VRUICanvas dock icons).
  const SECTION_ICONS = {
    explore: 'compass', search: 'compass', tag: 'compass', location: 'location', profile: 'profile', pack: 'reels',
    messages: 'message', thread: 'message', share: 'share', newchat: 'message', wallet: 'credits', rewards: 'credits',
    scan: 'qr',
  };

  function inRect(r, x, y) {
    return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
  }

  function uiKit() {
    return typeof window !== 'undefined' && window.VRUICanvas;
  }

  // Rounded outline at the theme radius (the third tile() argument is a legacy corner size, unused);
  // a plain rect when VRUICanvas is absent.
  function shape(ctx, r) {
    const ui = uiKit();
    if (ui && ui.roundRectPath) ui.roundRectPath(ctx, r.x, r.y, r.w, r.h, tokens().radiusPx);
    else { ctx.beginPath(); ctx.rect(r.x, r.y, r.w, r.h); }
  }

  function tile(ctx, r, c, fill, stroke, lineWidth) {
    shape(ctx, r);
    if (fill) { ctx.fillStyle = fill; ctx.fill(); }
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth || 2; ctx.stroke(); }
  }

  function icon(ctx, name, cx, cy, size, ink, core) {
    const ui = uiKit();
    const T = tokens().hex;
    if (ui && ui.drawIcon) ui.drawIcon(ctx, name, cx, cy, size, ink, T.accent, core);
    else { ctx.fillStyle = T.accent; ctx.fillRect(cx - 8, cy - 8, 16, 16); }
  }

  // Dock-style button: chamfered tile, accent rule when lit, mono caps label.
  // opts: primary, active, hover, disabled, quiet (darker tile, dimmer label), size, font, weight.
  function drawButton(ctx, r, label, opts) {
    const t = tokens();
    const T = t.hex;
    const o = opts || {};
    const lit = !o.disabled && (o.hover || o.active);
    let fill = lit ? T.surfaceHover : (o.quiet ? T.surface : T.surface2);
    let stroke = lit ? T.accent : T.rule;
    if (o.primary) {
      fill = o.hover ? (T.accentHi || T.accent) : T.accent;
      stroke = o.hover ? T.ink : T.accent;
    }
    ctx.globalAlpha = o.disabled ? 0.4 : 1;
    tile(ctx, r, 12, fill, stroke, 2);
    if (o.active && !o.primary) {
      ctx.fillStyle = T.accent;
      ctx.fillRect(r.x + r.w / 2 - 28, r.y + r.h - 10, 56, 4);
    }
    ctx.fillStyle = o.primary ? T.onAccent : (o.quiet && !lit ? T.ink2 : T.ink);
    // A longer translation shrinks to fit the button rather than run past its edges.
    fitSize(ctx, label, o.weight || 600, o.size || 32, 18, o.font || t.font.mono, r.w - 24);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, r.x + r.w / 2, r.y + r.h / 2 + 2);
    ctx.globalAlpha = 1;
  }

  // Status pill, right edge at `right`: 'fill' (accent), 'accent' (accent outline) or muted outline.
  function drawPill(ctx, right, cy, label, style) {
    const t = tokens();
    const T = t.hex;
    ctx.font = '600 28px ' + t.font.mono;
    const w = ctx.measureText(label).width + 48;
    const fill = style === 'fill';
    tile(ctx, { x: right - w, y: cy - 28, w, h: 56 }, 8, fill ? T.accent : T.bg, fill || style === 'accent' ? T.accent : T.ruleStrong, 2);
    ctx.fillStyle = fill ? T.onAccent : (style === 'accent' ? T.accent : T.ink2);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, right - w / 2, cy + 2);
  }

  // Mono route pill centred on cx.
  function pathPill(ctx, cx, cy, path) {
    const t = tokens();
    const T = t.hex;
    ctx.font = '600 30px ' + t.font.mono;
    const w = ctx.measureText(path).width + 64;
    tile(ctx, { x: cx - w / 2, y: cy - 32, w, h: 64 }, 10, T.bg, T.rule, 2);
    ctx.fillStyle = T.ink2;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(path, cx, cy + 2);
  }

  // Loading/empty/error line: accent square marker and mono caps, as in the comments panel.
  function drawStatus(ctx, text, y) {
    const t = tokens();
    const label = String(lbl(String(text))).toUpperCase();
    ctx.font = '600 40px ' + t.font.mono;
    const x = MAIN_W / 2 - (ctx.measureText(label).width + 40) / 2;
    ctx.fillStyle = t.hex.accent;
    ctx.fillRect(x, y - 10, 20, 20);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + 40, y + 2);
  }

  // Text field: dark well, accent rule and caret while focused, mono caps placeholder.
  // Long text shows its end, where typing happens.
  function drawField(ctx, r, text, placeholder, focused, hover, lead) {
    const t = tokens();
    const T = t.hex;
    tile(ctx, r, 12, T.bg, focused ? T.accent : (hover ? T.ink2 : T.ruleStrong), focused ? 3 : 2);
    const x = r.x + (lead || 32);
    const maxW = r.x + r.w - 40 - x;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    if (text || focused) {
      ctx.font = '40px ' + t.font.sans;
      let shown = String(text || '');
      while (shown.length > 1 && ctx.measureText(shown).width > maxW - 24) shown = shown.slice(1);
      ctx.fillStyle = T.ink;
      ctx.fillText(shown, x, r.y + r.h / 2 + 2);
      if (focused) {
        ctx.fillStyle = T.accent;
        ctx.fillRect(x + ctx.measureText(shown).width + 6, r.y + r.h / 2 - 24, 4, 48);
      }
    } else {
      ctx.font = '600 30px ' + t.font.mono;
      ctx.fillStyle = T.inkMuted;
      ctx.fillText(truncate(ctx, String(placeholder).toUpperCase(), maxW), x, r.y + r.h / 2 + 2);
    }
  }

  // The dock's corner radius in nav canvas px. The bar is as wide as the
  // fitted dock (webxr_vr.js layoutShellNav), so one dock px is NAV_W / dock
  // width nav px: the corner has the same physical size in the headset.
  function navRadiusPx() {
    const ui = uiKit();
    const dockW = ui && ui.controlsCanvasSize ? ui.controlsCanvasSize().w : 800;
    return tokens().radiusPx * NAV_W / dockW;
  }

  // state: VRShell getRenderState(); hover: nav item id or ''.
  // Drawn as a strip of the reels dock: glass surface, vermilion rule,
  // chamfered icon tiles with mono captions (VRUICanvas renderControlsCanvas).
  // Closed, the bar hangs flush under the dock, so it drops its top rule and
  // the dock's bottom edge is the seam.
  function renderNavBar(ctx, state, hover, themeT) {
    const t = tokens();
    const T = t.hex;
    const ui = typeof window !== 'undefined' && window.VRUICanvas;
    const s = state || {};
    // Corners at the dock's radius: all four open; closed, the top edge is the
    // seam under the dock, so only the bottom two.
    const rad = navRadiusPx();
    const body = () => {
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(0, 0, NAV_W, NAV_H, s.open ? rad : [0, 0, rad, rad]);
      else ctx.rect(0, 0, NAV_W, NAV_H);
    };
    ctx.clearRect(0, 0, NAV_W, NAV_H);
    ctx.fillStyle = T.surface;
    body();
    ctx.fill();
    ctx.strokeStyle = T.rule;
    ctx.lineWidth = 3;
    ctx.beginPath();
    if (s.open) {
      if (ctx.roundRect) ctx.roundRect(1.5, 1.5, NAV_W - 3, NAV_H - 3, rad - 1.5);
      else ctx.rect(1.5, 1.5, NAV_W - 3, NAV_H - 3);
    } else {
      ctx.moveTo(1.5, 0);
      ctx.arcTo(1.5, NAV_H - 1.5, NAV_W - 1.5, NAV_H - 1.5, rad - 1.5);
      ctx.arcTo(NAV_W - 1.5, NAV_H - 1.5, NAV_W - 1.5, 0, rad - 1.5);
      ctx.lineTo(NAV_W - 1.5, 0);
    }
    ctx.stroke();
    if (s.open) {
      ctx.save();
      body();
      ctx.clip();
      ctx.fillStyle = T.accent;
      ctx.fillRect(0, 0, NAV_W, 3);
      ctx.restore();
    }
    if (ui && ui.drawIcon) ui.drawIcon(ctx, 'logo', 60, NAV_H / 2, 52, T.ink, T.accent, T.surface);
    ctx.fillStyle = T.accent;
    ctx.font = '700 30px ' + (t.font.brand || t.font.display);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText('ECHO', 98, NAV_H / 2 + 1);
    navRects().forEach((r) => {
      const scene = s.scene === 'earth' ? 'earth' : 'reels';
      const active = r.id === 'reels' || r.id === 'earth' ? !s.open && scene === r.id : s.open && s.tab === r.id;
      const off = r.id === 'earth' && s.earthOff;
      const lit = !off && (active || hover === r.id);
      shape(ctx, r);
      ctx.fillStyle = lit ? T.surfaceHover : T.surface2;
      ctx.fill();
      ctx.strokeStyle = lit ? T.ink : T.rule;
      ctx.lineWidth = 2;
      ctx.stroke();
      const ink = lit ? T.ink : (off ? T.inkMuted : T.ink2);
      let iconX = r.x + r.w / 2;
      if (r.id === 'wallet' && typeof s.credits === 'number') {
        // Balance, then the icon, the pair centred on the tile.
        const label = formatCredits(s.credits);
        let size = 30;
        ctx.font = '700 ' + size + 'px ' + t.font.mono;
        while (size > 18 && 54 + ctx.measureText(label).width > r.w - 20) {
          size -= 2;
          ctx.font = '700 ' + size + 'px ' + t.font.mono;
        }
        const left = r.x + (r.w - 54 - ctx.measureText(label).width) / 2;
        iconX = left + ctx.measureText(label).width + 10 + 22;
        ctx.fillStyle = ink;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, left, r.y + 46);
      }
      if (ui && ui.drawIcon) ui.drawIcon(ctx, r.icon, iconX, r.y + 44, 44, ink, T.accent, lit ? T.surfaceHover : T.surface2);
      ctx.fillStyle = ink;
      const label = tr('vr.nav.' + r.id, r.label);
      fitSize(ctx, label, '600', 26, 16, t.font.mono, r.w - 12);
      ctx.textAlign = 'center';
      ctx.fillText(label, r.x + r.w / 2, r.y + r.h - 22);
      if (active) {
        ctx.fillStyle = T.accent;
        ctx.fillRect(r.x + r.w / 2 - 24, r.y + r.h - 6, 48, 4);
      }
      if (r.id === 'messages' && s.unread > 0) drawBadge(ctx, r.x + r.w - 30, r.y + 30, s.unread);
    });
    drawThemeSwitch(ctx, hover, themeT);
    drawLangSwitch(ctx, hover);
  }

  // Language tile: the language's short name large, LANGUAGE (in that language) below.
  // A press moves to the next language; the 2D page follows through <html lang>.
  function drawLangSwitch(ctx, hover) {
    const t = tokens();
    const T = t.hex;
    const r = langSwitchRect();
    const lit = !!(hover && hover.indexOf('lang:') === 0);
    shape(ctx, r);
    ctx.fillStyle = lit ? T.surfaceHover : T.surface2;
    ctx.fill();
    ctx.strokeStyle = lit ? T.ink : T.rule;
    ctx.lineWidth = lit ? 4 : 2;
    ctx.stroke();
    const info = languageList().find((lang) => lang.code === currentLang()) || { short: 'EN' };
    ctx.fillStyle = lit ? T.ink : T.ink2;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    fitSize(ctx, info.short || 'EN', '600', 40, 20, t.font.mono, r.w - 16);
    ctx.fillText(info.short || 'EN', r.x + r.w / 2, r.y + 46);
    const label = tr('vr.language', 'LANGUAGE');
    fitSize(ctx, label, '600', 26, 16, t.font.mono, r.w - 12);
    ctx.fillText(label, r.x + r.w / 2, r.y + r.h - 22);
  }

  // Horizon switch, laid out like a dock tile: a red sun over a paper-white
  // sky by day, an upright crescent moon and stars over the dark sky by night,
  // with the label in the ground below an ink horizon line.
  // themeT runs 0 (day) to 1 (night) while the switch changes; left out, it follows the mode.
  // The sun sets below the horizon, then the moon rises; the stars come out across both.
  function drawThemeSwitch(ctx, hover, themeT) {
    const t = tokens();
    const T = t.hex;
    const ui = uiKit();
    const night = (ui && ui.getTheme ? ui.getTheme() : 'light') === 'dark';
    const p = typeof themeT === 'number' ? Math.max(0, Math.min(1, themeT)) : (night ? 1 : 0);
    const ease = (k) => { const c = Math.max(0, Math.min(1, k)); return c * c * (3 - 2 * c); };
    const set = ease(p * 2);
    const rise = ease(p * 2 - 1);
    const r = themeSwitchRect();
    const sky = T.surface;
    const cx = r.x + r.w / 2;
    const cy = r.y + 44;
    const horizon = r.y + r.h - 44;
    const drop = horizon - cy + 24;
    ctx.save();
    shape(ctx, r);
    ctx.fillStyle = sky;
    ctx.fill();
    ctx.clip();
    if (p > 0) {
      ctx.globalAlpha = ease(p);
      ctx.fillStyle = T.ink;
      [[cx - 52, cy - 22], [cx - 34, cy + 8], [cx + 40, cy - 14]].forEach(([sx, sy]) => {
        ctx.fillRect(sx, sy, 3, 3);
      });
      ctx.globalAlpha = 1;
    }
    if (rise > 0) {
      const my = cy + (1 - rise) * drop;
      ctx.fillStyle = T.ink;
      ctx.beginPath();
      ctx.arc(cx, my, 20, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = sky;
      ctx.beginPath();
      ctx.arc(cx - 9, my, 18, 0, Math.PI * 2);
      ctx.fill();
    }
    if (set < 1) {
      ctx.fillStyle = T.accent;
      ctx.beginPath();
      ctx.arc(cx, cy + set * drop, 20, 0, Math.PI * 2);
      ctx.fill();
    }
    // Ground below the horizon, the same colour as the sky.
    ctx.fillStyle = sky;
    ctx.fillRect(r.x, horizon, r.w, r.y + r.h - horizon);
    ctx.restore();
    ctx.strokeStyle = T.ink;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(r.x, horizon);
    ctx.lineTo(r.x + r.w, horizon);
    ctx.stroke();
    shape(ctx, r);
    ctx.lineWidth = hover && hover.indexOf('theme:') === 0 ? 4 : 2;
    ctx.stroke();
    ctx.fillStyle = T.ink;
    ctx.font = '600 26px ' + t.font.mono;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    // One label at a time: DAY fades out over the first half, NIGHT fades in over the second.
    if (p < 0.5) {
      ctx.globalAlpha = 1 - p * 2;
      ctx.fillText(tr('vr.day', 'DAY'), cx, r.y + r.h - 22);
    } else if (p > 0.5) {
      ctx.globalAlpha = p * 2 - 1;
      ctx.fillText(tr('vr.night', 'NIGHT'), cx, r.y + r.h - 22);
    }
    ctx.globalAlpha = 1;
  }

  // 1,234 below ten thousand, then 12K and 1.2M.
  function formatCredits(n) {
    const v = Math.max(0, Math.floor(Number(n) || 0));
    if (v < 10000) return String(v).replace(/\B(?=(\d{3})+$)/g, ',');
    if (v < 1000000) return Math.floor(v / 1000) + 'K';
    return (Math.floor(v / 100000) / 10) + 'M';
  }

  // Reel-reward popup: reward { amount, jackpot: null | 'big' | 'mega' }.
  // +1 is an outlined success tile; a jackpot fills with proof yellow (+20) or rose (+50).
  function renderRewardPopup(ctx, reward) {
    const t = tokens();
    const T = t.hex;
    const r = reward || {};
    const amount = Math.max(1, Number(r.amount) || 1);
    ctx.clearRect(0, 0, REWARD_W, REWARD_H);
    let fill = T.surface;
    let stroke = T.success;
    let ink = T.success;
    if (r.jackpot === 'mega') { fill = T.danger; stroke = T.danger; ink = T.onAccent; }
    else if (r.jackpot) { fill = T.spot; stroke = T.onSpot; ink = T.onSpot; }
    tile(ctx, { x: 3, y: 3, w: REWARD_W - 6, h: REWARD_H - 6 }, 12, fill, stroke, 4);
    const label = r.jackpot ? lbl('JACKPOT! +{n} ECHO CREDITS', { n: amount }) : (amount > 1 ? lbl('+{n} ECHO CREDITS', { n: amount }) : lbl('+{n} ECHO CREDIT', { n: amount }));
    ctx.font = '700 44px ' + t.font.mono;
    const w = 64 + ctx.measureText(label).width;
    const left = (REWARD_W - w) / 2;
    const ui = uiKit();
    // One ink for the whole icon: the accent would clash on the yellow and rose fills.
    if (ui && ui.drawIcon) ui.drawIcon(ctx, 'credits', left + 24, REWARD_H / 2, 48, ink, ink, fill);
    ctx.fillStyle = ink;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, left + 64, REWARD_H / 2 + 2);
  }

  function drawBadge(ctx, cx, cy, n) {
    const t = tokens();
    ctx.fillStyle = t.hex.accent;
    ctx.beginPath();
    ctx.arc(cx, cy, 22, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = t.hex.onAccent;
    ctx.font = '26px ' + t.font.display;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(n > 99 ? '99+' : String(n), cx, cy + 1);
  }

  function resolveNavHit(x, y) {
    if (inRect(langSwitchRect(), x, y)) return { action: 'lang', arg: nextLanguage() };
    if (inRect(themeSwitchRect(), x, y)) {
      const ui = uiKit();
      const mode = ui && ui.getTheme ? ui.getTheme() : 'light';
      return { action: 'theme', arg: mode === 'dark' ? 'light' : 'dark' };
    }
    const r = navRects().find((rect) => inRect(rect, x, y));
    return r ? { action: 'nav', arg: r.id } : null;
  }

  // A QR code glyph: three finder squares and a few modules, in a size×size box at (x, y).
  function qrGlyph(ctx, x, y, size, ink, bg) {
    const u = size / 7;
    [[0, 0], [4, 0], [0, 4]].forEach(([cx, cy]) => {
      const fx = x + cx * u;
      const fy = y + cy * u;
      ctx.fillStyle = ink;
      ctx.fillRect(fx, fy, 3 * u, 3 * u);
      ctx.fillStyle = bg;
      ctx.fillRect(fx + u * 0.6, fy + u * 0.6, u * 1.8, u * 1.8);
      ctx.fillStyle = ink;
      ctx.fillRect(fx + u, fy + u, u, u);
    });
    ctx.fillStyle = ink;
    [[4, 4], [6, 4], [5, 5], [4, 6], [6, 6]].forEach(([cx, cy]) => ctx.fillRect(x + cx * u, y + cy * u, u, u));
  }

  // Header band: accent top rule, icon tile, mono title / subtitle, QR and close tiles.
  function renderHeader(ctx, title, subtitle, hover, iconName, opts) {
    const o = opts || {};
    const t = tokens();
    const T = t.hex;
    const cy = HEADER_H / 2 + 3;
    ctx.fillStyle = T.surface;
    ctx.fillRect(0, 0, MAIN_W, HEADER_H);
    ctx.fillStyle = T.accent;
    ctx.fillRect(0, 0, MAIN_W, 6);
    ctx.fillStyle = T.rule;
    ctx.fillRect(0, HEADER_H - 2, MAIN_W, 2);
    tile(ctx, { x: 40, y: cy - 38, w: 76, h: 76 }, 10, T.surface2, T.rule, 2);
    if (iconName === 'qr') qrGlyph(ctx, 78 - 22, cy - 22, 44, T.ink, T.surface2);
    else icon(ctx, iconName || 'logo', 78, cy, 48, T.ink, T.surface2);
    ctx.fillStyle = T.ink;
    ctx.font = '600 44px ' + t.font.mono;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(title, 148, cy);
    if (subtitle) {
      const x = 148 + ctx.measureText(title).width + 28;
      ctx.font = '600 34px ' + t.font.mono;
      ctx.fillStyle = T.inkMuted;
      ctx.fillText('/', x, cy);
      ctx.fillStyle = T.ink2;
      ctx.fillText(truncate(ctx, subtitle, (o.scan ? QR_BTN.x : CLOSE_BTN.x) - x - 96), x + 44, cy);
    }
    if (o.scan) {
      const on = hover === 'scan' || o.scanning;
      const fill = on ? T.surfaceHover : T.surface2;
      tile(ctx, QR_BTN, 12, fill, on ? T.accent : T.ruleStrong, 2);
      qrGlyph(ctx, QR_BTN.x + QR_BTN.w / 2 - 22, QR_BTN.y + QR_BTN.h / 2 - 22, 44, on ? T.ink : T.ink2, fill);
    }
    const lit = hover === 'close';
    tile(ctx, CLOSE_BTN, 12, lit ? T.surfaceHover : T.surface2, lit ? T.accent : T.ruleStrong, 2);
    ctx.fillStyle = lit ? T.ink : T.accent;
    ctx.font = '600 40px ' + t.font.mono;
    ctx.textAlign = 'center';
    ctx.fillText('✕', CLOSE_BTN.x + CLOSE_BTN.w / 2, CLOSE_BTN.y + CLOSE_BTN.h / 2 + 2);
  }

  // Scan screen: the panel body is all camera. SCAN_BOX, the camera's 4:3 at
  // the body's full height, centred, shows it sharp; the rest of SCAN_BODY
  // shows the same picture blurred and dimmed. Inset 3 px so the panel's
  // border stays.
  const SCAN_BODY = { x: 3, y: HEADER_H, w: MAIN_W - 6, h: MAIN_H - HEADER_H - 3 };
  const SCAN_BOX = { x: MAIN_W / 2 - (SCAN_BODY.h * 4) / 6, y: SCAN_BODY.y, w: (SCAN_BODY.h * 4) / 3, h: SCAN_BODY.h };
  // The aim square's side, as a share of the box height.
  const SCAN_AIM = 0.84;
  const SCAN_ERRORS = {
    denied: 'CAMERA ACCESS IS OFF — ALLOW IT FOR THIS SITE IN THE BROWSER',
    'no-camera': 'NO CAMERA FOUND ON THIS HEADSET',
    unsupported: 'THIS BROWSER CANNOT USE THE HEADSET CAMERA',
    failed: 'THE CAMERA COULD NOT START',
    decoder: 'THE QR READER COULD NOT LOAD',
    ask: 'ALLOWING THE CAMERA LEAVES VR — RE-ENTER VR AFTER',
  };

  // Draws frame (a <video> or canvas) to cover rect r, centred.
  function drawCover(ctx, frame, r) {
    // A <video> (the camera) has videoWidth; a canvas has width.
    const fw = frame ? frame.videoWidth || frame.width : 0;
    const fh = frame ? frame.videoHeight || frame.height : 0;
    if (!fw || !fh) return;
    const k = Math.max(r.w / fw, r.h / fh);
    const sw = r.w / k;
    const sh = r.h / k;
    try { ctx.drawImage(frame, (fw - sw) / 2, (fh - sh) / 2, sw, sh, r.x, r.y, r.w, r.h); } catch (e) {}
  }

  // The camera body and the aim square. With state.scanHole the body is left
  // transparent: VR shows the camera there on its own meshes, behind the
  // panel, at camera rate.
  function renderScanBox(ctx, state) {
    const T = tokens().hex;
    const scan = (state.route && state.route.scan) || {};
    const body = SCAN_BODY;
    const b = SCAN_BOX;
    if (state.scanHole) ctx.clearRect(body.x, body.y, body.w, body.h);
    else {
      ctx.fillStyle = '#000';
      ctx.fillRect(body.x, body.y, body.w, body.h);
      const frame = state.scanFrame;
      if (frame) {
        ctx.filter = 'blur(40px) brightness(0.45)';
        drawCover(ctx, frame, body);
        ctx.filter = 'none';
        drawCover(ctx, frame, b);
      }
    }
    // The sharp picture's left and right edges.
    ctx.fillStyle = 'rgba(255, 255, 255, 0.35)';
    ctx.fillRect(b.x - 2, b.y, 2, b.h);
    ctx.fillRect(b.x + b.w, b.y, 2, b.h);
    // Aim square: accent corner brackets. vr_qr_scan.js decodes a slightly
    // larger square (AIM), so a code at the brackets still reads.
    const side = b.h * SCAN_AIM;
    const ax = b.x + (b.w - side) / 2;
    const ay = b.y + (b.h - side) / 2;
    const arm = side * 0.18;
    ctx.strokeStyle = scan.status === 'error' ? T.inkMuted : T.accent;
    ctx.lineWidth = 8;
    ctx.beginPath();
    [[ax, ay, 1, 1], [ax + side, ay, -1, 1], [ax, ay + side, 1, -1], [ax + side, ay + side, -1, -1]].forEach(([x, y, dx, dy]) => {
      ctx.moveTo(x + dx * arm, y);
      ctx.lineTo(x, y);
      ctx.lineTo(x, y + dy * arm);
    });
    ctx.stroke();
  }

  // A dark chip over the camera, centred at y: an accent square and the text.
  function scanChip(ctx, text, y, color) {
    const t = tokens();
    const label = String(text).toUpperCase();
    ctx.font = '600 34px ' + t.font.mono;
    const w = ctx.measureText(label).width + 104;
    const x = MAIN_W / 2 - w / 2;
    ctx.fillStyle = 'rgba(8, 9, 10, 0.86)';
    ctx.fillRect(x, y - 34, w, 68);
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.strokeRect(x + 1.5, y - 32.5, w - 3, 65);
    ctx.fillStyle = color;
    ctx.fillRect(x + 32, y - 9, 18, 18);
    ctx.fillStyle = tokens().hex.onMedia;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + 72, y + 2);
  }

  function renderScan(ctx, state) {
    const T = tokens().hex;
    const scan = (state.route && state.route.scan) || {};
    const b = SCAN_BOX;
    renderScanBox(ctx, state);
    const status = scan.status === 'error' ? lbl(SCAN_ERRORS[scan.error] || SCAN_ERRORS.failed)
      : scan.status === 'checking' ? lbl('OPENING…')
        : scan.status === 'starting' ? lbl('STARTING THE CAMERA…')
          : lbl('LOOKING FOR AN ECHO QR');
    const note = scan.status === 'error' ? lbl('PRESS THE QR BUTTON TO TRY AGAIN') : lbl(scan.note);
    // Under the aim square's bottom brackets; a note sits just above them.
    const y = b.y + b.h - 42;
    scanChip(ctx, status, y, T.accent);
    if (note) scanChip(ctx, note, y - 104, T.accent);
  }

  // Centred card around the handoff copy; the buttons sit on its lower edge.
  const HANDOFF_CARD = { x: MAIN_W / 2 - 600, y: 200, w: 1200, h: 740 };

  function renderHandoffCard(ctx, handoff, hover) {
    const t = tokens();
    const T = t.hex;
    const c = HANDOFF_CARD;
    tile(ctx, c, 24, T.surface, T.ruleStrong, 2);
    ctx.fillStyle = T.accent;
    ctx.fillRect(c.x + 24, c.y, c.w - 48, 6);
    tile(ctx, { x: MAIN_W / 2 - 60, y: 260, w: 120, h: 120 }, 16, T.surface2, T.accent, 2);
    icon(ctx, 'exit', MAIN_W / 2, 320, 68, T.ink, T.surface2);
    centerText(ctx, lbl(handoff.title || 'FINISH ON 2D'), 460, '64px ' + t.font.display, T.ink);
    ctx.font = '40px ' + t.font.sans;
    centerText(ctx, truncate(ctx, lbl(handoff.message || 'This page needs the 2D site.'), c.w - 120), 540, ctx.font, T.ink2);
    if (handoff.path) pathPill(ctx, MAIN_W / 2, 636, handoff.path);
    HANDOFF_BTNS.forEach((b) => drawButton(ctx, b, tr(b.key, b.label), {
      primary: b.action === 'handoff-confirm', hover: hover === b.action, size: 36,
    }));
  }

  function truncate(ctx, text, maxW) {
    let s = String(text || '');
    if (ctx.measureText(s).width <= maxW) return s;
    while (s.length > 1 && ctx.measureText(s + '…').width > maxW) s = s.slice(0, -1);
    return s + '…';
  }

  function centerText(ctx, text, y, font, color) {
    ctx.fillStyle = color;
    ctx.font = font;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, MAIN_W / 2, y);
  }

  // Search field with a magnifier glyph; shows the live query while typing.
  function renderSearchBar(ctx, route, field, hover) {
    const T = tokens().hex;
    const f = field || {};
    const r = searchBarRect(route);
    const text = f.focused ? f.text : barText(route);
    drawField(ctx, r, text, lbl('Search reels, tags, places'), !!f.focused, hover === 'search-focus', 100);
    const cx = r.x + 50;
    const cy = r.y + r.h / 2;
    ctx.strokeStyle = f.focused ? T.accent : T.ink2;
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.arc(cx - 4, cy - 4, 15, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx + 7, cy + 7);
    ctx.lineTo(cx + 19, cy + 19);
    ctx.stroke();
    const caption = lbl(RELATED_CAPTIONS[route.section]);
    if (caption && placeChips(route).length) {
      const first = placeChipRect(route, 0);
      ctx.font = '600 22px ' + tokens().font.mono;
      ctx.fillStyle = T.ink3;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(caption, first.x + 4, SEARCH_BAR.y + 4);
    }
    placeChips(route).forEach((c, i) => {
      const cr = placeChipRect(route, i);
      if (caption) {
        const pin = c.path.indexOf('/explore/location/') === 0;
        ctx.font = '600 24px ' + tokens().font.mono;
        drawButton(ctx, cr, truncate(ctx, c.label, RELATED_W - (pin ? 90 : 40)), { hover: hover === 'chip:' + c.path, size: 24, weight: 600, quiet: true });
        if (pin) icon(ctx, 'location', cr.x + 28, cr.y + cr.h / 2, 24, T.ink3);
        return;
      }
      ctx.font = '600 30px ' + tokens().font.mono;
      drawButton(ctx, cr, truncate(ctx, c.label, PLACE_W - 120), { hover: hover === 'chip:' + c.path, size: 30, weight: 600 });
      if (c.path.indexOf('/explore/location/') === 0) icon(ctx, 'location', cr.x + 36, cr.y + cr.h / 2, 32, T.ink2);
    });
  }

  // Search dropdown under the field: people, places, tags and posts, grouped as the 2D
  // header lists them. Each group gets an even share of the rows that fit (one to three).
  // Typed text with no match shows the 2D empty line instead.
  const SUGGEST_ROW = 80;
  const SUGGEST_LABEL = 44;
  const SUGGEST_MAX = 3;
  const SUGGEST_EMPTY = 'NO PEOPLE, PLACES, TAGS, OR POSTS FOUND';
  function suggestLayout(route, field) {
    const s = field && field.focused && field.suggest;
    if (!s) return null;
    const bar = searchBarRect(route);
    const groups = [
      ['PEOPLE', 'user', s.users, (u) => '/profile/' + encodeURIComponent(u.username)],
      ['PLACES', 'place', s.locations, (p) => '/explore/location/' + encodeURIComponent(p.slug)],
      ['TAGS', 'tag', s.tags, tagPath],
      ['POSTS', 'post', s.posts, () => null],
    ].filter((g) => g[2] && g[2].length);
    const top = bar.y + bar.h + 8;
    if (!groups.length) {
      return String(field.text || '').trim() ? { box: { x: bar.x, y: top, w: bar.w, h: SUGGEST_ROW + 16 }, labels: [], rows: [], empty: true } : null;
    }
    const fit = Math.floor((MAIN_H - 40 - top - 16 - groups.length * SUGGEST_LABEL) / SUGGEST_ROW);
    const cap = Math.max(1, Math.min(SUGGEST_MAX, Math.floor(fit / groups.length)));
    const labels = [];
    const rows = [];
    let y = top + 12;
    groups.forEach(([label, kind, list, path]) => {
      if (y + SUGGEST_LABEL + SUGGEST_ROW > MAIN_H - 40) return;
      labels.push({ label, y });
      y += SUGGEST_LABEL;
      list.slice(0, cap).forEach((item, index) => {
        if (y + SUGGEST_ROW > MAIN_H - 40) return;
        rows.push({ x: bar.x + 12, y, w: bar.w - 24, h: SUGGEST_ROW - 8, kind, item, index, path: path(item) });
        y += SUGGEST_ROW;
      });
    });
    return { box: { x: bar.x, y: top, w: bar.w, h: y - top + 4 }, labels, rows };
  }

  function renderSuggestions(ctx, route, field, hover) {
    const S = suggestLayout(route, field);
    if (!S) return;
    const t = tokens();
    const T = t.hex;
    tile(ctx, S.box, 12, T.surface2, T.accent, 3);
    ctx.textBaseline = 'middle';
    if (S.empty) {
      ctx.textAlign = 'left';
      ctx.font = '600 26px ' + t.font.mono;
      ctx.fillStyle = T.inkMuted;
      ctx.fillText(lbl(SUGGEST_EMPTY), S.box.x + 32, S.box.y + S.box.h / 2);
      return;
    }
    S.labels.forEach((l) => {
      ctx.textAlign = 'left';
      ctx.font = '600 26px ' + t.font.mono;
      ctx.fillStyle = T.inkMuted;
      ctx.fillText(lbl(l.label), S.box.x + 32, l.y + SUGGEST_LABEL / 2);
    });
    S.rows.forEach((r, k) => {
      const lit = hover === 'suggest:' + k;
      const it = r.item;
      const cy = r.y + r.h / 2;
      if (lit) tile(ctx, r, 10, T.surfaceHover, T.accent, 2);
      if (r.kind === 'user') drawAvatar(ctx, r.x + 48, cy, 26, it);
      else if (r.kind === 'place') icon(ctx, 'location', r.x + 48, cy, 36, T.ink2);
      else if (r.kind === 'post') {
        ctx.fillStyle = T.accent;
        ctx.beginPath();
        ctx.moveTo(r.x + 38, cy - 14);
        ctx.lineTo(r.x + 62, cy);
        ctx.lineTo(r.x + 38, cy + 14);
        ctx.closePath();
        ctx.fill();
      } else {
        ctx.textAlign = 'center';
        ctx.font = '700 36px ' + t.font.mono;
        ctx.fillStyle = T.accent;
        ctx.fillText('#', r.x + 48, cy + 2);
      }
      const title = r.kind === 'user' ? '@' + it.username
        : r.kind === 'post' ? String(it.title || String(it.path || '').split('/').pop())
          : String(it.name || '');
      const sub = r.kind === 'user'
        ? [it.display_name, fmtCount(it.follower_count) + ' FOLLOWERS'].filter(Boolean).join(' · ')
        : r.kind === 'post'
          ? [it.creator && it.creator.username ? '@' + it.creator.username : '', fmtCount(it.views) + ' VIEWS'].filter(Boolean).join(' · ')
          : [(it.reel_count || 0) + ' POSTS', fmtCount(it.views) + ' VIEWS', it.reason].filter(Boolean).join(' · ');
      const x = r.x + 100;
      const end = r.x + r.w - 72;
      ctx.textAlign = 'left';
      ctx.font = '600 34px ' + t.font.sans;
      ctx.fillStyle = T.ink;
      const shown = truncate(ctx, title, (end - x) * 0.5);
      ctx.fillText(shown, x, cy + 2);
      const subX = x + ctx.measureText(shown).width + 24;
      ctx.font = '600 24px ' + t.font.mono;
      ctx.fillStyle = T.ink2;
      ctx.fillText(truncate(ctx, sub, end - subX), subX, cy + 2);
      ctx.textAlign = 'right';
      ctx.font = '600 32px ' + t.font.mono;
      ctx.fillStyle = lit ? T.accent : T.inkMuted;
      ctx.fillText('↗', r.x + r.w - 24, cy + 2);
    });
  }

  function renderChips(ctx, related, hover) {
    const t = tokens();
    (related || []).slice(0, CHIP_MAX).forEach((c, i) => {
      ctx.font = '600 30px ' + t.font.mono;
      drawButton(ctx, chipRect(i), truncate(ctx, c.label, CHIP_W - 40), { hover: hover === 'chip:' + c.path, size: 30, weight: 600 });
    });
  }

  // Value-over-caption columns from x, split by thin rules; stops before maxX.
  function drawStats(ctx, x, cy, stats, maxX) {
    const t = tokens();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < stats.length; i++) {
      ctx.font = '600 38px ' + t.font.mono;
      const vw = ctx.measureText(stats[i][0]).width;
      ctx.font = '600 22px ' + t.font.mono;
      const w = Math.max(vw, ctx.measureText(stats[i][1]).width);
      if (x + w > maxX) break;
      if (i) {
        ctx.fillStyle = t.hex.rule;
        ctx.fillRect(x - 28, cy - 30, 2, 60);
      }
      ctx.fillStyle = t.hex.ink3;
      ctx.fillText(lbl(stats[i][1]), x, cy + 24);
      ctx.font = '600 38px ' + t.font.mono;
      ctx.fillStyle = t.hex.ink;
      ctx.fillText(stats[i][0], x, cy - 12);
      x += w + 56;
    }
  }

  // Pack: creator chip and counts, buttons on the right.
  function renderDetailRow(ctx, route, hover) {
    const t = tokens();
    const det = route.detail;
    if (!det) return;
    const btns = detailButtons(route);
    const textRight = btns.length ? btns[0].x - 32 : SEARCH_BAR.x + SEARCH_BAR.w;
    let x = SEARCH_BAR.x;
    const cy = SEARCH_BAR.y + SEARCH_BAR.h / 2;
    const chip = (route.related || [])[0];
    if (chip) {
      ctx.font = '600 30px ' + t.font.mono;
      drawButton(ctx, chipRect(0), truncate(ctx, chip.label, CHIP_W - 40), { hover: hover === 'chip:' + chip.path, size: 30, weight: 600 });
      x += CHIP_W + 48;
    }
    drawStats(ctx, x, cy, [[fmtCount(det.playable_count != null ? det.playable_count : (route.items || []).length), 'REELS'],
      [fmtCount(det.views), 'VIEWS']], textRight);
    btns.forEach((b) => drawButton(ctx, b, b.label, {
      primary: b.primary, active: b.active, disabled: b.disabled,
      hover: !b.disabled && hover === (b.arg === undefined ? b.action : b.action + ':' + b.arg),
    }));
  }

  // Greedy word wrap to maxLines; a cut last line ends in an ellipsis.
  // Breaks at spaces, and between any two Chinese, Japanese or Korean characters,
  // which a line of those scripts needs since it has no spaces.
  function wrapLines(ctx, text, maxW, maxLines) {
    const pieces = breakPieces(String(text || '').trim().replace(/\s+/g, ' '));
    const lines = [];
    let cur = '';
    for (let i = 0; i < pieces.length && maxLines > 0; i++) {
      const piece = pieces[i];
      if (piece === ' ') {
        if (cur) cur += ' ';
        continue;
      }
      const test = cur + piece;
      if (!cur.trim() || ctx.measureText(test).width <= maxW) { cur = test; continue; }
      if (lines.length === maxLines - 1) return lines.concat(truncate(ctx, (cur + pieces.slice(i).join('')).trim(), maxW));
      lines.push(cur.trim());
      cur = piece;
    }
    if (cur.trim() && maxLines > 0) lines.push(truncate(ctx, cur.trim(), maxW));
    return lines;
  }

  // 2D profile page in the panel: hero column (avatar, names, bio, tags,
  // counts, follow) and the highlighted packs strip above the tile grid.
  function renderProfile(ctx, route, hover, getImage) {
    const t = tokens();
    const T = t.hex;
    const det = route.detail;
    if (!det) return;
    const c = PROFILE_COL;
    const L = profileLayout(route);
    const av = { x: c.x, y: c.y, w: 144, h: 144 };
    drawAvatar(ctx, av.x + 72, av.y + 72, 72, det);
    const img = det.avatar_url && getImage ? getImage(det.avatar_url) : null;
    if (img) {
      ctx.save();
      shape(ctx, av, 18);
      ctx.clip();
      drawThumb(ctx, av, img, det);
      ctx.restore();
      tile(ctx, av, 18, null, det.avatar_color || T.accent, 3);
    }
    const nx = av.x + av.w + 28;
    const nw = c.x + c.w - nx;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = T.ink;
    ctx.font = '44px ' + t.font.display;
    ctx.fillText(truncate(ctx, det.display_name || det.username || '', nw), nx, c.y + 40);
    ctx.fillStyle = T.ink3;
    ctx.font = '600 26px ' + t.font.mono;
    ctx.fillText(truncate(ctx, '@' + (det.username || ''), nw), nx, c.y + 86);
    const joined = joinedLabel(det.created_at);
    if (joined) {
      ctx.fillStyle = T.inkMuted;
      ctx.font = '600 22px ' + t.font.mono;
      ctx.fillText(joined, nx, c.y + 124);
    }
    const lineH = 42;
    let y = L.bioTop;
    ctx.font = '30px ' + t.font.sans;
    ctx.fillStyle = T.ink2;
    wrapLines(ctx, det.bio, c.w, Math.floor((L.bioBottom - y - (det.website ? 48 : 0)) / lineH)).forEach((line) => {
      ctx.fillText(line, c.x, y + lineH / 2);
      y += lineH;
    });
    if (det.website) {
      ctx.fillStyle = T.accent;
      ctx.font = '600 24px ' + t.font.mono;
      ctx.fillText(truncate(ctx, String(det.website).replace(/^https?:\/\//, ''), c.w), c.x, y + 24);
    }
    L.tags.forEach((r) => {
      ctx.font = '600 24px ' + t.font.mono;
      drawButton(ctx, r, truncate(ctx, '#' + (r.tag.name || r.tag.slug), r.w - 24), {
        hover: hover === 'chip:' + tagPath(r.tag), size: 24, weight: 600,
      });
    });
    [[det.follower_count, 'FOLLOWERS'], [det.following_count, 'FOLLOWING'], [det.like_count, 'LIKES', true],
      [det.post_count, 'POSTS']].forEach(([n, label, accent], k) => {
      const r = L.stats[k];
      tile(ctx, r, 10, T.surface, T.rule, 2);
      ctx.textAlign = 'left';
      ctx.fillStyle = accent ? T.accent : T.ink;
      ctx.font = '600 40px ' + t.font.mono;
      ctx.fillText(fmtCount(n), r.x + 24, r.y + 34);
      ctx.fillStyle = T.ink3;
      ctx.font = '600 20px ' + t.font.mono;
      ctx.fillText(lbl(label), r.x + 24, r.y + 68);
    });
    detailButtons(route).forEach((b) => drawButton(ctx, b, b.label, { primary: b.primary, hover: hover === b.action, size: 36 }));
    const hl = highlightRects(route);
    if (!hl.length) return;
    ctx.textAlign = 'left';
    ctx.fillStyle = T.ink3;
    ctx.font = '600 24px ' + t.font.mono;
    ctx.fillText(lbl('HIGHLIGHTED PACKS'), PROFILE_X, c.y + 18);
    hl.forEach((r) => {
      const lit = hover === 'chip:' + r.path;
      const cover = { x: r.x, y: r.y, w: r.w, h: HL_SIZE };
      const url = packCover(r.pack);
      ctx.save();
      shape(ctx, cover, TILE_C);
      ctx.clip();
      drawThumb(ctx, cover, url && getImage ? getImage(url) : null, { title: r.pack.title });
      ctx.restore();
      tile(ctx, cover, TILE_C, null, lit ? T.accent : T.rule, lit ? 4 : 2);
      if (r.pack.reel_count) {
        const n = String(r.pack.reel_count);
        const bw = monoW(n, 20) + 20;
        tile(ctx, { x: cover.x + cover.w - 8 - bw, y: cover.y + 8, w: bw, h: 32 }, 6, T.accent);
        ctx.fillStyle = T.onAccent;
        ctx.font = '600 20px ' + t.font.mono;
        ctx.textAlign = 'center';
        ctx.fillText(n, cover.x + cover.w - 8 - bw / 2, cover.y + 25);
      }
      ctx.textAlign = 'left';
      ctx.fillStyle = lit ? T.ink : T.ink2;
      ctx.font = '600 24px ' + t.font.sans;
      ctx.fillText(truncate(ctx, r.pack.title || lbl('Untitled'), r.w), r.x, r.y + HL_SIZE + 22);
    });
  }

  function drawThumb(ctx, r, img, item) {
    const t = tokens();
    ctx.fillStyle = t.hex.surface3;
    ctx.fillRect(r.x, r.y, r.w, r.h);
    const iw = img && (img.videoWidth || img.naturalWidth || img.width);
    const ih = img && (img.videoHeight || img.naturalHeight || img.height);
    if (iw && ih) {
      // Cover-fit crop.
      const scale = Math.max(r.w / iw, r.h / ih);
      const sw = r.w / scale;
      const sh = r.h / scale;
      try { ctx.drawImage(img, (iw - sw) / 2, (ih - sh) / 2, sw, sh, r.x, r.y, r.w, r.h); return; } catch (e) {}
    }
    const initials = String((item && (item.title || item.author_name)) || '?').trim().slice(0, 2).toUpperCase();
    ctx.fillStyle = t.hex.inkMuted;
    ctx.font = Math.round(Math.min(96, r.h * 0.4)) + 'px ' + t.font.display;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(initials, r.x + r.w / 2, r.y + r.h / 2);
  }

  // Up/down chevron stroke.
  function chevron(ctx, cx, cy, dir, color) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 6;
    ctx.beginPath();
    ctx.moveTo(cx - 18, cy - 9 * dir);
    ctx.lineTo(cx, cy + 9 * dir);
    ctx.lineTo(cx + 18, cy - 9 * dir);
    ctx.stroke();
    ctx.restore();
  }

  // Scroll column: arrow tiles at the outer ends of the two hit rects, a rule track with a thumb between.
  function renderScrollRail(ctx, route, btns, maxScroll, hover) {
    const T = tokens().hex;
    const scroll = route.scroll || 0;
    const up = btns[0];
    const down = btns[1];
    const trackX = up.x + up.w / 2 - 3;
    const trackY = up.y + up.w + 20;
    const trackH = down.y + down.h - down.w - 20 - trackY;
    ctx.fillStyle = T.rule;
    ctx.fillRect(trackX, trackY, 6, trackH);
    if (maxScroll > 0) {
      const len = Math.max(48, trackH / (maxScroll + 1));
      ctx.fillStyle = T.accent;
      ctx.fillRect(trackX, trackY + (trackH - len) * Math.min(1, scroll / maxScroll), 6, len);
    }
    btns.forEach((b) => {
      const disabled = b.arg < 0 ? !scroll : scroll >= maxScroll;
      const lit = !disabled && hover === 'scroll:' + b.arg;
      const r = { x: b.x, y: b.arg < 0 ? b.y : b.y + b.h - b.w, w: b.w, h: b.w };
      ctx.globalAlpha = disabled ? 0.35 : 1;
      tile(ctx, r, 12, lit ? T.surfaceHover : T.surface2, lit ? T.accent : T.rule, 2);
      chevron(ctx, r.x + r.w / 2, r.y + r.h / 2, b.arg < 0 ? -1 : 1, T.ink);
      ctx.globalAlpha = 1;
    });
  }

  // 2D ExploreTile in the panel: full-bleed thumb, creator and place pills
  // top-left, kind badge top-right, title and like/view/comment counts at the foot.
  function renderTile(ctx, r, item, i, hover, getImage, video) {
    const t = tokens();
    const T = t.hex;
    const lit = hover === 'play:' + i;
    const url = thumbUrl(item);
    ctx.save();
    shape(ctx, r);
    ctx.clip();
    // A video reel plays its muted preview loop once the host has a frame, like the 2D tile.
    const vid = video && item.media_type !== 'image' && item.preview_url && getImage ? getImage(item.preview_url, 'video') : null;
    drawThumb(ctx, r, vid || (url && getImage ? getImage(url) : null), item);
    ctx.restore();
    const pill = (q, on) => tile(ctx, q, 8, t.rgba.mediaScrim, on ? T.accent : T.ruleStrong, 2);
    const p = tilePills(r, item);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    if (p.kind) {
      // Accent badge with on-accent parts; the image mark is one-colour there, as in 2D.
      const k = p.kind;
      const cy = k.y + k.h / 2;
      ctx.globalAlpha = 0.9;
      tile(ctx, k, 8, T.accent);
      ctx.globalAlpha = 1;
      ctx.fillStyle = T.onAccent;
      ctx.font = '800 ' + KIND_FONT + 'px ' + t.font.mono;
      const ui = uiKit();
      let x = k.x + 14;
      k.parts.forEach((part, n) => {
        if (n) { ctx.fillText(KIND_SEP, x, cy + 1); x += monoW(KIND_SEP, KIND_FONT); }
        if (typeof part === 'string') ctx.fillText(part, x, cy + 1);
        else {
          if (ui && ui.drawIcon) ui.drawIcon(ctx, 'image', x + KIND_ICON / 2, cy, KIND_ICON, T.onAccent, T.onAccent);
          if (part.image > 1) ctx.fillText(String(part.image), x + KIND_ICON + 4, cy + 1);
        }
        x += kindPartW(part);
      });
    }
    if (p.creator) {
      const c = p.creator;
      const on = hover === 'creator:' + i;
      const who = item.creator || {};
      const cx = c.x + 28;
      const cy = c.y + c.h / 2;
      pill(c, on);
      ctx.fillStyle = who.avatar_color || T.accent;
      ctx.beginPath();
      ctx.arc(cx, cy, 17, 0, Math.PI * 2);
      ctx.fill();
      const img = who.avatar_url && getImage ? getImage(who.avatar_url) : null;
      if (img) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, 17, 0, Math.PI * 2);
        ctx.clip();
        drawThumb(ctx, { x: cx - 17, y: cy - 17, w: 34, h: 34 }, img, item);
        ctx.restore();
      } else {
        ctx.fillStyle = T.onAccent;
        ctx.font = '600 18px ' + t.font.mono;
        ctx.textAlign = 'center';
        ctx.fillText(c.user.charAt(0).toUpperCase(), cx, cy + 1);
        ctx.textAlign = 'left';
      }
      ctx.fillStyle = T.onMedia;
      ctx.font = '600 ' + PILL_FONT + 'px ' + t.font.mono;
      ctx.fillText(c.text, c.x + 56, cy + 1);
    }
    if (p.loc) {
      const on = hover === 'loc:' + i;
      pill(p.loc, on);
      icon(ctx, 'location', p.loc.x + 24, p.loc.y + p.loc.h / 2, 28, T.onMedia);
      ctx.fillStyle = T.onMedia;
      ctx.font = '600 ' + PILL_FONT + 'px ' + t.font.mono;
      ctx.fillText(p.loc.text, p.loc.x + 48, p.loc.y + p.loc.h / 2 + 1);
    }
    // Foot: counts pill, the title box above it.
    const comments = item.comments_count != null ? item.comments_count : (item.comments || []).length;
    const stats = [[item.liked_by_me ? 'liked' : 'like', fmtCount(item.likes)], ['view', fmtCount(item.views)]];
    if (comments > 0) stats.push(['comment', fmtCount(comments)]);
    const sw = stats.reduce((w, s) => w + 36 + monoW(s[1], 22) + 16, 12);
    const sr = { x: r.x + 12, y: r.y + r.h - 56, w: sw, h: 44 };
    pill(sr, false);
    ctx.font = '600 22px ' + t.font.mono;
    let x = sr.x + 12;
    stats.forEach(([name, n]) => {
      icon(ctx, name, x + 14, sr.y + 22, 28, T.onMedia);
      ctx.fillStyle = T.onMedia;
      ctx.fillText(n, x + 36, sr.y + 23);
      x += 36 + monoW(n, 22) + 16;
    });
    if (item.title && r.h >= COMPACT_TILE_H) {
      ctx.font = '700 26px ' + t.font.sans;
      const lines = wrapLines(ctx, item.title, r.w - 48, 2);
      const tw = lines.reduce((w, l) => Math.max(w, ctx.measureText(l).width), 0);
      const tb = { x: r.x + 12, y: sr.y - 8 - (lines.length * 32 + 16), w: Math.min(r.w - 24, tw + 24), h: lines.length * 32 + 16 };
      tile(ctx, tb, 8, t.rgba.mediaScrim);
      ctx.fillStyle = T.onMedia;
      lines.forEach((line, k) => ctx.fillText(line, tb.x + 12, tb.y + 8 + 16 + k * 32));
    }
    tile(ctx, r, TILE_C, null, lit ? T.accent : T.rule, lit ? 4 : 2);
  }

  // Pack tile: a reel tile of its cover with a PACK · reel count badge top-right.
  function renderPackTile(ctx, r, pack, hover, getImage) {
    const t = tokens();
    renderTile(ctx, r, packTileItem(pack), 'pack:' + pack.id, hover, getImage, false);
    const text = lbl('PACK') + (pack.reel_count ? ' · ' + pack.reel_count : '');
    const b = { x: r.x + r.w - 12 - (monoW(text, KIND_FONT) + 28), y: r.y + 12, w: monoW(text, KIND_FONT) + 28, h: 40 };
    ctx.globalAlpha = 0.9;
    tile(ctx, b, 8, t.hex.accent);
    ctx.globalAlpha = 1;
    ctx.fillStyle = t.hex.onAccent;
    ctx.font = '800 ' + KIND_FONT + 'px ' + t.font.mono;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, b.x + 14, b.y + b.h / 2 + 1);
  }

  // Tile grid of a grid route, with its scroll rail.
  function renderGrid(ctx, route, hover, getImage) {
    const items = route.items || [];
    const L = gridLayout(route);
    const statusY = L.y + L.h / 2;
    if (route.status === 'loading') { drawStatus(ctx, 'Loading…', statusY); return; }
    if (route.status === 'error') { drawStatus(ctx, "Couldn't load this page", statusY); return; }
    if (!items.length && !(route.packs || []).length) { drawStatus(ctx, 'Nothing here yet', statusY); return; }
    ctx.save();
    ctx.beginPath();
    ctx.rect(L.x - 4, L.y - 2, L.w + 8, L.h + 4);
    ctx.clip();
    // Masonry shows more tiles than the old 4×2 page: previews play on at most that many,
    // and only on tiles at least half in view.
    let videos = 0;
    gridTiles(route).forEach(({ r, i, pack }) => {
      if (pack) { renderPackTile(ctx, r, pack, hover, getImage); return; }
      const shown = Math.min(r.y + r.h, L.y + L.h) - Math.max(r.y, L.y) >= r.h / 2;
      const video = shown && videos < GRID_COLS * GRID_ROWS;
      if (video) videos += 1;
      renderTile(ctx, r, items[i], i, hover, getImage, video);
    });
    ctx.restore();
    renderScrollRail(ctx, route, gridScrollBtns(L), gridMaxScroll(route), hover);
  }

  // Square avatar tile: up to two initials in the user's colour.
  function drawAvatar(ctx, cx, cy, half, user) {
    const t = tokens();
    const u = user || {};
    const color = u.avatar_color || t.hex.accent;
    tile(ctx, { x: cx - half, y: cy - half, w: half * 2, h: half * 2 }, Math.round(half / 4), t.hex.surface2, color, 3);
    const words = String(u.display_name || u.username || '?').trim().split(/\s+/);
    ctx.fillStyle = color;
    ctx.font = '600 ' + Math.round(half * 0.8) + 'px ' + t.font.mono;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(words.slice(0, 2).map((w) => Array.from(w)[0] || '').join('').toUpperCase() || '?', cx, cy + 2);
  }

  // One-line summary of a message for the inbox row.
  function messagePreview(m, participant) {
    if (!m) return lbl('No messages yet');
    let body = m.text || '';
    if (m.deleted || m.kind === 'deleted') body = lbl('Message deleted');
    else if (m.kind === 'reel') body = '▶ ' + ((m.post && m.post.title) || lbl('Shared a reel'));
    else if (m.kind === 'pack') body = '▦ ' + ((m.pack && m.pack.title) || lbl('Shared a pack'));
    else if (m.kind === 'gif') body = 'GIF';
    return participant && m.sender_id !== participant.id ? lbl('You: {body}', { body }) : body;
  }

  // Avatar-colour edge, square avatar, name and @handle over a preview line, status pill on the right.
  function renderConversationRow(ctx, r, conv, sub, pill, hover) {
    const t = tokens();
    const T = t.hex;
    const p = conv.participant || {};
    tile(ctx, r, 12, hover ? T.surfaceHover : T.surface, hover ? T.accent : T.ruleStrong, hover ? 3 : 2);
    ctx.fillStyle = p.avatar_color || T.accent;
    ctx.fillRect(r.x, r.y + 14, 6, r.h - 28);
    const cy = r.y + r.h / 2;
    drawAvatar(ctx, r.x + 80, cy, 40, p);
    const x = r.x + 152;
    const textW = r.w - 152 - 360;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = T.ink;
    ctx.font = '600 38px ' + t.font.sans;
    const name = truncate(ctx, p.display_name || p.username || '?', textW * 0.6);
    ctx.fillText(name, x, cy - 22);
    if (p.username) {
      const nx = x + ctx.measureText(name).width + 20;
      ctx.fillStyle = T.ink3;
      ctx.font = '600 28px ' + t.font.mono;
      ctx.fillText(truncate(ctx, '@' + p.username, x + textW - nx), nx, cy - 20);
    }
    ctx.fillStyle = T.ink2;
    ctx.font = '30px ' + t.font.mono;
    ctx.fillText(truncate(ctx, sub, textW), x, cy + 26);
    if (pill) drawPill(ctx, r.x + r.w - 32, cy, pill.label, pill.style);
  }

  function renderStatus(ctx, route, empty) {
    let text = '';
    if (route.status === 'loading') text = 'Loading…';
    else if (route.status === 'error') text = "Couldn't load this page";
    else if (!(route.items || []).length) text = empty;
    if (text) drawStatus(ctx, text, 620);
    return !!text;
  }

  // Inbox (route.box tabs) and the share sheet: scrolling conversation lists.
  function renderConversationList(ctx, state, hover) {
    const t = tokens();
    const T = t.hex;
    const route = state.route;
    const sharing = route.section === 'share';
    if (sharing) {
      const cy = SEARCH_BAR.y + SEARCH_BAR.h / 2;
      tile(ctx, { x: SEARCH_BAR.x, y: cy - 40, w: 80, h: 80 }, 10, T.surface2, T.accent, 2);
      icon(ctx, 'share', SEARCH_BAR.x + 40, cy, 48, T.ink, T.surface2);
      ctx.fillStyle = T.ink;
      ctx.font = '600 40px ' + t.font.sans;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const what = route.share && route.share.kind === 'pack' ? 'pack' : 'reel';
      ctx.fillText(truncate(ctx, what === 'pack' ? lbl('Send this pack to a chat') : lbl('Send this reel to a chat'), SEARCH_BAR.w - 112), SEARCH_BAR.x + 112, cy);
    } else {
      const counts = state.unreadBox || {};
      BOX_TABS.forEach((b, i) => {
        const r = boxTabRect(i);
        drawButton(ctx, r, tr(b.key, b.label), { active: (route.box || 'inbox') === b.arg, hover: hover === 'box:' + b.arg });
        if (counts[b.arg]) drawPill(ctx, r.x + r.w - 20, r.y + r.h / 2, counts[b.arg] > 99 ? '99+' : String(counts[b.arg]), 'fill');
      });
      drawButton(ctx, NEW_MSG_BTN, '+ ' + tr('vr.newMessage', 'NEW MESSAGE'), { hover: hover === 'new-message' });
    }
    if (renderStatus(ctx, route, sharing ? 'No chats to share to yet' : (route.box === 'requests' ? 'No message requests' : 'No messages yet'))) return;
    const items = route.items || [];
    const first = route.scroll || 0;
    for (let slot = 0; slot < LIST_ROWS; slot++) {
      const conv = items[first + slot];
      if (!conv) break;
      const r = listRowRect(slot);
      let pill = null;
      if (sharing) {
        const sent = (route.sent || {})[conv.id];
        pill = { sending: { label: lbl('SENDING…') }, sent: { label: lbl('SENT ✓'), style: 'accent' },
          failed: { label: lbl('RETRY'), style: 'accent' } }[sent] || { label: tr('vr.send', 'SEND'), style: 'fill' };
      } else if (conv.unread_count) {
        pill = { label: conv.unread_count + ' NEW', style: 'fill' };
      } else if (conv.is_request) {
        pill = { label: lbl('REQUEST') };
      }
      const key = sharing ? 'share-to:' + (first + slot) : 'chip:/messages/' + conv.id;
      renderConversationRow(ctx, r, conv, messagePreview(conv.last_message, conv.participant), pill, hover === key);
    }
    renderScrollRail(ctx, route, SCROLL_BTNS, Math.max(0, items.length - LIST_ROWS), hover);
  }

  // New message: people search field over the matching people, MESSAGE on each row.
  function renderPeopleList(ctx, state, hover) {
    const route = state.route;
    const f = state.field || {};
    const typing = f.focused && f.id === 'people';
    drawField(ctx, SEARCH_BAR, typing ? f.text : (route.query || ''), 'Search people by name or @handle', typing, hover === 'people-focus');
    let text = '';
    if (route.status === 'idle') text = 'Type a name to find someone to message';
    else if (route.status === 'loading' && !(route.items || []).length) text = 'Searching…';
    else if (route.status === 'error') text = "Couldn't search people";
    else if (!(route.items || []).length) text = 'No people found';
    if (text) { drawStatus(ctx, text, 620); return; }
    const items = route.items || [];
    const first = route.scroll || 0;
    for (let slot = 0; slot < LIST_ROWS; slot++) {
      const u = items[first + slot];
      if (!u) break;
      const state2 = (route.opening || {})[u.username];
      const pill = state2 === 'opening' ? { label: lbl('OPENING…') }
        : (state2 === 'failed' ? { label: lbl('RETRY'), style: 'accent' } : { label: lbl('MESSAGE'), style: 'fill' });
      const sub = u.bio || ((u.post_count | 0) + ' posts · ' + (u.follower_count | 0) + ' followers');
      renderConversationRow(ctx, listRowRect(slot), { participant: u }, sub, pill, hover === 'new-to:' + (first + slot));
    }
    renderScrollRail(ctx, route, SCROLL_BTNS, Math.max(0, items.length - LIST_ROWS), hover);
  }

  function bubbleText(m) {
    if (m.deleted || m.kind === 'deleted') return lbl('Message deleted');
    if (m.kind === 'reel') return '▶ ' + ((m.post && m.post.title) || lbl('Shared reel'));
    if (m.kind === 'pack') return '▦ ' + ((m.pack && m.pack.title) || lbl('Shared pack'));
    if (m.kind === 'gif') return 'GIF';
    return String(m.text || '') + (m.failed ? '  ⚠ not sent' : '');
  }

  function renderThread(ctx, state, hover) {
    const t = tokens();
    const T = t.hex;
    const route = state.route;
    const det = route.detail;
    const f = state.field || {};
    if (det) {
      const p = det.participant || {};
      const cy = SEARCH_BAR.y + SEARCH_BAR.h / 2;
      drawAvatar(ctx, SEARCH_BAR.x + 48, cy, 48, p);
      const x = SEARCH_BAR.x + 128;
      const note = det.is_request ? 'wants to message you' : (det.state === 'pending' ? 'request sent' : '');
      ctx.fillStyle = T.ink;
      ctx.font = '600 40px ' + t.font.sans;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(truncate(ctx, p.display_name || p.username || '', 640), x, cy - 18);
      ctx.fillStyle = note ? T.accent : T.ink3;
      ctx.font = '600 26px ' + t.font.mono;
      ctx.fillText(truncate(ctx, note ? note.toUpperCase() : '@' + (p.username || ''), 640), x, cy + 26);
      detailButtons(route).forEach((b) => drawButton(ctx, b, b.label, {
        primary: b.primary, disabled: b.disabled, hover: !b.disabled && hover === b.action,
      }));
    }
    if (!renderStatus(ctx, route, 'No messages yet. Say hi!')) {
      const items = route.items || [];
      const first = route.scroll || 0;
      for (let slot = 0; slot < THREAD_ROWS; slot++) {
        const m = items[first + slot];
        if (!m) break;
        const row = threadRowRect(slot);
        ctx.font = '36px ' + t.font.sans;
        const text = truncate(ctx, bubbleText(m), 1240);
        const w = Math.min(row.w, ctx.measureText(text).width + 64);
        const x = m.mine ? row.x + row.w - w : row.x;
        ctx.globalAlpha = m.pending ? 0.6 : 1;
        tile(ctx, { x, y: row.y, w, h: row.h }, 12, m.mine ? T.accent : T.surface2, m.mine ? null : T.rule, 2);
        ctx.fillStyle = m.mine ? T.onAccent : (m.deleted ? T.inkMuted : T.ink);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, x + 32, row.y + row.h / 2 + 2);
        ctx.globalAlpha = 1;
      }
      renderScrollRail(ctx, route, THREAD_SCROLL, Math.max(0, items.length - THREAD_ROWS), hover);
    }
    const canMessage = !!(det && det.can_message);
    if (canMessage) {
      QUICK_REPLIES.forEach((q, i) => drawButton(ctx, quickRect(i), q, {
        hover: hover === 'quick-reply:' + q, size: 32, font: t.font.sans, weight: 600,
      }));
    }
    const typing = f.focused && f.id === 'compose';
    let placeholder = lbl('Message {name}', { name: route.label || '' });
    if (det && !canMessage) placeholder = det.state === 'pending' ? lbl('Waiting for them to accept') : lbl("You can't reply in this chat");
    drawField(ctx, COMPOSE_BAR, typing ? f.text : (route.draft || ''), placeholder, typing, canMessage && hover === 'compose-focus');
    drawButton(ctx, SEND_BTN, tr('vr.send', 'SEND'), {
      primary: canMessage && !!(typing ? f.text : route.draft), disabled: !canMessage,
      hover: canMessage && hover === 'compose-send', size: 36,
    });
  }

  // '+1,000' / '-35'; reserve moves show as (reserved ±n) when available is unchanged.
  function ledgerDelta(e) {
    const sign = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n).toLocaleString(currentLang());
    const a = Number(e.delta_available) || 0;
    const r = Number(e.delta_reserved) || 0;
    if (!a && r) return { text: '(reserved ' + sign(r) + ')', gain: false };
    return { text: sign(a), gain: a > 0 };
  }

  function ledgerLabel(e) {
    return String(e.source || e.type || 'entry').replace(/_/g, ' ').toUpperCase();
  }

  // Caption over value in a dark tile (wallet tool row).
  function statTile(ctx, r, caption, value, valueFont, valueColor) {
    const t = tokens();
    tile(ctx, r, 12, t.hex.surface, t.hex.rule, 2);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = t.hex.ink3;
    ctx.font = '600 22px ' + t.font.mono;
    ctx.fillText(caption, r.x + 24, r.y + 26);
    ctx.fillStyle = valueColor || t.hex.ink;
    ctx.font = valueFont || '600 38px ' + t.font.mono;
    ctx.fillText(truncate(ctx, value, r.w - 48), r.x + 24, r.y + 68);
  }

  // Wallet: balance, stat and reward-progress tiles in the tool row, BUY on the right, ledger rows below.
  function renderWallet(ctx, state, hover) {
    const t = tokens();
    const T = t.hex;
    const route = state.route;
    const w = route.detail;
    const y = SEARCH_BAR.y;
    const h = SEARCH_BAR.h;
    if (w) {
      const bal = { x: 48, y, w: 480, h };
      const balance = (Number(w.available_credits) || 0).toLocaleString(currentLang());
      statTile(ctx, bal, 'AVAILABLE', balance, '52px ' + t.font.display, T.accent);
      ctx.strokeStyle = T.accent;
      shape(ctx, bal, 12);
      ctx.stroke();
      ctx.font = '52px ' + t.font.display;
      const bx = bal.x + 24 + Math.min(ctx.measureText(balance).width, bal.w - 48) + 20;
      ctx.fillStyle = T.ink2;
      ctx.font = '600 26px ' + t.font.mono;
      if (bx + ctx.measureText(lbl('CREDITS')).width < bal.x + bal.w - 20) ctx.fillText(lbl('CREDITS'), bx, y + 74);
      statTile(ctx, { x: 544, y, w: 200, h }, lbl('EARNED'), fmtCount(w.lifetime_earned));
      statTile(ctx, { x: 760, y, w: 200, h }, lbl('SPENT'), fmtCount(w.lifetime_spent));
      const r = state.rewards;
      if (r) {
        const p = { x: 976, y, w: 628, h };
        tile(ctx, p, 12, T.surface, T.rule, 2);
        ctx.textAlign = 'left';
        ctx.fillStyle = T.ink3;
        ctx.font = '600 22px ' + t.font.mono;
        ctx.fillText(truncate(ctx, r.capped ? lbl('REELS · DAILY CAP REACHED') : lbl('REELS · {n}/10 TO NEXT CREDIT', { n: r.progress }), p.w - 48), p.x + 24, y + 26);
        const segW = (p.w - 48 - 9 * 6) / 10;
        for (let i = 0; i < 10; i++) {
          ctx.fillStyle = r.capped || i < r.progress ? T.accent : T.surface3;
          ctx.fillRect(p.x + 24 + i * (segW + 6), y + 56, segW, 24);
        }
      }
    }
    detailButtons(route).forEach((b) => drawButton(ctx, b, b.label, { primary: b.primary, hover: hover === b.action }));
    if (renderStatus(ctx, route, 'No credit activity yet')) return;
    const items = route.items || [];
    const first = route.scroll || 0;
    for (let slot = 0; slot < LIST_ROWS; slot++) {
      const e = items[first + slot];
      if (!e) break;
      const r = listRowRect(slot);
      const delta = ledgerDelta(e);
      const cy = r.y + r.h / 2;
      tile(ctx, r, 12, T.surface, T.ruleStrong, 2);
      ctx.fillStyle = delta.gain ? T.accent : T.ruleStrong;
      ctx.fillRect(r.x, r.y + 14, 6, r.h - 28);
      tile(ctx, { x: r.x + 36, y: cy - 36, w: 72, h: 72 }, 10, T.surface2, T.rule, 2);
      icon(ctx, 'credits', r.x + 72, cy, 44, delta.gain ? T.ink : T.ink2, T.surface2);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = T.ink;
      ctx.font = '600 36px ' + t.font.sans;
      ctx.fillText(truncate(ctx, ledgerLabel(e), r.w - 720), r.x + 136, cy - 20);
      ctx.fillStyle = T.ink3;
      ctx.font = '28px ' + t.font.mono;
      ctx.fillText(String(e.created_at || '').slice(0, 10), r.x + 136, cy + 24);
      ctx.textAlign = 'right';
      ctx.fillStyle = delta.gain ? T.accent : T.ink;
      ctx.font = '600 44px ' + t.font.mono;
      ctx.fillText(delta.text, r.x + r.w - 32, cy - 14);
      ctx.fillStyle = T.inkMuted;
      ctx.font = '600 24px ' + t.font.mono;
      ctx.fillText(lbl('BALANCE {n}', { n: (Number(e.balance_available) || 0).toLocaleString(currentLang()) }), r.x + r.w - 32, cy + 30);
    }
    renderScrollRail(ctx, route, SCROLL_BTNS, Math.max(0, items.length - LIST_ROWS), hover);
  }

  // Sections without a body yet show their icon, a status line and the route.
  function renderSectionBody(ctx, state) {
    const T = tokens().hex;
    const route = state.route || {};
    const cx = MAIN_W / 2;
    const cy = MAIN_H / 2 - 120;
    tile(ctx, { x: cx - 60, y: cy - 60, w: 120, h: 120 }, 16, T.surface2, T.accent, 2);
    icon(ctx, SECTION_ICONS[route.section] || 'logo', cx, cy, 68, T.ink, T.surface2);
    drawStatus(ctx, 'Coming to VR soon', MAIN_H / 2 + 20);
    if (route.path) pathPill(ctx, cx, MAIN_H / 2 + 116, route.path);
  }

  // getImage(url) → a loaded image or null; getImage(url, 'video') → a playing preview video
  // with a frame, or null (the host owns loading, caching and playback).
  function renderMainPanel(ctx, state, hover, getImage) {
    const t = tokens();
    const s = state || {};
    ctx.clearRect(0, 0, MAIN_W, MAIN_H);
    ctx.fillStyle = t.hex.surface;
    ctx.globalAlpha = 0.97;
    ctx.fillRect(0, 0, MAIN_W, MAIN_H);
    ctx.globalAlpha = 1;
    ctx.strokeStyle = t.hex.ruleStrong;
    ctx.lineWidth = 3;
    ctx.strokeRect(1.5, 1.5, MAIN_W - 3, MAIN_H - 3);
    if (s.handoff) {
      renderHeader(ctx, lbl('OPEN IN 2D'), '', hover, 'exit');
      renderHandoffCard(ctx, s.handoff, hover);
      return;
    }
    const route = s.route || {};
    const section = route.section;
    renderHeader(ctx, lbl(SECTION_TITLES[section]) || 'ECHO', route.label || route.arg || '', hover, SECTION_ICONS[section],
      { scan: !!s.canScan, scanning: section === 'scan' });
    if (section === 'scan') { renderScan(ctx, s); return; }
    if (section === 'messages' || section === 'share') { renderConversationList(ctx, s, hover); return; }
    if (section === 'thread') { renderThread(ctx, s, hover); return; }
    if (section === 'newchat') { renderPeopleList(ctx, s, hover); return; }
    if (section === 'wallet') { renderWallet(ctx, s, hover); return; }
    if (!GRID_SECTIONS[section]) { renderSectionBody(ctx, s); return; }
    if (BAR_SECTIONS[section]) renderSearchBar(ctx, route, s.field, hover);
    else if (section === 'profile') renderProfile(ctx, route, hover, getImage);
    else if (section === 'pack') renderDetailRow(ctx, route, hover);
    else renderChips(ctx, route.related, hover);
    renderGrid(ctx, route, hover, getImage);
    if (BAR_SECTIONS[section]) renderSuggestions(ctx, route, s.field, hover);
  }

  function resolveMainHit(state, x, y) {
    if (inRect(CLOSE_BTN, x, y)) return { action: 'close' };
    if (state && state.canScan && !state.handoff && inRect(QR_BTN, x, y)) return { action: 'scan' };
    if (state && state.handoff) {
      const b = HANDOFF_BTNS.find((r) => inRect(r, x, y));
      return b ? { action: b.action } : null;
    }
    const route = state && state.route;
    if (route && (route.section === 'messages' || route.section === 'share' || route.section === 'newchat')) return resolveListHit(route, x, y);
    if (route && route.section === 'thread') return resolveThreadHit(route, x, y);
    if (route && route.section === 'wallet') {
      if (detailButtons(route).some((b) => inRect(b, x, y))) return { action: 'buy' };
      const sb = SCROLL_BTNS.find((r) => inRect(r, x, y));
      return sb ? { action: 'scroll', arg: sb.arg } : null;
    }
    if (!route || !GRID_SECTIONS[route.section]) return null;
    if (BAR_SECTIONS[route.section]) {
      const places = placeChips(route);
      const p = places.findIndex((c, k) => inRect(placeChipRect(route, k), x, y));
      if (p >= 0) return { action: 'chip', arg: places[p].path };
      if (inRect(searchBarRect(route), x, y)) return { action: 'search-focus' };
      // The open dropdown covers the grid: a miss inside it does nothing.
      const S = suggestLayout(route, state.field);
      if (S && inRect(S.box, x, y)) {
        const k = S.rows.findIndex((r) => inRect(r, x, y));
        if (k < 0) return null;
        const row = S.rows[k];
        return row.kind === 'post'
          ? { action: 'play-suggested', arg: row.index, hover: 'suggest:' + k }
          : { action: 'chip', arg: row.path, hover: 'suggest:' + k };
      }
    } else if (route.section === 'profile' || route.section === 'pack') {
      const b = detailButtons(route).find((r) => inRect(r, x, y));
      if (b) return b.disabled ? null : (b.arg === undefined ? { action: b.action } : { action: b.action, arg: b.arg });
      const chip = route.section === 'pack' && (route.related || [])[0];
      if (chip && inRect(chipRect(0), x, y)) return { action: 'chip', arg: chip.path };
      if (route.section === 'profile') {
        const tag = profileLayout(route).tags.find((r) => inRect(r, x, y));
        if (tag) return { action: 'chip', arg: tagPath(tag.tag) };
        const hl = highlightRects(route).find((r) => inRect(r, x, y));
        if (hl) return { action: 'chip', arg: hl.path };
      }
    } else {
      const related = (route.related || []).slice(0, CHIP_MAX);
      const i = related.findIndex((c, k) => inRect(chipRect(k), x, y));
      if (i >= 0) return { action: 'chip', arg: related[i].path };
    }
    const L = gridLayout(route);
    const sb = gridScrollBtns(L).find((r) => inRect(r, x, y));
    if (sb) return { action: 'scroll', arg: sb.arg };
    if (!inRect(L, x, y)) return null;
    const t = gridTiles(route).find(({ r }) => inRect(r, x, y));
    if (t && t.pack) return packTileHit(t.r, t.pack, x, y);
    return t ? tileHit(t.r, route.items[t.i], t.i, x, y) : null;
  }

  function resolveListHit(route, x, y) {
    if (route.section === 'messages') {
      const tab = BOX_TABS.find((b, i) => inRect(boxTabRect(i), x, y));
      if (tab) return { action: 'box', arg: tab.arg };
      if (inRect(NEW_MSG_BTN, x, y)) return { action: 'new-message' };
    }
    if (route.section === 'newchat' && inRect(SEARCH_BAR, x, y)) return { action: 'people-focus' };
    const sb = SCROLL_BTNS.find((r) => inRect(r, x, y));
    if (sb) return { action: 'scroll', arg: sb.arg };
    const items = route.items || [];
    for (let slot = 0; slot < LIST_ROWS; slot++) {
      if (!inRect(listRowRect(slot), x, y)) continue;
      const i = (route.scroll || 0) + slot;
      if (i >= items.length) return null;
      if (route.section === 'newchat') return { action: 'new-to', arg: i };
      return route.section === 'share' ? { action: 'share-to', arg: i } : { action: 'chip', arg: '/messages/' + items[i].id };
    }
    return null;
  }

  function resolveThreadHit(route, x, y) {
    const det = route.detail;
    const b = detailButtons(route).find((r) => inRect(r, x, y));
    if (b) return b.disabled ? null : { action: b.action };
    const sb = THREAD_SCROLL.find((r) => inRect(r, x, y));
    if (sb) return { action: 'scroll', arg: sb.arg };
    if (!det || !det.can_message) return null;
    const q = QUICK_REPLIES.findIndex((label, i) => inRect(quickRect(i), x, y));
    if (q >= 0) return { action: 'quick-reply', arg: QUICK_REPLIES[q] };
    if (inRect(COMPOSE_BAR, x, y)) return { action: 'compose-focus' };
    if (inRect(SEND_BTN, x, y)) return { action: 'compose-send' };
    return null;
  }

  // Laser keyboard (own panel, shown while a field is focused). A strip on top
  // echoes the field, since the keyboard sits over the main panel's field.
  const KB_W = 1280;
  const KB_H = 576;
  const KB_STRIP = 96;
  const KB_GAP = 12;
  const KB_KEY_W = (KB_W - KB_GAP * 11) / 10;
  const KB_KEY_H = (KB_H - KB_STRIP - KB_GAP * 5) / 4;
  const KB_LABELS = { backspace: '⌫', space: 'SPACE', enter: 'ENTER', close: 'HIDE', shift: '⇧' };
  const KB_LAYOUTS = {
    alpha: ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'],
    symbols: ['1234567890', '@#$%&-+()', '!?,.\'":'],
    emoji: ['😀😂😍🥰😎🤔😮😢😡👍', '👏🙏🔥💯🎉💜👀🙌😅', '🤩😴🤯🥳💀🌍✨'],
  };

  // Keys for the field's layout; letters show upper case while shift is on.
  function keyboardRects(field) {
    const f = field || {};
    const layout = KB_LAYOUTS[f.layout] ? f.layout : 'alpha';
    const rows = KB_LAYOUTS[layout].map((r) => Array.from(r));
    const out = [];
    const unit = KB_KEY_W + KB_GAP;
    const rowY = (r) => KB_STRIP + KB_GAP + r * (KB_KEY_H + KB_GAP);
    const key = (id, label, x, row, w) => out.push({ id, label, x, y: rowY(row), w, h: KB_KEY_H });
    rows[0].forEach((c, i) => key(c, c, KB_GAP + i * unit, 0, KB_KEY_W));
    rows[1].forEach((c, i) => key(c, c, KB_GAP + unit / 2 + i * unit, 1, KB_KEY_W));
    key('shift', KB_LABELS.shift, KB_GAP, 2, 1.5 * unit - KB_GAP);
    rows[2].forEach((c, i) => key(c, c, KB_GAP + 1.5 * unit + i * unit, 2, KB_KEY_W));
    const bsX = KB_GAP + 1.5 * unit + rows[2].length * unit;
    key('backspace', KB_LABELS.backspace, bsX, 2, KB_W - KB_GAP - bsX);
    const symbolsKey = layout === 'symbols' ? ['layout:alpha', 'ABC'] : ['layout:symbols', '?123'];
    const emojiKey = layout === 'emoji' ? ['layout:alpha', 'ABC'] : ['layout:emoji', '☺'];
    let x = KB_GAP;
    [['close', KB_LABELS.close, 1.5], [symbolsKey[0], symbolsKey[1], 1.5], [emojiKey[0], emojiKey[1], 1.5],
      ['space', KB_LABELS.space, 3.5]].forEach(([id, label, u]) => { key(id, label, x, 3, u * unit - KB_GAP); x += u * unit; });
    key('enter', KB_LABELS.enter, x, 3, KB_W - KB_GAP - x);
    if (layout === 'alpha') out.forEach((k) => { if (k.id.length === 1) k.label = f.shift ? k.id.toUpperCase() : k.id; });
    return out;
  }

  function kbBase(ctx, x, y, w, h) {
    ctx.fillStyle = tokens().hex.surface;
    ctx.globalAlpha = 0.97;
    ctx.fillRect(x, y, w, h);
    ctx.globalAlpha = 1;
  }

  // Dock-style keys: letters in sans, function keys quieter in mono caps, ENTER in accent.
  function renderKeyboard(ctx, hover, field) {
    const t = tokens();
    const shift = !!(field && field.shift);
    const emoji = !!(field && field.layout === 'emoji');
    ctx.clearRect(0, 0, KB_W, KB_H);
    kbBase(ctx, 0, 0, KB_W, KB_H);
    ctx.strokeStyle = t.hex.accent;
    ctx.lineWidth = 2;
    ctx.strokeRect(1, 1, KB_W - 2, KB_H - 2);
    renderKeyboardField(ctx, field);
    keyboardRects(field).forEach((k) => {
      const fn = k.id in KB_LABELS || k.id.indexOf('layout:') === 0;
      let size = emoji ? 44 : 48;
      if (fn) size = Array.from(k.label).length > 1 ? 28 : 40;
      drawButton(ctx, k, k.label, {
        primary: k.id === 'enter', active: k.id === 'shift' && shift, quiet: fn,
        hover: hover === 'key:' + k.id, size, font: fn ? t.font.mono : t.font.sans, weight: 600,
      });
    });
  }

  // Repaints just the strip, inside the border and above the keys: all a
  // keystroke changes on a keyboard renderKeyboard already drew.
  function renderKeyboardField(ctx, field) {
    const h = KB_STRIP + KB_GAP / 2 - 2;
    ctx.clearRect(2, 2, KB_W - 4, h);
    kbBase(ctx, 2, 2, KB_W - 4, h);
    drawField(ctx, { x: KB_GAP, y: KB_GAP, w: KB_W - KB_GAP * 2, h: KB_STRIP - KB_GAP },
      field && field.text, '', true, false, 28);
  }

  function resolveKeyboardHit(x, y, field) {
    const k = keyboardRects(field).find((r) => inRect(r, x, y));
    return k ? { action: 'key', arg: k.id } : null;
  }

  // Hover key for a hit, matching the hover argument the renderers take.
  // A hit may name its own (tile pills share the 'chip' action).
  function hoverKey(hit) {
    if (!hit) return '';
    if (hit.hover) return hit.hover;
    if (hit.action === 'nav') return hit.arg;
    return hit.arg === undefined ? hit.action : hit.action + ':' + hit.arg;
  }

  return {
    MAIN_W,
    MAIN_H,
    NAV_W,
    NAV_H,
    NAV_ITEMS,
    navRects,
    navRadiusPx,
    themeSwitchRect,
    langSwitchRect,
    wrapLines,
    renderNavBar,
    resolveNavHit,
    REWARD_W,
    REWARD_H,
    renderRewardPopup,
    formatCredits,
    GRID_COLS,
    GRID_ROWS,
    KB_W,
    KB_H,
    renderMainPanel,
    SCAN_BOX,
    SCAN_BODY,
    QR_BTN,
    CLOSE_BTN,
    resolveMainHit,
    gridLayout,
    gridTiles,
    gridMaxScroll,
    SCROLL_STEP,
    detailButtons,
    thumbUrl,
    keyboardRects,
    renderKeyboard,
    renderKeyboardField,
    LIST_ROWS,
    listRowRect,
    threadRowRect,
    quickRect,
    COMPOSE_BAR,
    SEND_BTN,
    QUICK_REPLIES,
    resolveKeyboardHit,
    hoverKey,
  };
});
