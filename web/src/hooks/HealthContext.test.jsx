import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../api/client.js';
import { HealthProvider } from './HealthContext.jsx';

vi.mock('../api/client.js', () => ({
  api: { get: vi.fn(async () => ({ probes: {} })) },
}));

function setVisibility(state) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('HealthProvider polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    api.get.mockClear();
    setVisibility('visible');
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('polls once a minute, not every 8 seconds', () => {
    render(<HealthProvider><div /></HealthProvider>);
    expect(api.get).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(59_000); });
    expect(api.get).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it('stops while the tab is hidden and catches up when it is shown again', () => {
    render(<HealthProvider><div /></HealthProvider>);
    act(() => setVisibility('hidden'));
    act(() => { vi.advanceTimersByTime(10 * 60_000); });
    expect(api.get).toHaveBeenCalledTimes(1);
    act(() => setVisibility('visible'));
    expect(api.get).toHaveBeenCalledTimes(2);
    // A quick hide and show does not poll again.
    act(() => setVisibility('hidden'));
    act(() => setVisibility('visible'));
    expect(api.get).toHaveBeenCalledTimes(2);
  });
});
