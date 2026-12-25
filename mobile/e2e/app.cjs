// What a flow gets: `test` with an `app` fixture that drives the app on a phone-sized page, and `demo`, the accounts
// and ids the server was filled with (scripts/dev/experiment_seed_mobile_demo.py).
//
//   const { test, expect } = require('../app.cjs');
//   test('likes a reel', async ({ app, page, demo }) => {
//     await app.join();                                    // a new member, so parallel runs do not meet
//     await app.open(`/reels/${demo.posts.slack_tide.id}`);
//     await page.getByRole('button', { name: 'Like' }).tap();
//     await app.shot('liked');
//   });
//
// A test fails on an uncaught error, on console.error (React's warnings), on a 4xx or 5xx answer and on a request that
// leaves this machine. app.allow(pattern) names the ones the flow is about.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test: base, expect, request } = require('playwright/test');

const SHOTS = path.resolve(__dirname, '../sim-output/e2e');
const demo = JSON.parse(fs.readFileSync(process.env.ECHO_DEMO, 'utf8'));

// The notch, the status bar and the home indicator, in points.
const INSETS = { iphone: { top: 59, bottom: 34 }, pixel: { top: 36, bottom: 24 }, small: { top: 24, bottom: 0 } };
// Requests that stay open by design.
const OPEN_ENDED = /\/api\/messages\/events|\.mp4(\?|$)/;
const LOCAL = /^(https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/|data:|blob:|about:)/;

/** A person who uses the API directly: sets a scene, or acts on the other side of a conversation. */
class Person {
  constructor(http) {
    this.http = http;
  }

  async call(method, url, data) {
    const { cookies } = await this.http.storageState();
    const token = cookies.find((cookie) => cookie.name === 'echo_csrf')?.value;
    const answer = await this.http.fetch(demo.origin + url, { method, data, headers: token ? { 'X-CSRF-Token': token } : {} });
    if (!answer.ok()) throw new Error(`${method} ${url}: ${answer.status()} ${await answer.text()}`);
    return answer.json();
  }

  async signIn(name) {
    const { email, password } = demo.accounts[name];
    return this.call('POST', '/api/auth/login', { identifier: email, password });
  }

  /** A new member with an address of its own: the server allows five sign-ups an hour from one. */
  async join() {
    const username = `guest_${Math.random().toString(36).slice(2, 10)}`;
    const email = `${username}@example.com`;
    const password = 'demo-only-password-1';
    const address = [10, 40, 0, 0].map((part) => part || Math.floor(Math.random() * 250) + 1).join('.');
    const send = (url, data) => this.http.post(demo.origin + url, { data, headers: { 'X-Forwarded-For': address } }).then((answer) => answer.json());
    const { debug_token: token } = await send('/api/auth/register', { email, username, password, display_name: 'Guest', accept_terms: true, confirm_age: true });
    await send('/api/auth/verify-email', { token });
    return { username, email, password };
  }
}

class App {
  constructor(page, flow, project) {
    Object.assign(this, { page, flow, project, problems: [], allowed: [], pending: new Map(), me: new Person(page.context().request) });
    page.on('pageerror', (error) => {
      // Only in browsers: expo-video does not wait for the promise of play(), and a pause ends it.
      if (!/^The play\(\) request was interrupted/.test(error.message)) this.problems.push(`uncaught ${error.stack || error}`);
    });
    page.on('console', (message) => {
      // Failed requests are reported below, with their address. A phone may read every header, a browser says no.
      if (message.type() === 'error' && !/^(Failed to load resource|Refused to get unsafe header)/.test(message.text())) this.problems.push(`console.error ${message.text()}`);
    });
    page.on('response', (response) => {
      if (response.status() >= 400) this.problems.push(`${response.status()} ${response.request().method()} ${response.url()}`);
    });
    page.on('request', (sent) => {
      if (!['media', 'eventsource', 'ping'].includes(sent.resourceType()) && !OPEN_ENDED.test(sent.url())) this.pending.set(sent, sent.url());
    });
    page.on('requestfinished', (sent) => this.pending.delete(sent));
    page.on('requestfailed', (sent) => {
      this.pending.delete(sent);
      const why = sent.failure()?.errorText;
      if (why !== 'net::ERR_ABORTED') this.problems.push(`failed ${sent.method()} ${sent.url()} ${why}`);
    });
  }

  /** Expect a problem whose text matches, such as /401 POST .*\/api\/auth\/login/. */
  allow(pattern) {
    this.allowed.push(pattern);
  }

  unexpected() {
    return this.problems.filter((problem) => !this.allowed.some((pattern) => pattern.test(problem)));
  }

  /** Sign in as a demo account, without the login screen. */
  async signIn(name = 'nightferry') {
    await this.me.signIn(name);
  }

  /** Become a new member. Use it in a flow that changes something. */
  async join() {
    return this.me.join();
  }

  /** Someone else, by API: `await (await app.person('paperplanet')).call('POST', '/api/messages/direct', {...})`. */
  async person(name) {
    const other = new Person(await request.newContext());
    await other.signIn(name);
    return other;
  }

  /** Open a route the way a link would. */
  async open(route) {
    await this.page.goto(route);
    await this.settle();
  }

  /** Wait until nothing but video and live streams has loaded for half a second and the fonts are in. */
  async settle() {
    const limit = Date.now() + 20_000;
    let since = Date.now();
    while (Date.now() - since < 500) {
      if (this.pending.size) since = Date.now();
      if (Date.now() > limit) throw new Error(`Still loading after 20 s: ${[...this.pending.values()].join(' ')}`);
      await this.page.waitForTimeout(50);
    }
    await this.page.evaluate(() => document.fonts.ready.then(() => true));
  }

  /** A screenshot in mobile/sim-output/e2e/<flow>/<name>.<phone>-<scheme>.jpg. */
  async shot(name) {
    await this.settle();
    await this.page.screenshot({ path: path.join(SHOTS, this.flow, `${name}.${this.project}.jpg`), type: 'jpeg', quality: 88 });
  }

  /** A finger swipe through the middle of the screen, over *share* of its size. */
  async swipe(direction, share = 0.6) {
    const { width, height } = this.page.viewportSize();
    const [x, y] = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[direction];
    const devtools = await this.page.context().newCDPSession(this.page);
    await devtools.send('Input.synthesizeScrollGesture', {
      x: Math.round(width * (0.5 - x * share / 2)), y: Math.round(height * (0.5 - y * share / 2)),
      xDistance: x * width * share, yDistance: y * height * share, speed: 1600, gestureSourceType: 'touch',
    });
    await devtools.detach();
  }
}

const test = base.extend({
  demo: async ({}, use) => use(demo),
  app: async ({ page, context }, use, info) => {
    const phone = info.project.name.split('-')[0];
    const devtools = await context.newCDPSession(page);
    await devtools.send('Emulation.setSafeAreaInsetsOverride', { insets: INSETS[phone] });
    // Nothing here may depend on the internet.
    await context.route((url) => !LOCAL.test(url.href), (route) => route.abort('blockedbyclient'));
    const app = new App(page, path.basename(info.file, '.spec.cjs'), info.project.name);
    await use(app);
    expect(app.unexpected(), 'problems on the page').toEqual([]);
  },
});

module.exports = { test, expect };
