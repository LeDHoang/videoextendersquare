import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import Emoji from '../ui/Emoji.jsx';
import { onRovingKeyDown, tabStop } from '../ui/roving.js';
import { useT } from '../../i18n/index.jsx';

/*
 * Shared "Explore chrome" — the header, telemetry strip, chip row and toolbar
 * used by the Explore, Tag and Location pages so they stay visually identical.
 */

const DENSITY_KEY = 'sx.explore.density';

export function useGridDensity() {
  const [density, setDensityState] = useState(() => {
    try {
      return localStorage.getItem(DENSITY_KEY) === 'stack' ? 'stack' : 'grid';
    } catch {
      return 'grid';
    }
  });
  const setDensity = useCallback((next) => {
    setDensityState(next);
    try {
      localStorage.setItem(DENSITY_KEY, next);
    } catch {
      /* storage unavailable — the choice just won't persist */
    }
  }, []);
  return [density, setDensity];
}

export function gridClassName(density) {
  return density === 'stack' ? 'sx-explore-grid sx-explore-grid--stack' : 'sx-explore-grid';
}

export function ExploreHeader({ prefix, title, kicker, actions }) {
  return (
    <header className="sx-xh">
      <div className="sx-xh-row">
        <div className="sx-xh-titleblock">
          <h1 className={'sx-xh-title' + (String(title).length > 14 ? ' sx-xh-title--long' : '')}>
            {prefix ? <span className="sx-xh-prefix" aria-hidden="true">{prefix}</span> : null}
            <Emoji text={title} />
          </h1>
          {kicker ? <div className="sx-xh-kicker"><Emoji text={kicker} /></div> : null}
        </div>
        {actions ? <div className="sx-xh-actions">{actions}</div> : null}
      </div>
    </header>
  );
}

export function HeaderButton({ primary = false, icon, children, ...props }) {
  return (
    <button type="button" className={'sx-xh-btn' + (primary ? ' sx-xh-btn--primary' : '')} {...props}>
      {icon ? <span className="sx-xh-btn-icon" aria-hidden="true">{icon}</span> : null}
      <span>{children}</span>
    </button>
  );
}

/* stats: [{ label, value, accent?, phone? }] — phones show only the stats marked phone, in one
   short line; the rest repeat the tab counts or the chip row. */
export function StatStrip({ stats }) {
  const t = useT();
  return (
    <div className="sx-xh-stats" role="group" aria-label={t('explore.stats')}>
      {stats.map(({ label, value, accent, phone }) => (
        <div className={'sx-xh-stat' + (phone ? ' sx-xh-stat--phone' : '')} key={label}>
          <div className="sx-xh-stat-label">{label}</div>
          <div className={'sx-xh-stat-value' + (accent ? ' sx-xh-stat-value--accent' : '')}>{value}</div>
        </div>
      ))}
    </div>
  );
}

/* chips: [{ key, to, label, count, hint, prefix? }] — a chip's own prefix overrides the row default.
   The row scrolls sideways: a swipe on a phone, and on a laptop or in a headset an up or down
   wheel turn moves it left or right until it reaches an end, then the page scrolls on. */
export function ChipRow({ label, chips, prefix = '#' }) {
  const listRef = useRef(null);

  useEffect(() => {
    const list = listRef.current;
    if (!list) return undefined;
    const onWheel = (event) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const max = list.scrollWidth - list.clientWidth;
      if (max <= 0) return;
      const next = Math.min(max, Math.max(0, list.scrollLeft + event.deltaY));
      if (next === list.scrollLeft) return;
      event.preventDefault();
      list.scrollLeft = next;
    };
    list.addEventListener('wheel', onWheel, { passive: false });
    return () => list.removeEventListener('wheel', onWheel);
  }, [chips]);

  if (!chips.length) return null;
  return (
    <div className="sx-xh-chips">
      <span className="sx-xh-chips-label">{label}</span>
      <div className="sx-xh-chips-list" ref={listRef}>
        {chips.map((chip) => (
          <Link key={chip.key} to={chip.to} className="sx-xh-chip" title={chip.hint || undefined}>
            {(chip.prefix ?? prefix) ? (
              <span className="sx-xh-chip-prefix" aria-hidden="true">{chip.prefix ?? prefix}</span>
            ) : null}
            <span className="sx-xh-chip-name">{chip.label}</span>
            {chip.count != null ? <span className="sx-xh-chip-count">{chip.count}</span> : null}
          </Link>
        ))}
      </div>
    </div>
  );
}

export function Toolbar({ children, filters }) {
  return (
    <section className="sx-xh-toolbar">
      <div className="sx-xh-toolbar-row">{children}</div>
      {filters ? <div className="sx-xh-toolbar-row sx-xh-toolbar-filters">{filters}</div> : null}
    </section>
  );
}

/* tabs: [{ label, value, count }] */
export function TabGroup({ tabs, value, onChange, ariaLabel }) {
  const stop = tabStop(tabs.map((tab) => tab.value === value));
  return (
    <div className="sx-xh-tabs" role="radiogroup" aria-label={ariaLabel} onKeyDown={onRovingKeyDown}>
      {tabs.map((tab, index) => (
        <button
          type="button"
          key={tab.value}
          role="radio"
          aria-checked={tab.value === value}
          tabIndex={index === stop ? 0 : -1}
          className={'sx-xh-tab' + (tab.value === value ? ' sx-xh-tab--on' : '')}
          onClick={() => onChange(tab.value)}
        >
          {tab.label}{tab.count != null ? ' (' + tab.count + ')' : ''}
        </button>
      ))}
    </div>
  );
}

export function Segmented({ label, options, value, onChange, ariaLabel }) {
  const stop = tabStop(options.map((opt) => opt.value === value));
  return (
    <div className="sx-xh-ctl">
      {label ? <span className="sx-xh-ctl-label">{label}</span> : null}
      <div className="sx-xh-seg" role="radiogroup" aria-label={ariaLabel || label} onKeyDown={onRovingKeyDown}>
        {options.map((opt, index) => (
          <button
            type="button"
            key={opt.value}
            role="radio"
            aria-checked={opt.value === value}
            tabIndex={index === stop ? 0 : -1}
            className={'sx-xh-seg-btn' + (opt.value === value ? ' sx-xh-seg-btn--on' : '')}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
          </button>
        ))}
      </div>
    </div>
  );
}

export function DensityToggle({ value, onChange }) {
  const t = useT();
  return (
    <div className="sx-xh-ctl sx-xh-density">
      <span className="sx-xh-ctl-label">{t('explore.grid')}</span>
      <button
        type="button"
        className={'sx-xh-icon-btn' + (value === 'grid' ? ' sx-xh-icon-btn--on' : '')}
        aria-pressed={value === 'grid'}
        title={t('explore.compact')}
        aria-label={t('explore.compact')}
        onClick={() => onChange('grid')}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
          <rect x="1.5" y="1.5" width="5" height="5" rx="1" />
          <rect x="9.5" y="1.5" width="5" height="5" rx="1" />
          <rect x="1.5" y="9.5" width="5" height="5" rx="1" />
          <rect x="9.5" y="9.5" width="5" height="5" rx="1" />
        </svg>
      </button>
      <button
        type="button"
        className={'sx-xh-icon-btn' + (value === 'stack' ? ' sx-xh-icon-btn--on' : '')}
        aria-pressed={value === 'stack'}
        title={t('explore.large')}
        aria-label={t('explore.large')}
        onClick={() => onChange('stack')}
      >
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" aria-hidden="true">
          <rect x="1.5" y="1.5" width="13" height="13" rx="1.5" />
          <path d="M1.5 5h13" />
        </svg>
      </button>
    </div>
  );
}
