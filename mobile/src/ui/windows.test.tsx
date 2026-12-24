import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { useState } from 'react';
import { Platform } from 'react-native';
import { ApiError } from '@/api/client';
import { Button } from './Button';
import { ConfirmDialog } from './ConfirmDialog';
import { Menu } from './Menu';
import { Sheet } from './Sheet';
import { ToastProvider, useToast } from './Toast';

jest.mock('react-native-safe-area-context', () => jest.requireActual('react-native-safe-area-context/jest/mock').default);

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());
const settle = () => act(async () => void (await jest.advanceTimersByTimeAsync(1000)));

function Dialog({ onConfirm }: { onConfirm: () => Promise<unknown> }) {
  const [open, setOpen] = useState(true);
  return <ConfirmDialog open={open} onClose={() => setOpen(false)} title="Delete this reel?" confirmLabel="Delete" onConfirm={onConfirm} />;
}

describe('ConfirmDialog', () => {
  it('waits for the promise, ignores Cancel meanwhile, and closes when it resolves', async () => {
    let finish = () => {};
    const onConfirm = jest.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    await render(<Dialog onConfirm={onConfirm} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Delete' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Delete' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
    await settle();
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Delete this reel?')).toBeTruthy();

    await act(async () => finish());
    await settle();
    expect(screen.queryByText('Delete this reel?')).toBeNull();
  });

  it('stays open and shows what the server said when it fails', async () => {
    await render(<Dialog onConfirm={() => Promise.reject(new ApiError('This pack is still in use.', 409))} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Delete' }));
    await settle();
    expect(screen.getByRole('alert')).toHaveTextContent('This pack is still in use.');
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
  });
});

describe('Menu', () => {
  // iOS reports the end of a window itself; elsewhere the overlay does.
  beforeEach(() => void jest.replaceProperty(Platform, 'OS', 'android'));
  afterEach(() => jest.restoreAllMocks());

  it('runs the chosen action once the menu is gone, so it can open the next window', async () => {
    const seen: string[] = [];
    function Page() {
      const [open, setOpen] = useState(true);
      return <Menu open={open} onClose={() => setOpen(false)} title="This reel" items={[{ label: 'Report', onPress: () => seen.push(screen.queryByText('This reel') ? 'too early' : 'after') }]} />;
    }
    await render(<Page />);
    await fireEvent.press(screen.getByRole('button', { name: 'Report' }));
    expect(seen).toEqual([]);
    await settle();
    expect(seen).toEqual(['after']);
  });
});

describe('toast', () => {
  function Say() {
    const toast = useToast();
    return <Button label="Say it" onPress={() => toast('Link copied.')} />;
  }

  it('shows once, in the window that is on top, then goes away', async () => {
    await render(
      <ToastProvider>
        <Say />
        <Sheet open onClose={() => {}} title="Share">
          {null}
        </Sheet>
      </ToastProvider>,
    );
    await fireEvent.press(screen.getByRole('button', { name: 'Say it' }));
    expect(screen.getAllByText('Link copied.')).toHaveLength(1);
    await act(async () => void (await jest.advanceTimersByTimeAsync(4500)));
    expect(screen.queryByText('Link copied.')).toBeNull();
  });
});
