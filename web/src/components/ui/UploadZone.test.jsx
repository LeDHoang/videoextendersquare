import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import UploadZone from './UploadZone.jsx';

afterEach(cleanup);

describe('UploadZone', () => {
  it('hands a drop to onFiles once and keeps it from a drop target around it', () => {
    // The Upload page also takes a drop anywhere on it: a file dropped on
    // the zone must not be added a second time there.
    const onFiles = vi.fn();
    const outer = vi.fn();
    render(<div onDrop={outer}><UploadZone onFiles={onFiles} /></div>);
    const file = new File(['x'], 'a.jpg', { type: 'image/jpeg' });
    fireEvent.drop(screen.getByRole('button', { name: /Upload media/ }), { dataTransfer: { files: [file] } });
    expect(onFiles).toHaveBeenCalledTimes(1);
    expect(onFiles).toHaveBeenCalledWith([file]);
    expect(outer).not.toHaveBeenCalled();
  });
});
