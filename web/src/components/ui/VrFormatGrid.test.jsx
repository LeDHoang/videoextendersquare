import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VrFormatGrid from './VrFormatGrid.jsx';

afterEach(cleanup);

const cell = (name) => screen.getByRole('radio', { name });

describe('VrFormatGrid', () => {
  // A 100×100 frame blocks both 3D columns (eyes of 50×100 and 100×50).
  const blocked = (onChange) => render(
    <VrFormatGrid value={{ projection: 'flat', stereo_layout: 'sbs' }} onChange={onChange} frames={[{ width: 100, height: 100 }]} />,
  );

  it('puts the Tab stop on an open cell when the picked one is blocked', () => {
    blocked(vi.fn());
    expect(cell('FLAT SBS')).toHaveAttribute('aria-checked', 'true');
    expect(cell('FLAT SBS')).toHaveAttribute('aria-disabled', 'true');
    expect(cell('FLAT SBS')).toHaveAttribute('tabIndex', '-1');
    expect(cell('FLAT 2D')).toHaveAttribute('tabIndex', '0');
  });

  it('lets the arrows leave a blocked cell', () => {
    const onChange = vi.fn();
    blocked(onChange);
    cell('FLAT SBS').focus();
    fireEvent.keyDown(cell('FLAT SBS'), { key: 'ArrowRight' });
    expect(cell('180° 2D')).toHaveFocus();
    expect(onChange).toHaveBeenLastCalledWith({ projection: 'equirect180', stereo_layout: 'mono' });

    cell('FLAT SBS').focus();
    fireEvent.keyDown(cell('FLAT SBS'), { key: 'ArrowLeft' });
    expect(cell('FLAT 2D')).toHaveFocus();
    expect(onChange).toHaveBeenLastCalledWith({ projection: 'flat', stereo_layout: 'mono' });

    // Up and Down keep the column when it is open, else land on that row's 2D cell.
    cell('FLAT SBS').focus();
    fireEvent.keyDown(cell('FLAT SBS'), { key: 'ArrowDown' });
    expect(cell('180° 2D')).toHaveFocus();
    cell('FLAT TB').focus();
    fireEvent.keyDown(cell('FLAT TB'), { key: 'ArrowUp' });
    expect(cell('360° 2D')).toHaveFocus();

    fireEvent.keyDown(cell('360° 2D'), { key: 'End' });
    expect(cell('360° 2D')).toHaveFocus();
    fireEvent.keyDown(cell('360° 2D'), { key: 'Home' });
    expect(cell('FLAT 2D')).toHaveFocus();
  });

  it('moves along a row and down a column over open cells', () => {
    const onChange = vi.fn();
    render(<VrFormatGrid value={{ projection: 'flat', stereo_layout: 'mono' }} onChange={onChange} frames={[{ width: 3840, height: 1920 }]} />);
    cell('FLAT 2D').focus();
    fireEvent.keyDown(cell('FLAT 2D'), { key: 'ArrowRight' });
    expect(cell('FLAT SBS')).toHaveFocus();
    fireEvent.keyDown(cell('FLAT SBS'), { key: 'ArrowDown' });
    expect(cell('180° SBS')).toHaveFocus();
    expect(onChange).toHaveBeenLastCalledWith({ projection: 'equirect180', stereo_layout: 'sbs' });
    fireEvent.keyDown(cell('180° SBS'), { key: 'ArrowUp' });
    expect(cell('FLAT SBS')).toHaveFocus();
  });
});
