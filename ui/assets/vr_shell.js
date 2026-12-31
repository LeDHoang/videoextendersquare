/**
 * ECHO VR Shell — router and state for browsing the site inside one XR
 * session. Pure logic (no THREE, no canvas): webxr_vr.js renders
 * getRenderState() with VRShellCanvas and feeds hits back via handleHit().
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.VRShell = factory();
  }
})(typeof window !== 'undefined' ? window : this, function () {
  'use strict';

  // Routes that need the 2D site (forms, uploads, payments, auth). Matched on the pathname.
  const HANDOFF = [
    /^\/(login|signup|verify-email|forgot-password|reset-password)$/,
    /^\/(upload|image|video)$/,
    /^\/settings(\/|$)/,
    /^\/packs\/new$/,
    /^\/packs\/[^/]+\/edit$/,
    /^\/(support|moderation|terms|privacy|rules)$/,
  ];

  // Nav tab each section highlights.
  const SECTION_TAB = {
    explore: 'explore', search: 'explore', tag: 'explore', location: 'explore',
    profile: 'profile', pack: 'explore', messages: 'messages', thread: 'messages', share: 'messages', newchat: 'messages',
    wallet: 'wallet', rewards: 'wallet',
  };

  // Sections that need a signed-in viewer; signed out they show the sign-in handoff.
  const NEEDS_USER = { messages: 1, thread: 1, share: 1, newchat: 1, wallet: 1 };

  function decode(s) {
    try { return decodeURIComponent(s); } catch (e) { return s; }
  }

  // One query value ('+' read as a space), or '' when the query lacks it.
  function queryValue(query, key) {
    const m = new RegExp('(?:^|&)' + key + '=([^&]*)').exec(query);
    return m ? decode(m[1].replace(/\+/g, ' ')) : '';
  }

  // What a /reels/<post id> link plays: that reel, then the creator, tag or place
  // feed the link names, ranked and filtered as the 2D page does; with none named,
  // that reel alone.
  function reelLinkFeed(route) {
    const qi = route.path.indexOf('?');
    const query = qi >= 0 ? route.path.slice(qi + 1) : '';
    const feed = { videoData: [{ post_id: route.arg }], startIndex: 0, label: '' };
    const key = ['author', 'tag', 'location'].find((name) => queryValue(query, name));
    if (!key) return feed;
    const value = queryValue(query, key);
    const params = { [key]: value, sort: queryValue(query, 'sort') || (key === 'author' ? 'newest' : 'trending') };
    const codec = queryValue(query, 'codec') || (key === 'author' ? 'all' : '');
    if (codec) params.codec = codec;
    feed.params = params;
    // A place key is "city--country"; the flash shows the city.
    feed.label = key === 'author' ? '@' + value : key === 'tag' ? '#' + value : value.split('--')[0].replace(/-/g, ' ');
    return feed;
  }

  // path → { path, section, arg }. section 'reels' means "close the shell";
  // 'handoff' means the route is only usable on the 2D site.
  function parseRoute(path) {
    const raw = String(path || '');
    const qi = raw.indexOf('?');
    const pathname = (qi >= 0 ? raw.slice(0, qi) : raw).replace(/\/+$/, '') || '/';
    const query = qi >= 0 ? raw.slice(qi + 1) : '';
    const out = (section, arg) => ({ path: raw, section, arg: arg || '' });
    if (!raw.startsWith('/') || raw.startsWith('//')) return out('handoff');
    if (HANDOFF.some((re) => re.test(pathname))) return out('handoff');
    if (pathname === '/' || pathname === '/reels') return out('reels');
    let m;
    // /reels/<post id> is a reel's own address: the feed, with its post id.
    if ((m = /^\/reels\/([^/]+)$/.exec(pathname)) && m[1] !== 'immersive-preview') return out('reels', decode(m[1]));
    if (pathname === '/explore') {
      const q = /(?:^|&)q=([^&]*)/.exec(query);
      return q && q[1] ? out('search', decode(q[1].replace(/\+/g, ' '))) : out('explore');
    }
    if ((m = /^\/explore\/tag\/([^/]+)$/.exec(pathname))) return out('tag', decode(m[1]));
    if ((m = /^\/explore\/location\/([^/]+)$/.exec(pathname))) return out('location', decode(m[1]));
    if ((m = /^\/profile\/([^/]+)$/.exec(pathname))) return out('profile', decode(m[1]));
    if ((m = /^\/packs\/([^/]+)$/.exec(pathname))) return out('pack', decode(m[1]));
    if (pathname === '/messages') return out('messages');
    if (pathname === '/messages/new') return out('newchat');
    if ((m = /^\/messages\/([^/]+)$/.exec(pathname))) return out('thread', decode(m[1]));
    if (pathname === '/wallet') return out('wallet');
    return out('handoff');
  }

  // Grid geometry shared with VRShellCanvas (tiles per row, rows on screen;
  // the profile grid is narrower, beside its hero column).
  const GRID_COLS = 4;
  const GRID_ROWS = 2;
  const PROFILE_COLS = 3;
  // List sections (inbox, share sheet) and the thread scroll one row at a time.
  const LIST_ROWS = 6;
  const THREAD_ROWS = 6;
  const PAGE = {
    messages: [1, LIST_ROWS], share: [1, LIST_ROWS], newchat: [1, LIST_ROWS], thread: [1, THREAD_ROWS], wallet: [1, LIST_ROWS],
    profile: [PROFILE_COLS, GRID_ROWS],
  };

  // Tile-grid sections (VRShellCanvas GRID_SECTIONS).
  const GRID_SECTIONS = { explore: 1, search: 1, tag: 1, location: 1, profile: 1, pack: 1 };

  // /api/reels grids load this many tiles; scrolling near the end fetches the next page.
  const REEL_PAGE = 24;

  function maxScroll(route) {
    const page = PAGE[route.section] || [GRID_COLS, GRID_ROWS];
    return Math.max(0, Math.ceil((route.items || []).length / page[0]) - page[1]);
  }

  // Laser/mouse drag on the main panel: canvas px of drag become whole scroll
  // steps (dragging up scrolls down), or fractions of one while `whole()` is
  // false (masonry grids follow the ray px for px). Under `threshold` px it
  // stays a click; begin() can widen that for one press. A release mid-motion keeps
  // scrolling with the last velocity, decaying.
  function createDragScroll(opts) {
    const o = opts || {};
    const step = o.step || 140;
    const threshold = o.threshold || 12;
    const friction = o.friction || 0.004; // velocity lost per ms
    let start = null, last = null, acc = 0, vel = 0, moved = false, flingT = 0, slop = threshold;
    function take(d) {
      if (o.whole && !o.whole()) { acc = 0; return d / step; }
      acc += d;
      const n = acc > 0 ? Math.floor(acc / step) : Math.ceil(acc / step);
      acc -= n * step;
      return n;
    }
    return {
      begin(y, t, room) { start = y; last = { y, t }; acc = 0; vel = 0; moved = false; slop = room || threshold; },
      active() { return start !== null; },
      moved() { return moved; },
      move(y, t) {
        if (start === null) return 0;
        if (!moved && Math.abs(y - start) < slop) return 0;
        moved = true;
        const dy = last.y - y;
        vel = 0.7 * vel + 0.3 * (dy / Math.max(1, t - last.t));
        last = { y, t };
        return take(dy);
      },
      // true when the gesture was a drag (the caller skips the click).
      end(t) {
        if (start === null) return moved;
        start = null;
        if (!moved || t - last.t > 100) vel = 0;
        flingT = t;
        return moved;
      },
      tick(t) {
        if (start !== null || !vel) return 0;
        const dt = Math.max(0, t - flingT);
        flingT = t;
        const n = take(vel * dt);
        vel *= Math.max(0, 1 - friction * dt);
        if (Math.abs(vel) < 0.05) { vel = 0; acc = 0; }
        return n;
      },
      stop() { start = null; vel = 0; acc = 0; moved = false; },
    };
  }

  // Thumbstick Y as scroll steps per frame: speed grows with deflection past
  // the deadzone (squared, for fine control near rest), easing in and out
  // over `ease` ms. A frame gap over 100 ms (panel closed) drops old speed.
  function createStickScroll(opts) {
    const o = opts || {};
    const step = o.step || 140;
    const maxSpeed = o.maxSpeed || 2; // canvas px per ms at full deflection
    const deadzone = o.deadzone || 0.15;
    const ease = o.ease || 80;
    let vel = 0, lastT = null;
    return {
      update(y, t) {
        const dt = lastT === null || t - lastT > 100 ? 0 : Math.max(0, t - lastT);
        lastT = t;
        if (!dt) vel = 0;
        const a = Math.abs(y);
        const k = a > deadzone ? Math.min(1, (a - deadzone) / (1 - deadzone)) : 0;
        const target = Math.sign(y) * k * k * maxSpeed;
        vel += (target - vel) * (1 - Math.exp(-dt / ease));
        if (!target && Math.abs(vel) < 0.02) vel = 0;
        return (vel * dt) / step;
      },
      stop() { vel = 0; },
    };
  }

  function enc(s) { return encodeURIComponent(s); }
  function conversations(r) { return Array.isArray(r.conversations) ? r.conversations : []; }
  // 8-64 chars, as the messaging API requires; it dedupes retries of one send.
  function clientId() {
    return 'vr' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }
  function chips(rows, base) {
    return (Array.isArray(rows) ? rows : []).filter((r) => r && r.slug)
      .map((r) => ({ label: String(r.name || r.slug), path: base + enc(r.slug) }));
  }

  // Data source for each grid section: request path + query, and how to read the reply.
  function sourceFor(route) {
    switch (route.section) {
      // Explore and search carry the public Reel Packs, each with its grid slot, as 2D Explore does.
      case 'explore': return { path: '/api/reels', query: { sort: 'for_you', limit: REEL_PAGE, packs: true }, paged: true };
      // Search: matching reels, plus up to two matching places as chips beside the field.
      case 'search': return {
        path: '/api/reels', query: { search: route.arg, sort: 'for_you', limit: REEL_PAGE, packs: true }, paged: true,
        places: { path: '/api/reels/locations', query: { q: route.arg, limit: 2 } },
        related: (r, pl) => chips(pl && pl.locations, '/explore/location/'),
      };
      case 'tag': return {
        path: '/api/reels/tags/' + enc(route.arg), query: { limit: REEL_PAGE }, paged: true,
        related: (r) => chips(r.related_tags, '/explore/tag/'),
        label: () => '#' + route.arg,
      };
      case 'location': return {
        path: '/api/reels/locations/' + enc(route.arg), query: { limit: REEL_PAGE }, paged: true,
        related: (r) => chips(r.related_locations, '/explore/location/'),
        label: (r) => (r.location && r.location.name) || route.arg,
      };
      // Profile: the author's reels in player shape, the user card for the hero
      // column, and their packs for the highlights strip.
      case 'profile': return {
        path: '/api/reels', query: { author: route.arg, sort: 'newest', limit: REEL_PAGE }, paged: true,
        detail: '/api/users/' + enc(route.arg),
        highlights: '/api/users/' + enc(route.arg) + '/packs',
        detailOf: (r, det) => (det && det.user) || null,
        label: () => '@' + route.arg,
      };
      // Pack: the detail reply carries the items; unavailable members are skipped.
      case 'pack': return {
        path: '/api/packs/' + enc(route.arg), query: {},
        items: (r) => ((r.pack && r.pack.items) || []).filter((i) => i && i.available && i.post).map((i) => i.post),
        detailOf: (r) => r.pack || null,
        related: (r) => {
          const c = r.pack && r.pack.creator;
          return c && c.username ? [{ label: '@' + c.username, path: '/profile/' + enc(c.username) }] : [];
        },
        label: (r) => (r.pack && r.pack.title) || '',
      };
      // Inbox: one conversation per row; route.box picks inbox or requests.
      case 'messages': return {
        path: '/api/messages/conversations', query: { box: route.box || 'inbox' },
        items: conversations,
      };
      // Thread: oldest first. mine = not sent by the other participant.
      case 'thread': return {
        path: '/api/messages/conversations/' + enc(route.arg) + '/messages', query: {},
        items: (r) => {
          const other = (r.conversation && r.conversation.participant) || {};
          return (Array.isArray(r.messages) ? r.messages : []).map((m) => Object.assign({ mine: m.sender_id !== other.id }, m));
        },
        detailOf: (r) => r.conversation || null,
        label: (r) => {
          const p = r.conversation && r.conversation.participant;
          return p && p.username ? '@' + p.username : '';
        },
      };
      // Share sheet: inbox conversations that can take a message.
      case 'share': return {
        path: '/api/messages/conversations', query: { box: 'inbox' },
        items: (r) => conversations(r).filter((c) => c && c.can_message && c.participant),
        label: () => route.share.title || '',
      };
      // Wallet: newest ledger entries first; the balance card rides along as the detail.
      case 'wallet': return {
        path: '/api/billing/transactions', query: { limit: 50 },
        detail: '/api/billing/wallet',
        items: (r) => (Array.isArray(r.transactions) ? r.transactions : []),
        detailOf: (r, det) => det || null,
      };
      default: return null;
    }
  }

  // deps (all optional): exitAndNavigate(path), getUser(), request(path, query) → Promise<json>,
  // send(method, path, body?) → Promise<json>, playFeed({ videoData, startIndex, label }),
  // getScene() → 'reels' | 'earth', setScene(scene, wasOpen), earthAvailable() → bool,
  // scanner: { available() → bool, start({ onLink, onOther }) → Promise, stop(), frame() → camera video or null }
  // (the headset camera QR scan, VRQrScan).
  function create(deps) {
    const d = deps || {};
    let stack = [];
    let handoff = null;
    // The focused text field: 'search', 'compose' (the open thread) or 'people' (new message). focused shows the keyboard;
    // layout is the keyboard page (alpha | symbols | emoji); shift capitalises the next letter.
    let field = { id: 'search', text: '', focused: false, layout: 'alpha', shift: false };
    // Search dropdown: { users, locations, tags } for the focused search field's text, or null.
    let suggest = null;
    let unread = { total: 0, inbox: 0, requests: 0 };
    // Last reel-reward claim reply: { progress, remaining, capped } for the wallet's progress line.
    let rewards = null;
    // Spendable credit balance for the nav's CREDITS tile; null until known (or signed out).
    let credits = null;
    let version = 0;
    // Version of the last change beyond the focused field's text, layout or
    // shift: the main and nav panels repaint on this, not on every keystroke.
    let contentVersion = 0;
    const listeners = [];
    // The 'scan' route whose camera is on; the camera runs only while it is on top.
    let scanning = null;

    function dirty(fieldOnly) {
      syncScan();
      version += 1;
      if (!fieldOnly) contentVersion = version;
      listeners.forEach((fn) => { try { fn(version); } catch (e) {} });
    }

    function top() { return stack.length ? stack[stack.length - 1] : null; }
    function user() { return d.getUser ? d.getUser() : null; }
    function onStack(route) { return stack.indexOf(route) >= 0; }

    function close() {
      stack = [];
      handoff = null;
      field.focused = false;
      dirty();
    }

    function showHandoff(path, title, message) {
      handoff = {
        path,
        title: title || 'FINISH ON 2D',
        message: message || 'This page needs the 2D site. Exit VR to continue.',
      };
      dirty();
    }

    function open(path, opts) {
      const route = parseRoute(path);
      if (route.section === 'reels') {
        // A reel's own address plays that reel (and the feed it names); the player loads it by post id.
        if (route.arg && d.playFeed) d.playFeed(reelLinkFeed(route));
        close();
        return route;
      }
      if (route.section === 'handoff') {
        const o = opts || {};
        showHandoff(route.path, o.title, o.message);
        return route;
      }
      return push(route);
    }

    function push(route) {
      if (NEEDS_USER[route.section] && !user()) {
        showHandoff('/login', 'SIGN IN ON 2D', route.section === 'wallet'
          ? 'Sign in on the 2D site to see your credits.' : 'Sign in on the 2D site to use messages.');
        return route;
      }
      handoff = null;
      field.focused = false;
      const cur = top();
      if (!cur || cur.path !== route.path) { stack.push(route); load(route); }
      // New message opens with the keyboard up on the people search.
      if (route.section === 'newchat' && top() === route) focusField(true, 'people');
      dirty();
      return route;
    }

    function scanAvailable() { return !!(d.scanner && d.scanner.available()); }

    function syncScan() {
      if (!scanning || top() === scanning) return;
      scanning = null;
      try { d.scanner.stop(); } catch (e) {}
    }

    // SCAN QR: a viewfinder route over whatever is open; a reel code plays
    // the reel, a pack code opens the pack.
    function startScan() {
      if (!scanAvailable()) return false;
      const cur = top();
      if (cur && cur.section === 'scan') {
        if (cur.scan.status !== 'error') return true;
        stack.pop();
      }
      const route = push({ path: 'scan:', section: 'scan', arg: '', scan: { status: 'starting', note: '', error: '' } });
      scanning = route;
      const live = () => scanning === route;
      // Started now, not a tick later: a close in between must find the camera to stop.
      let started;
      try {
        // No repaint per camera frame here: the panel redraws the viewfinder
        // on its own clock while scanFrame is set.
        started = Promise.resolve(d.scanner.start({
          onLink(link) { if (live()) openScanned(route, link); },
          onOther() {
            if (!live() || route.scan.status === 'checking') return;
            route.scan.note = 'NOT AN ECHO QR';
            dirty();
          },
        }));
      } catch (e) {
        started = Promise.reject(e);
      }
      started.then((ok) => {
        if (!live() || ok === false) return;
        route.scan.status = 'scanning';
        dirty();
      }, (err) => {
        if (!live()) return;
        scanning = null;
        try { d.scanner.stop(); } catch (e) {}
        route.scan.status = 'error';
        route.scan.error = (err && err.code) || 'failed';
        dirty();
      });
      return true;
    }

    function openScanned(route, link) {
      if (route.scan.status === 'checking') return;
      if (link.kind === 'pack') {
        stack.splice(stack.indexOf(route), 1);
        open('/packs/' + enc(link.id));
        return;
      }
      route.scan.status = 'checking';
      route.scan.note = '';
      dirty();
      // Ask first: the feed path would play a bare id it cannot load as is.
      Promise.resolve().then(() => d.request('/api/posts/' + enc(link.id), {})).then((r) => {
        const post = r && r.post;
        if (!post || (post.status && post.status !== 'published')) throw new Error('unavailable');
        if (scanning !== route) return;
        if (d.playFeed) d.playFeed({ videoData: [Object.assign({}, post, { post_id: link.id })], startIndex: 0, label: 'SCANNED' });
        close();
      }).catch(() => {
        if (scanning !== route) return;
        route.scan.status = 'scanning';
        route.scan.note = 'THIS REEL IS NOT AVAILABLE';
        dirty();
      });
    }

    // Share sheet for a reel or pack: { kind: 'reel'|'pack', target_id, title }.
    function share(opts) {
      const o = opts || {};
      if ((o.kind !== 'reel' && o.kind !== 'pack') || !o.target_id) return null;
      const share = { kind: o.kind, target_id: String(o.target_id), title: String(o.title || '') };
      return push({ path: 'share:' + o.kind + ':' + share.target_id, section: 'share', arg: '', share, sent: {} });
    }

    // Nav badge and inbox tab counts.
    function refreshUnread() {
      if (!d.request || !user()) return;
      Promise.resolve().then(() => d.request('/api/messages/unread-count', {})).then((r) => {
        const next = { total: (r && r.unread_count) | 0, inbox: (r && r.inbox) | 0, requests: (r && r.requests) | 0 };
        if (next.total === unread.total && next.inbox === unread.inbox && next.requests === unread.requests) return;
        unread = next;
        dirty();
      }, () => {});
    }

    function setCredits(wallet) {
      if (!wallet || typeof wallet.available_credits !== 'number') return false;
      if (wallet.available_credits === credits) return false;
      credits = wallet.available_credits;
      return true;
    }

    // Nav CREDITS tile balance.
    function refreshCredits() {
      if (!d.request || !user()) return;
      Promise.resolve().then(() => d.request('/api/billing/wallet', {})).then((r) => {
        if (setCredits(r)) dirty();
      }, () => {});
    }

    // Reel-reward claim reply from the player. An awarded credit reloads an open wallet.
    function noteReward(result) {
      if (!result) return;
      rewards = { progress: result.progress | 0, remaining: result.remaining | 0, capped: !!result.daily_cap_reached };
      setCredits(result.wallet);
      const route = top();
      if (result.credit_awarded && route && route.section === 'wallet') load(route);
      dirty();
    }

    // Today's progress for a wallet opened before any claim this session.
    function refreshRewards() {
      if (!d.request) return;
      Promise.resolve().then(() => d.request('/api/rewards/reels/status', {})).then((r) => {
        if (r && r.enabled) noteReward(r);
      }, () => {});
    }

    // Fills route.items/related/status; a reply for a route no longer on the stack is dropped.
    function load(route) {
      if (route.section === 'newchat') { findPeople(route, route.query || ''); return; }
      if (route.section === 'wallet') refreshRewards();
      const src = sourceFor(route);
      if (!src) return;
      route.items = [];
      route.related = [];
      route.scroll = 0;
      route.cursor = null;
      route.detail = null;
      route.highlights = [];
      route.packs = [];
      route.label = src.label ? src.label({}) : '';
      if (!d.request) { route.status = 'error'; return; }
      route.status = 'loading';
      Promise.resolve().then(() => Promise.all([
        d.request(src.path, src.query),
        src.detail ? d.request(src.detail, {}) : null,
        // Highlights are extra: a failed fetch leaves the strip empty, not the page.
        src.highlights ? Promise.resolve().then(() => d.request(src.highlights, {})).catch(() => null) : null,
        // So are place matches: a failed fetch leaves the search without chips.
        src.places ? Promise.resolve().then(() => d.request(src.places.path, src.places.query)).catch(() => null) : null,
      ])).then(([res, det, hl, pl]) => {
        if (stack.indexOf(route) < 0) return;
        const r = res || {};
        route.items = src.items ? src.items(r) : (Array.isArray(r.videos) ? r.videos : []);
        route.cursor = (src.paged && r.next_cursor) || null;
        route.packs = Array.isArray(r.packs) ? r.packs : [];
        route.detail = src.detailOf ? src.detailOf(r, det) : null;
        if (route.section === 'wallet') setCredits(route.detail);
        route.highlights = ((hl && hl.items) || []).filter((p) => p.status === 'published');
        route.related = src.related ? src.related(r, pl) : [];
        if (src.label) route.label = src.label(r);
        route.status = 'ready';
        if (route.section === 'thread') {
          // Newest at the bottom; opening the thread marks it read.
          route.scroll = maxScroll(route);
          if (d.send && route.items.length) {
            Promise.resolve().then(() => d.send('POST', src.path.replace(/messages$/, 'read'), {}))
              .then(refreshUnread, () => {});
          }
        } else if (route.section === 'messages') {
          refreshUnread();
        }
        dirty();
      }, () => {
        if (stack.indexOf(route) < 0) return;
        route.status = 'error';
        dirty();
      });
    }

    // Masonry grids (deps.gridMaxScroll gives their limit) scroll smoothly, by
    // fractions of a canvas step; other routes by whole rows.
    function smoothScroll() {
      const route = top();
      return !!(!handoff && route && d.gridMaxScroll && GRID_SECTIONS[route.section]);
    }

    // delta in rows; clamped so the last row stays on screen. Tile grids scroll
    // in the canvas's masonry steps when deps.gridMaxScroll gives their limit,
    // and fetch the next page about a screen (6 steps) before the end.
    function scroll(delta) {
      const route = top();
      if (handoff || !route || !route.items) return false;
      const masonry = smoothScroll();
      const max = masonry ? d.gridMaxScroll(route) : maxScroll(route);
      const next = Math.max(0, Math.min(max, (route.scroll || 0) + (masonry ? (Number(delta) || 0) : (delta | 0))));
      if (next === route.scroll) return false;
      route.scroll = next;
      if (next >= max - (masonry ? 6 : 1)) loadMore(route);
      // Only the offset changed: no content change, so the host repaints just the main panel.
      dirty(true);
      return true;
    }

    // Next /api/reels page onto the grid; a reply for a route no longer on the stack is dropped.
    function loadMore(route) {
      const src = route.cursor && !route.loadingMore && d.request ? sourceFor(route) : null;
      if (!src || !src.paged) return;
      const cursor = route.cursor;
      route.loadingMore = true;
      Promise.resolve().then(() => d.request(src.path, Object.assign({}, src.query, { cursor }))).then((r) => {
        route.loadingMore = false;
        if (stack.indexOf(route) < 0 || route.cursor !== cursor) return;
        const seen = new Set(route.items.map((v) => v.path));
        route.items = route.items.concat(((r && r.videos) || []).filter((v) => v && !seen.has(v.path)));
        const known = new Set(route.packs.map((p) => p.id));
        route.packs = route.packs.concat(((r && r.packs) || []).filter((p) => p && !known.has(p.id)));
        route.cursor = (r && r.next_cursor) || null;
        dirty();
      }, () => { route.loadingMore = false; });
    }

    // New message: people matching the typed name, as the 2D NEW MESSAGE search lists them
    // (real accounts other than you). A reply for an older query is dropped.
    function findPeople(route, q) {
      route.query = q;
      route.scroll = 0;
      route.opening = route.opening || {};
      if (!q.trim() || !d.request) { route.items = []; route.status = 'idle'; return; }
      route.status = 'loading';
      Promise.resolve().then(() => d.request('/api/search/suggestions', { q: q.trim(), limit: 8 })).then((r) => {
        if (!onStack(route) || route.query !== q) return;
        route.items = ((r && r.users) || []).filter((u) => u && !u.is_me && u.account_type === 'real');
        route.status = 'ready';
        dirty();
      }, () => {
        if (!onStack(route) || route.query !== q) return;
        route.items = [];
        route.status = 'error';
        dirty();
      });
    }

    // Opens (or creates) the chat with one person from the new-message list, in its place.
    function startChat(index) {
      const route = top();
      const person = route && route.section === 'newchat' && route.items && route.items[index];
      if (!person || !d.send || route.opening[person.username] === 'opening') return false;
      route.opening = Object.assign({}, route.opening, { [person.username]: 'opening' });
      dirty();
      Promise.resolve().then(() => d.send('POST', '/api/messages/conversations', { username: person.username }))
        .then((res) => {
          const id = res && res.conversation && res.conversation.id;
          if (!id) throw new Error('no conversation');
          if (top() !== route) return;
          focusField(false);
          stack.pop();
          open('/messages/' + enc(id));
        }).catch(() => {
          route.opening = Object.assign({}, route.opening, { [person.username]: 'failed' });
          if (onStack(route)) dirty();
        });
      return true;
    }

    // Search dropdown: people, places, tags and posts for the typed text, as the 2D header lists
    // them (an empty field gets the trending ones). A reply for older text is dropped.
    function findSuggestions() {
      const q = field.text.trim();
      if (!d.request) return;
      Promise.resolve().then(() => d.request('/api/search/suggestions', { q, limit: 6 })).then((r) => {
        if (!field.focused || field.id !== 'search' || field.text.trim() !== q) return;
        suggest = { users: (r && r.users) || [], locations: (r && r.locations) || [], tags: (r && r.tags) || [], posts: (r && r.posts) || [] };
        dirty();
      }, () => {});
    }

    // The search field starts from the search text, or the open tag or place.
    function barText(route) {
      if (!route) return '';
      if (route.section === 'search') return route.arg;
      return route.section === 'tag' || route.section === 'location' ? route.label || '' : '';
    }

    // id: 'search' (default), 'compose' or 'people'. Compose keeps an unsent draft on the thread route.
    function focusField(focused, id) {
      const route = top();
      if (focused && !field.focused) {
        field.id = id === 'compose' || id === 'people' ? id : 'search';
        field.layout = 'alpha';
        field.shift = false;
        if (field.id === 'compose') field.text = (route && route.draft) || '';
        else if (field.id === 'people') field.text = (route && route.query) || '';
        else field.text = barText(route);
        suggest = null;
      }
      if (!focused && field.focused && field.id === 'compose' && route && route.section === 'thread') {
        route.draft = field.text;
      }
      field.focused = !!focused;
      if (field.focused && field.id === 'search') findSuggestions();
      dirty();
    }

    const LAYOUT_KEYS = { 'layout:alpha': 'alpha', 'layout:symbols': 'symbols', 'layout:emoji': 'emoji' };
    const FIELD_MAX = { search: 80, compose: 500, people: 40 };

    // key: one character (or emoji), 'backspace' | 'space' | 'enter' | 'close' | 'shift', or 'layout:<name>'.
    function type(key) {
      if (!field.focused) return false;
      if (key === 'close') { focusField(false); return true; }
      if (LAYOUT_KEYS[key]) { field.layout = LAYOUT_KEYS[key]; dirty(true); return true; }
      if (key === 'shift') { field.shift = !field.shift; dirty(true); return true; }
      if (key === 'enter') {
        const q = field.text.trim();
        if (field.id === 'compose') {
          // Chat stays open for the next message.
          if (q && sendText(q)) field.text = '';
          dirty();
          return true;
        }
        if (field.id === 'people') { focusField(false); return true; }
        field.focused = false;
        const route = top();
        const picked = route && (route.section === 'tag' || route.section === 'location');
        // On a tag or place page, an erased field drops the pick back to explore; untouched text stays put.
        if (picked && !q) { stack.pop(); open('/explore'); return true; }
        if (q && !(picked && q === barText(route))) open('/explore?q=' + enc(q)); else dirty();
        return true;
      }
      let add = '';
      if (key === 'backspace') field.text = Array.from(field.text).slice(0, -1).join('');
      else if (key === 'space') add = ' ';
      else if (typeof key === 'string' && Array.from(key).length === 1) add = field.shift ? key.toUpperCase() : key;
      else return false;
      if (add) {
        if (Array.from(field.text).length >= FIELD_MAX[field.id]) return true;
        field.text += add;
        if (key !== 'space') field.shift = false;
      }
      // People search runs on every keystroke; laser typing is slow enough not to need a debounce.
      const route = top();
      if (field.id === 'people' && route && route.section === 'newchat') { findPeople(route, field.text); dirty(); return true; }
      if (field.id === 'search') findSuggestions();
      dirty(true);
      return true;
    }

    function openThread() {
      const route = top();
      return route && route.section === 'thread' && route.status === 'ready' ? route : null;
    }

    // Optimistic bubble; the server reply replaces it, a failure marks it.
    function sendText(text) {
      const route = openThread();
      const det = route && route.detail;
      if (!det || !det.can_message || !d.send) return false;
      const id = clientId();
      const msg = { id: 'local-' + id, kind: 'text', text, mine: true, pending: true };
      route.items = route.items.concat([msg]);
      route.scroll = maxScroll(route);
      dirty();
      Promise.resolve().then(() => d.send('POST', '/api/messages/conversations/' + enc(det.id) + '/messages',
        { kind: 'text', text, client_id: id })).then((res) => {
        const i = route.items.indexOf(msg);
        if (i >= 0 && res && res.message) route.items.splice(i, 1, Object.assign({ mine: true }, res.message));
        else msg.pending = false;
      }, () => {
        msg.pending = false;
        msg.failed = true;
      }).then(() => { if (onStack(route)) dirty(); });
      return true;
    }

    // Accept or decline an incoming request. Decline leaves the thread.
    function decide(kind) {
      const route = openThread();
      const det = route && route.detail;
      if (!det || !d.send || (route.pending && route.pending.decide)) return false;
      if (!(kind === 'accept' ? det.can_accept : det.can_decline)) return false;
      route.pending = Object.assign({}, route.pending, { decide: true });
      dirty();
      Promise.resolve().then(() => d.send('POST', '/api/messages/conversations/' + enc(det.id) + '/' + kind, {}))
        .then(() => {
          route.pending.decide = false;
          refreshUnread();
          if (!onStack(route)) return;
          if (kind === 'decline' && top() === route) back();
          else { load(route); dirty(); }
        }, () => {
          route.pending.decide = false;
          if (onStack(route)) dirty();
        });
      return true;
    }

    // Box tab on the inbox: 'inbox' | 'requests'.
    function setBox(box) {
      const route = top();
      if (!route || route.section !== 'messages' || (route.box || 'inbox') === box) return false;
      route.box = box === 'requests' ? 'requests' : 'inbox';
      load(route);
      dirty();
      return true;
    }

    // Sends the shared reel/pack to one conversation of the share sheet.
    function shareTo(index) {
      const route = top();
      const conv = route && route.section === 'share' && route.items && route.items[index];
      const was = conv && route.sent[conv.id];
      if (!conv || !d.send || (was && was !== 'failed')) return false;
      route.sent = Object.assign({}, route.sent, { [conv.id]: 'sending' });
      dirty();
      const s = route.share;
      Promise.resolve().then(() => d.send('POST', '/api/messages/share-content', {
        kind: s.kind, target_id: s.target_id, usernames: [conv.participant.username], note: '', client_id: clientId(),
      })).then((res) => (res && res.succeeded ? 'sent' : 'failed'), () => 'failed').then((result) => {
        route.sent = Object.assign({}, route.sent, { [conv.id]: result });
        if (onStack(route)) dirty();
      });
      return true;
    }

    function play(index) {
      const route = top();
      const items = route && route.items;
      if (!items || !items[index]) return false;
      const feed = { videoData: items.slice(), startIndex: index, label: route.label || '' };
      // A pack's reel plays the pack in pack mode, from that reel.
      if (route.section === 'pack') Object.assign(feed, { packId: route.arg, postId: items[index].post_id || null });
      if (d.playFeed) d.playFeed(feed);
      close();
      return true;
    }

    // Plays a whole pack in pack mode (it resumes where the viewer left off) and closes the shell.
    function playPack(packId) {
      if (!packId) return false;
      if (d.playFeed) d.playFeed({ packId: String(packId), postId: null, label: '' });
      close();
      return true;
    }

    // Optimistic toggles on route.detail: flag field, count field, endpoint.
    const TOGGLES = {
      follow: { section: 'profile', flag: 'is_following', count: 'follower_count',
        path: (det) => '/api/users/' + enc(det.username) + '/follow', reply: 'follower_count' },
      'pack-like': { section: 'pack', flag: 'liked_by_me', count: 'likes',
        path: (det) => '/api/packs/' + enc(det.id) + '/like', reply: 'likes' },
      'pack-save': { section: 'pack', flag: 'saved_by_me', count: 'saves',
        path: (det) => '/api/packs/' + enc(det.id) + '/save', reply: 'saves' },
    };

    // Flips the flag and count now; the reply settles the count, a failure rolls back.
    function toggle(kind) {
      const t = TOGGLES[kind];
      const route = top();
      const det = route && route.section === t.section && route.detail;
      if (!det || det.is_me || (route.pending && route.pending[kind])) return false;
      const u = d.getUser ? d.getUser() : null;
      if (!u || !d.send) { showHandoff('/login', 'SIGN IN ON 2D', 'Sign in on the 2D site to follow, like and save.'); return true; }
      const was = !!det[t.flag];
      const count = det[t.count] | 0;
      det[t.flag] = !was;
      det[t.count] = Math.max(0, count + (was ? -1 : 1));
      route.pending = Object.assign({}, route.pending, { [kind]: true });
      dirty();
      Promise.resolve().then(() => d.send(was ? 'DELETE' : 'PUT', t.path(det))).then((res) => {
        if (res && typeof res[t.reply] === 'number') det[t.count] = res[t.reply];
      }, () => {
        det[t.flag] = was;
        det[t.count] = count;
      }).then(() => {
        route.pending[kind] = false;
        if (stack.indexOf(route) >= 0) dirty();
      });
      return true;
    }

    function back() {
      focusField(false);
      if (handoff) { handoff = null; if (!stack.length) close(); else dirty(); return; }
      stack.pop();
      if (!stack.length) { close(); return; }
      // The inbox may be stale after reading, replying or deciding in a thread.
      if (top().section === 'messages') load(top());
      dirty();
    }

    function profilePath() {
      const u = d.getUser ? d.getUser() : null;
      return u && u.username ? '/profile/' + encodeURIComponent(u.username) : '/login';
    }

    const NAV_PATHS = { explore: '/explore', messages: '/messages', wallet: '/wallet' };

    // hit: { action, arg } from VRShellCanvas resolvers. Returns true when consumed.
    function handleHit(hit) {
      if (!hit) return false;
      switch (hit.action) {
        case 'nav':
          if (hit.arg === 'reels' || hit.arg === 'earth') {
            const wasOpen = isOpen();
            close();
            if (d.setScene) d.setScene(hit.arg, wasOpen);
            return true;
          }
          if (hit.arg === 'profile') { open(profilePath()); return true; }
          if (NAV_PATHS[hit.arg]) { open(NAV_PATHS[hit.arg]); return true; }
          return false;
        case 'theme':
          if (d.setTheme) d.setTheme(hit.arg);
          return true;
        case 'lang':
          if (d.setLang) d.setLang(hit.arg);
          return true;
        case 'close':
          close();
          return true;
        case 'scan':
          return startScan();
        case 'play':
          return play(hit.arg | 0);
        case 'follow':
        case 'pack-like':
        case 'pack-save':
          return toggle(hit.action);
        case 'chip':
          open(hit.arg);
          return true;
        case 'play-suggested': {
          // A post row from the search dropdown plays on its own, as the 2D one does.
          const post = suggest && suggest.posts && suggest.posts[hit.arg | 0];
          if (!post) return false;
          if (d.playFeed) d.playFeed({ videoData: [post], startIndex: 0, label: '' });
          close();
          return true;
        }
        case 'scroll':
          scroll(hit.arg);
          return true;
        case 'search-focus':
          focusField(true);
          return true;
        case 'compose-focus': {
          const route = openThread();
          if (!route || !route.detail || !route.detail.can_message) return false;
          focusField(true, 'compose');
          return true;
        }
        case 'compose-send': {
          const route = openThread();
          const text = (field.focused && field.id === 'compose' ? field.text : (route && route.draft) || '').trim();
          if (!text || !sendText(text)) return false;
          if (field.focused && field.id === 'compose') field.text = '';
          route.draft = '';
          dirty();
          return true;
        }
        case 'quick-reply':
          return sendText(String(hit.arg || ''));
        case 'accept':
        case 'decline':
          return decide(hit.action);
        case 'box':
          setBox(hit.arg);
          return true;
        case 'share-to':
          return shareTo(hit.arg | 0);
        case 'new-message':
          open('/messages/new');
          return true;
        case 'people-focus':
          focusField(true, 'people');
          return true;
        case 'new-to':
          return startChat(hit.arg | 0);
        case 'buy':
          showHandoff('/wallet', 'BUY ON 2D', 'Buying credits needs the 2D site. Exit VR to continue.');
          return true;
        case 'key':
          return type(hit.arg);
        case 'handoff-cancel':
          back();
          return true;
        case 'handoff-confirm': {
          // exitAndNavigate runs before the dirty notification so the host
          // can tell a handoff apart from a plain close.
          const path = handoff && handoff.path;
          if (path && d.exitAndNavigate) d.exitAndNavigate(path);
          stack = [];
          handoff = null;
          dirty();
          return true;
        }
        default:
          return false;
      }
    }

    function isOpen() { return stack.length > 0 || !!handoff; }

    function getRenderState() {
      const route = top();
      return {
        open: isOpen(),
        route,
        handoff,
        depth: stack.length,
        tab: handoff ? '' : (route && SECTION_TAB[route.section]) || '',
        field: {
          id: field.id, text: field.text, focused: field.focused && !handoff && !!route,
          layout: field.layout, shift: field.shift,
          suggest: field.focused && field.id === 'search' ? suggest : null,
        },
        scene: d.getScene ? d.getScene() : 'reels',
        earthOff: !!(d.earthAvailable && !d.earthAvailable()),
        unread: unread.total,
        unreadBox: { inbox: unread.inbox, requests: unread.requests },
        rewards,
        credits,
        canScan: scanAvailable(),
        // The scan route's camera (a <video>, or a canvas in tests), for the viewfinder.
        scanFrame: scanning && top() === scanning && d.scanner.frame ? d.scanner.frame() : null,
        version,
        contentVersion,
      };
    }

    return {
      open,
      playPack,
      back,
      close,
      showHandoff,
      share,
      startScan,
      refreshUnread,
      refreshCredits,
      noteReward,
      handleHit,
      scroll,
      smoothScroll,
      type,
      focusField,
      // Redraw without a state change (e.g. a thumbnail finished loading).
      touch() { dirty(); },
      isOpen,
      section() { return handoff ? 'handoff' : (top() ? top().section : null); },
      getRenderState,
      get version() { return version; },
      onDirty(fn) {
        listeners.push(fn);
        return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
      },
    };
  }

  return { parseRoute, create, createDragScroll, createStickScroll, HANDOFF, GRID_COLS, GRID_ROWS, PROFILE_COLS, LIST_ROWS, THREAD_ROWS };
});
