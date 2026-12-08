import { useId } from 'react';
import { MIN_EYE_SIDE, eyeTooSmall, isHalfFrame } from '../../utils/mediaFormat.js';
import { tabStop } from './roving.js';

// How a post shows in VR, picked in two rows of segmented choices: VIEW (a flat
// screen, or wrapped around the viewer) and 3D (one picture, or a left/right
// pair side by side or stacked). Value: { projection, stereo_layout }.
export const VR_PROJECTIONS = { flat: 'FLAT', equirect180: '180°', equirect360: '360°' };
export const VR_LAYOUTS = { mono: '2D', sbs: 'SBS', tb: 'TB' };
export const VR_EYE_WIDTHS = { full: 'FULL', half: 'HALF' };
export const VR_EYE_ORDERS = { lr: 'Left first', rl: 'Right first' };
const PAIR_WORDS = { sbs: 'side by side', tb: 'stacked top over bottom' };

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

// Arrows, Home and End move to the next option that can be picked, from any
// option of the row (a blocked one too); Tab moves on to the next row.
function onRowKeyDown(event) {
  const options = [...event.currentTarget.querySelectorAll('[role="radio"]')];
  const index = options.indexOf(event.target);
  if (index < 0) return;
  const open = (at) => options[at].getAttribute('aria-disabled') !== 'true';
  const count = options.length;
  const scan = (from, step) => {
    for (let at = from, seen = 0; seen < count; at = (at + step + count) % count, seen += 1) if (open(at)) return at;
    return index;
  };
  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
  let next;
  if (step) next = scan((index + step + count) % count, step);
  else if (event.key === 'Home') next = scan(0, 1);
  else if (event.key === 'End') next = scan(count - 1, -1);
  else return;
  event.preventDefault();
  options[next].focus();
  if (next !== index) options[next].click();
}

// One row: a label and a segmented radio group. `blocks` maps an option to why it is off.
function Row({ label, options, value, onPick, blocks = {}, reasonId, tagged }) {
  const id = useId();
  const keys = Object.keys(options);
  const blocked = keys.map((key) => !!blocks[key]);
  // Tab lands on the picked option, or on the first open one when the pick is blocked.
  const stop = tabStop(keys.map((key, index) => key === value && !blocked[index]), blocked);
  return (
    <div className="sx-vr-view-row">
      <span className="sx-label" id={id}>{label}</span>
      <div className="sx-seg sx-vr-view-seg" role="radiogroup" aria-labelledby={id} onKeyDown={onRowKeyDown}>
        {keys.map((key, index) => (
          <button
            type="button"
            key={key}
            role="radio"
            aria-label={options[key]}
            aria-checked={key === value}
            aria-disabled={blocked[index] || undefined}
            aria-describedby={blocked[index] ? reasonId(blocks[key]) : undefined}
            tabIndex={index === stop ? 0 : -1}
            className={key === value ? 'sx-selected' : ''}
            onClick={() => { if (!blocked[index]) onPick(key); }}
          >
            {options[key]}
            {key === tagged ? <span className="sx-vr-view-tag">SUGGESTED</span> : null}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The half / full call shown for a flat 3D pick: the stored one, else the frame rule. */
export function eyeWidthOf(value, frame) {
  if (value.stereo_half === true || value.stereo_half === false) return value.stereo_half ? 'half' : 'full';
  return frame?.width && frame?.height && isHalfFrame(frame.width, frame.height) ? 'half' : 'full';
}

function eyeWidthNote(width) {
  return width === 'half'
    ? 'HALF: each eye was squeezed into half the frame and is shown stretched back to the whole frame\'s shape.'
    : 'FULL: each eye keeps its own shape (half the frame).';
}

// `onChange` gets the row that changed: { projection }, { stereo_layout } or
// { stereo_half } (true / false, or null when it matches the frame rule).
// `frames`: the sizes the pick applies to (every image of a post); SBS or TB is
// off when any of them would give an eye under 64×64. `suggested`: the layout
// the file suggests for the picked view, tagged in the 3D row.
// `locked` (a reason) keeps the 3D row on the layout `value` already has.
// A value with `eye_order` ('lr' / 'rl') also gets an EYE ORDER row for a 3D
// pick; onChange then gets { eye_order }.
// `eyes={false}` hides the EYES and EYE ORDER rows: both stay on their detected values.
export default function VrViewPicker({ value, onChange, frames = [], noStereo = '', locked = '', suggested = null, eyes = true, children }) {
  const id = useId();
  const blocks = Object.fromEntries(Object.keys(VR_LAYOUTS).map((layout) => [
    layout, locked && layout !== value.stereo_layout ? locked : layoutBlock(layout, frames, noStereo),
  ]));
  const reasons = [...new Set(Object.values(blocks).filter(Boolean))];
  const reasonId = (reason) => `${id}-${reasons.indexOf(reason)}`;
  return (
    <div className="sx-vr-view">
      <Row
        label="VIEW"
        options={VR_PROJECTIONS}
        value={value.projection}
        // The eye-size rule does not depend on the view; a blocked 3D pick still falls back to 2D.
        onPick={(projection) => onChange(blocks[value.stereo_layout] ? { projection, stereo_layout: 'mono' } : { projection })}
        reasonId={reasonId}
      />
      <Row
        label="3D"
        options={VR_LAYOUTS}
        value={value.stereo_layout}
        onPick={(stereo_layout) => onChange({ stereo_layout })}
        blocks={blocks}
        reasonId={reasonId}
        tagged={suggested !== 'mono' ? suggested : null}
      />
      {eyes && value.projection === 'flat' && value.stereo_layout !== 'mono' ? (
        <Row
          label="EYES"
          options={VR_EYE_WIDTHS}
          value={eyeWidthOf(value, frames[0])}
          onPick={(width) => onChange({ stereo_half: width === eyeWidthOf({}, frames[0]) ? null : width === 'half' })}
          reasonId={reasonId}
        />
      ) : null}
      {eyes && 'eye_order' in value && value.stereo_layout !== 'mono' ? (
        <Row
          label="EYE ORDER"
          options={VR_EYE_ORDERS}
          value={value.eye_order}
          onPick={(eye_order) => onChange({ eye_order })}
          reasonId={reasonId}
        />
      ) : null}
      <p className="sx-studio-note">{viewNote(value.projection, value.stereo_layout)}</p>
      {eyes && value.projection === 'flat' && value.stereo_layout !== 'mono'
        ? <p className="sx-studio-note">{eyeWidthNote(eyeWidthOf(value, frames[0]))}</p>
        : null}
      {reasons.map((reason, index) => (
        <p key={reason} id={`${id}-${index}`} className="sx-studio-note">{reason}</p>
      ))}
      {children}
    </div>
  );
}
