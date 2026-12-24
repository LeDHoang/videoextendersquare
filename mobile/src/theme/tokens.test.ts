/// <reference types="node" />
import { readFileSync } from 'fs';
import { join } from 'path';
import { palette, type ColorName, type Scheme } from './tokens';

const css = readFileSync(join(__dirname, '../../../web/src/styles/tokens.css'), 'utf8');

/** The site's custom properties for a theme: the dark block overrides the light one. */
function site(scheme: Scheme) {
  const values: Record<string, string> = {};
  const read = (selector: string) => {
    const start = css.indexOf(`${selector} {`);
    if (start < 0) throw new Error(`tokens.css has no ${selector} block`);
    for (const [, name, value] of css.slice(start, css.indexOf('\n}', start)).matchAll(/--sx-([\w-]+):\s*([^;]+);/g)) values[name] = value.trim();
  };
  read(':root:root');
  if (scheme === 'dark') read("[data-theme='dark']");
  return values;
}

const rgba = (value: string) => {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) return [0, 2, 4].map((at) => parseInt(hex[1].slice(at, at + 2), 16)).concat(1);
  return value.match(/[\d.]+/g)!.map(Number);
};

function contrast(front: string, back: string) {
  const luminance = (value: string) => {
    const [r, g, b] = rgba(value).map((part) => (part / 255 <= 0.04045 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [low, high] = [luminance(front), luminance(back)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

const same: [ColorName, string][] = [
  ['bg', 'bg'],
  ['surface', 'surface'],
  ['surface2', 'surface-2'],
  ['surface3', 'surface-3'],
  ['pressed', 'surface-hover'],
  ['overlay', 'surface-overlay'],
  ['rule', 'rule'],
  ['ink', 'ink'],
  ['ink2', 'ink-2'],
  ['ink3', 'ink-3'],
  ['accent', 'accent'],
  ['accentPressed', 'accent-hi'],
  ['onAccent', 'on-accent'],
  ['spot', 'spot'],
  ['success', 'success'],
  ['warn', 'warn'],
  ['danger', 'danger'],
];

const pairs: [front: ColorName, backs: ColorName[]][] = [
  ['ink', ['bg', 'surface', 'surface2', 'surface3', 'pressed']],
  ['ink2', ['bg', 'surface', 'surface2']],
  ['ink3', ['bg', 'surface', 'surface2']],
  ['accent', ['bg', 'surface']],
  ['danger', ['bg', 'surface']],
  ['success', ['bg', 'surface']],
  ['warn', ['bg', 'surface']],
  ['onAccent', ['accent', 'accentPressed']],
  ['onDanger', ['danger', 'dangerPressed']],
  ['onSpot', ['spot']],
  ['onCarbon', ['carbon']],
];

describe.each(['light', 'dark'] as const)('%s theme', (scheme) => {
  const colors = palette[scheme];

  it.each(same)('%s is the site\'s --sx-%s', (name, token) => {
    const value = site(scheme)[token];
    expect(value).toBeDefined();
    expect(rgba(colors[name])).toEqual(rgba(value));
  });

  it.each(pairs.flatMap(([front, backs]) => backs.map((back) => [front, back] as const)))('%s on %s is readable (4.5:1)', (front, back) => {
    expect(contrast(colors[front], colors[back])).toBeGreaterThanOrEqual(4.5);
  });
});
