import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import VrViewPicker from './VrViewPicker.jsx';

afterEach(cleanup);

const opt = (group, name) => within(screen.getByRole('radiogroup', { name: group })).getByRole('radio', { name });

describe('VrViewPicker', () => {
  // A 100×100 frame blocks SBS and TB (eyes of 50×100 and 100×50).
  const blocked = (onChange) => render(
    <VrViewPicker value={{ projection: 'flat', stereo_layout: 'sbs' }} onChange={onChange} frames={[{ width: 100, height: 100 }]} />,
  );

  it('is two labelled radio groups, VIEW and 3D, each with one Tab stop', () => {
    render(<VrViewPicker value={{ projection: 'equirect180', stereo_layout: 'tb' }} onChange={vi.fn()} suggested="sbs" />);
    const view = screen.getByRole('radiogroup', { name: 'VIEW' });
    const layout = screen.getByRole('radiogroup', { name: '3D' });
    expect(within(view).getAllByRole('radio').map((o) => o.getAttribute('aria-label'))).toEqual(['FLAT', '180°', '360°']);
    expect(within(layout).getAllByRole('radio').map((o) => o.getAttribute('aria-label'))).toEqual(['2D', 'SBS', 'TB']);
    expect(within(view).getAllByRole('radio').filter((o) => o.tabIndex === 0)).toEqual([opt('VIEW', '180°')]);
    expect(within(layout).getAllByRole('radio').filter((o) => o.tabIndex === 0)).toEqual([opt('3D', 'TB')]);
    expect(opt('3D', 'SBS')).toHaveTextContent('SUGGESTED');
    expect(screen.getAllByText('SUGGESTED')).toHaveLength(1);
  });

  it('asks HALF or FULL for a flat 3D pick, defaulting to the frame rule', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <VrViewPicker value={{ projection: 'flat', stereo_layout: 'sbs' }} onChange={onChange} frames={[{ width: 1920, height: 800 }]} />,
    );
    // A 2.4:1 frame is full width by the frame rule.
    expect(opt('EYES', 'FULL')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(opt('EYES', 'HALF'));
    expect(onChange).toHaveBeenLastCalledWith({ stereo_half: true });
    rerender(<VrViewPicker value={{ projection: 'flat', stereo_layout: 'sbs', stereo_half: true }} onChange={onChange} frames={[{ width: 1920, height: 800 }]} />);
    expect(opt('EYES', 'HALF')).toHaveAttribute('aria-checked', 'true');
    // Back to what the frame says: no call is stored.
    fireEvent.click(opt('EYES', 'FULL'));
    expect(onChange).toHaveBeenLastCalledWith({ stereo_half: null });
    // A 16:9 frame defaults to HALF; FULL is a call.
    rerender(<VrViewPicker value={{ projection: 'flat', stereo_layout: 'tb' }} onChange={onChange} frames={[{ width: 1920, height: 1080 }]} />);
    expect(opt('EYES', 'HALF')).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(opt('EYES', 'FULL'));
    expect(onChange).toHaveBeenLastCalledWith({ stereo_half: false });
    // No such row off a flat 3D pick.
    rerender(<VrViewPicker value={{ projection: 'equirect180', stereo_layout: 'sbs' }} onChange={onChange} frames={[{ width: 1920, height: 1080 }]} />);
    expect(screen.queryByRole('radiogroup', { name: 'EYES' })).toBeNull();
  });

  it('hides the EYES and EYE ORDER rows and their note with eyes={false}', () => {
    render(
      <VrViewPicker value={{ projection: 'flat', stereo_layout: 'sbs', eye_order: 'rl' }} onChange={vi.fn()} frames={[{ width: 1920, height: 1080 }]} eyes={false} />,
    );
    expect(screen.getByRole('radiogroup', { name: '3D' })).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'EYES' })).toBeNull();
    expect(screen.queryByRole('radiogroup', { name: 'EYE ORDER' })).toBeNull();
    expect(screen.queryByText(/^HALF:/)).toBeNull();
  });

  it('sends only the row that changed', () => {
    const onChange = vi.fn();
    render(<VrViewPicker value={{ projection: 'flat', stereo_layout: 'mono' }} onChange={onChange} frames={[{ width: 3840, height: 1920 }]} />);
    fireEvent.click(opt('VIEW', '360°'));
    expect(onChange).toHaveBeenLastCalledWith({ projection: 'equirect360' });
    fireEvent.click(opt('3D', 'SBS'));
    expect(onChange).toHaveBeenLastCalledWith({ stereo_layout: 'sbs' });
    // Arrows move within one row.
    opt('3D', '2D').focus();
    fireEvent.keyDown(opt('3D', '2D'), { key: 'ArrowLeft' });
    expect(opt('3D', 'TB')).toHaveFocus();
    expect(onChange).toHaveBeenLastCalledWith({ stereo_layout: 'tb' });
  });

  it('puts the Tab stop on an open option when the picked one is blocked, and the arrows leave it', () => {
    const onChange = vi.fn();
    blocked(onChange);
    expect(opt('3D', 'SBS')).toHaveAttribute('aria-checked', 'true');
    expect(opt('3D', 'SBS')).toHaveAttribute('aria-disabled', 'true');
    expect(opt('3D', 'SBS')).toHaveAccessibleDescription('SBS gives each eye 50×100 px. 3D needs at least 64×64.');
    expect(opt('3D', 'SBS')).toHaveAttribute('tabIndex', '-1');
    expect(opt('3D', '2D')).toHaveAttribute('tabIndex', '0');

    opt('3D', 'SBS').focus();
    fireEvent.keyDown(opt('3D', 'SBS'), { key: 'ArrowRight' });
    expect(opt('3D', '2D')).toHaveFocus();
    expect(onChange).toHaveBeenLastCalledWith({ stereo_layout: 'mono' });
    opt('3D', 'SBS').focus();
    fireEvent.keyDown(opt('3D', 'SBS'), { key: 'End' });
    expect(opt('3D', '2D')).toHaveFocus();
    fireEvent.click(opt('3D', 'TB'));
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalledWith({ stereo_layout: 'tb' });
  });

  it('falls back to 2D when a view pick leaves a blocked 3D pick', () => {
    const onChange = vi.fn();
    blocked(onChange);
    fireEvent.click(opt('VIEW', '180°'));
    expect(onChange).toHaveBeenLastCalledWith({ projection: 'equirect180', stereo_layout: 'mono' });
  });
});
