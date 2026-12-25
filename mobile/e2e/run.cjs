#!/usr/bin/env node
// Runs the app's web build in Chromium at phone sizes against a local ECHO server with demo data.
//
//   node mobile/e2e/run.cjs                                    every flow, on every phone
//   node mobile/e2e/run.cjs smoke --project iphone-light       one flow, one phone (other options go to Playwright)
//   node mobile/e2e/run.cjs --serve                            build, serve and stay up, to look around in a browser
//
// It uses the server of mobile/scripts/sim-backend.sh when that runs, else starts one and stops it at the end.
// ECHO_DATA names that server's data folder. ECHO_WEB names a page that is already up (`expo start --web`, started
// with EXPO_PUBLIC_API_ORIGIN) and skips the build. Screenshots go to mobile/sim-output/e2e/.
// Playwright and its Chromium must be installed on the machine; they are not a dependency of the app.
'use strict';

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const MOBILE = path.resolve(__dirname, '..');
const DATA = path.resolve(process.env.ECHO_DATA || path.join(MOBILE, 'sim-output/backend'));
const SITE = path.join(MOBILE, 'dist/sim');
const args = process.argv.slice(2);

function run(command, commandArgs, options = {}) {
  const { status } = spawnSync(command, commandArgs, { cwd: MOBILE, stdio: 'inherit', ...options });
  if (status !== 0) throw new Error(`${path.basename(command)} ${commandArgs[0]} failed`);
}

const backend = (command, ...more) => [path.join(MOBILE, 'scripts/sim-backend.sh'), command, '--data', DATA, ...more];

/** What the build depends on, so an unchanged app is not built twice. */
function fingerprint(origin) {
  const hash = crypto.createHash('sha1').update(origin);
  const add = (file) => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isDirectory()) fs.readdirSync(file).sort().forEach((name) => add(path.join(file, name)));
    else hash.update(`${file} ${stat.size} ${stat.mtimeMs}\n`);
  };
  ['src', 'assets', 'app.config.ts', 'babel.config.js', 'metro.config.js', 'package.json', 'node_modules/.package-lock.json']
    .forEach((name) => add(path.join(MOBILE, name)));
  return hash.digest('hex');
}

/** Exports the web version of the app, unless it is up to date. */
function build(origin) {
  const stamp = path.join(SITE, '.stamp');
  const now = fingerprint(origin);
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === now) return;
  console.log('Building the web version of the app');
  // Not --dev: it names every route chunk after an empty file, so the ones with the same file name overwrite each other.
  run('npx', ['expo', 'export', '--platform', 'web', '--output-dir', SITE, '--max-workers', '2'], {
    env: { ...process.env, EXPO_PUBLIC_API_ORIGIN: origin, EXPO_OFFLINE: '1', EXPO_NO_TELEMETRY: '1', CI: '1' },
  });
  fs.writeFileSync(stamp, now);
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };

/** A static server; any path that is no file is a route of the app. The ports are the ones sim-backend.sh allows. */
async function serve() {
  const server = http.createServer((request, response) => {
    const wanted = path.join(SITE, path.normalize(decodeURIComponent(new URL(request.url, 'http://localhost').pathname)));
    const file = fs.statSync(wanted, { throwIfNoEntry: false })?.isFile() ? wanted : path.join(SITE, 'index.html');
    response.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(response);
  });
  for (let port = 4170; port < 4200; port += 1) {
    const listening = await new Promise((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (listening) return { server, url: `http://localhost:${port}` };
  }
  throw new Error('No free port from 4170 to 4199');
}

async function main() {
  const startedServer = spawnSync(...split(backend('status')), { stdio: 'ignore' }).status !== 0;
  let site;
  const stop = () => {
    site?.server.close();
    site?.server.closeAllConnections();
    if (startedServer) spawnSync(...split(backend('stop')), { stdio: 'inherit' });
  };
  try {
    if (startedServer) run(...split(backend('start', '--fresh', '--seed')));
    const origin = fs.readFileSync(path.join(DATA, 'origin.txt'), 'utf8').trim();
    if (!process.env.ECHO_WEB) {
      build(origin);
      site = await serve();
    }
    const web = process.env.ECHO_WEB || site.url;
    if (args.includes('--serve')) {
      console.log(`The app is at ${web} (Ctrl+C stops it)`);
      await new Promise((resolve) => ['SIGINT', 'SIGTERM'].forEach((signal) => process.once(signal, resolve)));
      return 0;
    }
    const cli = path.join(path.dirname(require.resolve('playwright/package.json')), 'cli.js');
    // Not spawnSync: the pages are served from this process.
    const tests = spawn(process.execPath, [cli, 'test', '-c', __dirname, '--trace', 'off', ...args], {
      cwd: MOBILE, stdio: 'inherit', env: { ...process.env, ECHO_WEB: web, ECHO_DEMO: path.join(DATA, 'demo.json') },
    });
    return await new Promise((resolve) => tests.once('exit', (code) => resolve(code ?? 1)));
  } finally {
    stop();
  }
}

const split = ([command, ...rest]) => [command, rest];

main().then((code) => process.exit(code), (error) => {
  console.error(error.message);
  process.exit(1);
});
