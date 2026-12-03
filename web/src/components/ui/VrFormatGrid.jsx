import { useId } from 'react';
import { MIN_EYE_SIDE, eyeTooSmall } from '../../utils/mediaFormat.js';
import { tabStop } from './roving.js';

// How a post shows in VR, picked as one cell: the view in rows (a flat screen,
// or wrapped around the viewer) and the eye layout in columns (one picture, or
// a left/right pair side by side or stacked). Value: { projection, stereo_layout }.
export const VR_PROJECTIONS = { flat: 'FLAT', equirect180: '180°', equirect360: '360°' };
export const VR_LAYOUTS = { mono: '2D', sbs: 'SBS', tb: 'TB' };
const PAIR_WORDS = { sbs: 'side by side', tb: 'stacked top over bottom' };
const CELLS = Object.keys(VR_PROJECTIONS).flatMap((projection) => Object.keys(VR_LAYOUTS).map((layout) => ({ projection, layout })));

/** Why `layout` cannot be picked for these frames ({ width, height }), or ''. `noStereo` blocks SBS and TB. */
export function layoutBlock(layout, frames = [], noStereo = '') {
  if (layout === 'mono') return '';
  if (noStereo) return noStereo;
  for (const frame of frames) {
    const eye = eyeTooSmall(layout, frame?.width, frame?.height);
    if (eye) return `${VR_LAYOUTS[layout]} gives each eye ${eye.width}×${eye.height} px. 3D needs at least ${MIN_EYE_SIDE}×${MIN_EYE_SIDE}.`;
  }
  return '';
}

function viewNote(projection, layout) {
  const where = projection === 'flat'
    ? 'Shown on a screen in VR'
    : `Wraps around the viewer in VR (${VR_PROJECTIONS[projection]} equirectangular)`;
  if (layout !== 'sbs' && layout !== 'tb') return projection === 'flat' ? `${where}.` : `${where}. 2D views show the whole frame.`;
  return `${where}, in 3D: one picture per eye, ${PAIR_WORDS[layout]}. 2D views show the left eye.`;
}

// Arrows, Home and End move to the next cell that can be picked, from any
// cell (a blocked one too): Left and Right in reading order, Up and Down a row
// in the same column, or that row's 2D cell when the column is blocked.
function onGridKeyDown(event) {
  const cells = [...event.currentTarget.querySelectorAll('[role="radio"]')];
  const index = cells.indexOf(event.target);
  if (index < 0) return;
  const open = (at) => cells[at].getAttribute('aria-disabled') !== 'true';
  const count = cells.length;
  const columns = Object.keys(VR_LAYOUTS).length;
  const scan = (from, step) => {
    for (let at = from, seen = 0; seen < count; at = (at + step + count) % count, seen += 1) if (open(at)) return at;
    return index;
  };
  let next;
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    next = (index + (event.key === 'ArrowDown' ? columns : count - columns)) % count;
    if (!open(next)) next -= next % columns;
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    const step = event.key === 'ArrowRight' ? 1 : -1;
    next = scan((index + step + count) % count, step);
  } else if (event.key === 'Home') next = scan(0, 1);
  else if (event.key === 'End') next = scan(count - 1, -1);
  else return;
  event.preventDefault();
  cells[next].focus();
  if (next !== index) cells[next].click();
}

// `frames`: the sizes the pick applies to (every image of a post); a 3D column
// is off when any of them would give an eye under 64×64. `suggested`: the
// layout the file suggests for the picked view, tagged in its row.
export default function VrFormatGrid({ value, onChange, frames = [], noStereo = '', suggested = null, children }) {
  const id = useId();
  const blocks = Object.fromEntries(Object.keys(VR_LAYOUTS).map((layout) => [layout, layoutBlock(layout, frames, noStereo)]));
  const reasons = [...new Set(Object.values(blocks).filter(Boolean))];
  const selected = CELLS.map((cell) => cell.projection === value.projection && cell.layout === value.stereo_layout);
  const blockedCells = CELLS.map((cell) => !!blocks[cell.layout]);
  // Tab lands on the picked cell, or on the first open one when the pick is blocked.
  const stop = tabStop(selected.map((on, index) => on && !blockedCells[index]), blockedCells);
  return (
    <div className="sx-vr-grid-field">
      <div className="sx-vr-grid" role="radiogroup" aria-label="VR view" onKeyDown={onGridKeyDown}>
        {Object.entries(VR_PROJECTIONS).map(([projection, rowLabel]) => (
          <div className="sx-vr-grid-row" key={projection}>
            <span className="sx-vr-grid-head" aria-hidden="true">{rowLabel}</span>
            {Object.entries(VR_LAYOUTS).map(([layout, label]) => {
              const index = CELLS.findIndex((cell) => cell.projection === projection && cell.layout === layout);
              const blocked = !!blocks[layout];
              const tagged = layout !== 'mono' && layout === suggested && projection === value.projection;
              return (
                <button
                  type="button"
                  key={layout}
                  role="radio"
                  aria-label={`${rowLabel} ${label}`}
                  aria-checked={selected[index]}
                  aria-disabled={blocked || undefined}
                  aria-describedby={blocked ? `${id}-${reasons.indexOf(blocks[layout])}` : undefined}
                  tabIndex={index === stop ? 0 : -1}
                  className={`sx-vr-grid-cell${selected[index] ? ' sx-selected' : ''}`}
                  onClick={() => { if (!blocked) onChange({ projection, stereo_layout: layout }); }}
                >
                  {label}
                  {tagged ? <span className="sx-vr-grid-tag">SUGGESTED</span> : null}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      <p className="sx-studio-note">{viewNote(value.projection, value.stereo_layout)}</p>
      {reasons.map((reason, index) => (
        <p key={reason} id={`${id}-${index}`} className="sx-studio-note">{reason}</p>
      ))}
      {children}
    </div>
  );
}
