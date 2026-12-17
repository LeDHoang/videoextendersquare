import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('./HeaderBar.jsx', () => ({ default: () => null }));
vi.mock('./Sidebar.jsx', () => ({ default: () => null }));
vi.mock('./Footer.jsx', () => ({ default: () => null }));
vi.mock('./MobileBottomNav.jsx', () => ({ default: () => null }));
vi.mock('../messaging/MessageDock.jsx', () => ({ default: () => null }));
vi.mock('../messaging/ReelShareDialog.jsx', () => ({ default: () => <div data-testid="share-dialog" /> }));
vi.mock('../../hooks/HealthContext.jsx', () => ({
  HealthProvider: ({ children }) => children,
  useHealthContext: () => ({}),
}));
vi.mock('../../hooks/ConfigContext.jsx', () => ({
  ConfigProvider: ({ children }) => children,
  useConfigContext: () => ({ config: {}, setModels: () => {} }),
}));
vi.mock('../../hooks/MessagingContext.jsx', () => ({ MessagingProvider: ({ children }) => children }));
const authState = vi.hoisted(() => ({ value: { user: { id: 'u1' } } }));
vi.mock('../../hooks/AuthContext.jsx', () => ({ useAuth: () => authState.value }));

import AppShell from './AppShell.jsx';

afterEach(cleanup);

const renderAt = (path) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<AppShell />}>
          <Route path="*" element={<div />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

describe('AppShell when ECHO cannot be reached', () => {
  afterEach(() => { authState.value = { user: { id: 'u1' } }; });

  it('shows a quiet note while the account check keeps retrying', () => {
    authState.value = { user: { id: 'u1' }, unreachable: true };
    renderAt('/explore');
    expect(screen.getByRole('status')).toHaveTextContent('CAN’T REACH ECHO · RETRYING');
  });

  it('shows nothing while ECHO answers', () => {
    renderAt('/explore');
    expect(screen.queryByText(/CAN’T REACH ECHO/)).toBeNull();
  });
});

describe('AppShell share dialog', () => {
  it('keeps the share dialog in the phone CSS fullscreen player, so Share still opens', () => {
    renderAt('/reels');
    act(() => { window.dispatchEvent(new Event('echo:fullscreen-enter')); });
    expect(screen.getByTestId('share-dialog')).toBeInTheDocument();
  });

  it('drops it in VR, where the headset shell shows its own share sheet', () => {
    renderAt('/reels');
    act(() => { window.dispatchEvent(new Event('echo:vr-enter')); });
    expect(screen.queryByTestId('share-dialog')).toBeNull();
  });
});

describe('AppShell scroll on navigation', () => {
  it('opens a new page at the top instead of at the last page\'s scroll', () => {
    const scrollTo = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    let go;
    const Grab = () => { go = useNavigate(); return null; };
    render(
      <MemoryRouter initialEntries={['/explore']}>
        <Routes>
          <Route element={<AppShell />}>
            <Route path="*" element={<Grab />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    scrollTo.mockClear();
    act(() => { go('/upload'); });
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    scrollTo.mockClear();
    act(() => { go(-1); });
    expect(scrollTo).not.toHaveBeenCalled();
    scrollTo.mockRestore();
  });
});
