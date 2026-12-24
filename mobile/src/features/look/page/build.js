/*
 * Writes generated.ts: the look-around page as one string the app ships, with the web player's lens
 * maths (ui/assets/vr_lens.js) inside. Run it after a change to that file or to this folder, from mobile/:
 *
 *   node src/features/look/page/build.js
 *
 * build.test.ts fails while generated.ts is out of date.
 */
/* global __dirname */
const fs = require('fs');
const path = require('path');

const webAsset = (name) => fs.readFileSync(path.join(__dirname, '../../../../../ui/assets', name), 'utf8');

function buildPage() {
  const own = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
  const scripts = [webAsset('vr_lens.js'), own('geometry.js'), own('view.js'), own('main.js')].join('\n');
  return own('page.html').replace('__SCRIPTS__', () => scripts);
}

module.exports = { buildPage, webAsset };

if (require.main === module) {
  // JSON leaves other characters as they are; Hermes keeps a string of ASCII in half the space.
  const text = JSON.stringify(buildPage()).replace(/[^\x00-\x7f]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  fs.writeFileSync(
    path.join(__dirname, 'generated.ts'),
    `// Made by build.js from ui/assets/vr_lens.js and this folder. Do not edit.\nexport const LOOK_PAGE: string =\n  ${text};\n`,
  );
}
