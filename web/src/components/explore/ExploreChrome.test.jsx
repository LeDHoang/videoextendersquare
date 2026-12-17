import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import { ChipRow } from './ExploreChrome.jsx';

afterEach(cleanup);

const chips = ['a', 'b', 'c', 'd', 'e'].map((key) => ({ key, to: '/explore/tag/' + key, label: key, count: 1 }));

function renderRow() {
  render(<MemoryRouter><ChipRow label="MOST TRENDING:" chips={chips} /></MemoryRouter>);
  const list = screen.getByText('a').closest('.sx-xh-chips-list');
  // jsdom has no layout: a 300px row holding 500px of chips.
  Object.defineProperty(list, 'scrollWidth', { configurable: true, value: 500 });
  Object.defineProperty(list, 'clientWidth', { configurable: true, value: 300 });
  return list;
}

describe('ChipRow', () => {
  it('keeps every chip in the row, for scrolling, instead of hiding the ones that overflow', () => {
    const list = renderRow();
    expect(list.querySelectorAll('.sx-xh-chip')).toHaveLength(5);
    expect(list.querySelector('[hidden]')).toBeNull();
  });

  it('turns an up or down wheel into a sideways scroll until the row ends', () => {
    const list = renderRow();
    expect(fireEvent.wheel(list, { deltaY: 120 })).toBe(false);
    expect(list.scrollLeft).toBe(120);
    fireEvent.wheel(list, { deltaY: 500 });
    expect(list.scrollLeft).toBe(200);
    // At the end the page scrolls on: the event is left alone.
    expect(fireEvent.wheel(list, { deltaY: 50 })).toBe(true);
    // A sideways trackpad swipe is the browser's own.
    expect(fireEvent.wheel(list, { deltaX: -80, deltaY: 10 })).toBe(true);
    expect(list.scrollLeft).toBe(200);
  });
});
