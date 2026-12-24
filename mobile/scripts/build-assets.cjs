/* global __dirname */
// Draws the app icon, splash and notification icon from the "Echo Glass" mark (web/public/logo-echo-glass.svg) into
// assets/. Needs Playwright with Chromium. Run from mobile/ when the mark changes: node scripts/build-assets.cjs
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { chromium } = require('playwright');

const assets = join(__dirname, '../assets');
const master = readFileSync(join(__dirname, '../../web/public/logo-echo-glass.svg'), 'utf8').replace(/<!--[\s\S]*?-->/g, '');

const PAPER = '#f2ede3';
const INK = '#17140f';
const CREAM = '#f5f1e8';
const VERMILION = '#ff3b1f';

/** The mark in other inks. The master has light lines, a vermilion iris, a dark pupil and a light glint (its only <rect> with that ink). */
const inks = (lines, iris, pupil, glint) =>
  master.replace(/(<rect[^>]*)#f2f3f5/, `$1${glint}`).replaceAll('#f2f3f5', lines).replaceAll('#ff3b1f', iris).replaceAll('#08090a', pupil);

/** One colour for systems that tint the icon themselves: only the shape counts, so the iris is a hole in the eye. */
const stencil = (svg) => svg.replace(/<g clip-path[\s\S]*?<\/g>/, '').replace(/(<polygon points="12,24[^>]*fill=)"#f2f3f5"\/>\s*<\/svg>/, '$1"#fff" mask="url(#iris)"/></svg>').replaceAll('#f2f3f5', '#fff')
  .replace('</defs>', '<mask id="iris" maskUnits="userSpaceOnUse" x="0" y="0" width="48" height="48"><rect width="48" height="48" fill="#fff"/><polygon points="24,17.5 30.5,24 24,30.5 17.5,24" fill="#000"/><polygon points="24,21 27,24 24,27 21,24" fill="#fff"/></mask></defs>');

/** Below 24 px the inner echoes only blur, so the outline gets heavier and they go (the site does the same). */
const small = (svg) => svg.replace(/<g opacity[\s\S]*?<\/g>/g, '').replaceAll('stroke-width="3.4"', 'stroke-width="4.6"');

const light = inks(INK, VERMILION, INK, CREAM);
const dark = inks(CREAM, VERMILION, INK, CREAM);

// `mark` is the size of the 48-unit drawing as a part of the picture. An adaptive icon is cropped to a circle of 66/108.
const files = [
  { name: 'icon', size: 1024, mark: 0.72, svg: light, background: PAPER },
  { name: 'icon-dark', size: 1024, mark: 0.72, svg: dark },
  { name: 'icon-tinted', size: 1024, mark: 0.72, svg: inks('#ffffff', '#8c8c8c', '#000000', '#ffffff') },
  { name: 'icon-foreground', size: 1024, mark: 0.54, svg: light },
  { name: 'icon-monochrome', size: 1024, mark: 0.54, svg: stencil(master) },
  { name: 'splash', size: 640, mark: 1, svg: light },
  { name: 'splash-dark', size: 640, mark: 1, svg: dark },
  { name: 'notification-icon', size: 96, mark: 0.96, svg: stencil(small(master)) },
];

(async () => {
  const browser = await chromium.launch();
  for (const { name, size, mark, svg, background = 'transparent' } of files) {
    const page = await browser.newPage({ viewport: { width: size, height: size } });
    const side = Math.round(size * mark);
    await page.setContent(`<style>*{margin:0}body{display:grid;place-items:center;height:100vh;background:${background}}svg{width:${side}px;height:${side}px}</style>${svg}`);
    await page.screenshot({ path: join(assets, `${name}.png`), omitBackground: true });
    await page.close();
  }
  await browser.close();
  console.log(files.map(({ name, size }) => `${name}.png ${size}x${size}`).join('\n'));
})();
