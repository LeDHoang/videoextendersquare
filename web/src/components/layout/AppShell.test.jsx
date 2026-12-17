import { act, cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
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
vi.mock('../../hooks/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 'u1' } }) }));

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
