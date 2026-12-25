import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MessageDock from './MessageDock.jsx';

const mocks = vi.hoisted(() => ({ messaging: null }));
vi.mock('../../hooks/AuthContext.jsx', () => ({ useAuth: () => ({ user: { username: 'pat' } }) }));
vi.mock('../../hooks/MessagingContext.jsx', () => ({ useMessaging: () => mocks.messaging }));
vi.mock('./MessagingPanel.jsx', () => ({ default: () => <div>panel</div> }));

function Harness() {
  const [dockOpen, setDockOpen] = useState(false);
  mocks.messaging = {
    unread: { total: 0 },
    dockOpen,
    setDockOpen,
    dockMinimized: false,
    setDockMinimized: () => {},
    selectedId: null,
    loadConversation: () => Promise.resolve(),
  };
  return <MessageDock />;
}

describe('MessageDock focus', () => {
  afterEach(cleanup);

  it('moves focus into the dock on open and back to the launcher on close', async () => {
    const user = userEvent.setup();
    render(<MemoryRouter initialEntries={['/explore']}><Harness /></MemoryRouter>);
    await user.click(screen.getByRole('button', { name: 'MESSAGE, open compact messages' }));
    expect(screen.getByRole('button', { name: /MESSAGES/ })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Close messages' }));
    expect(screen.getByRole('button', { name: 'MESSAGE, open compact messages' })).toHaveFocus();
  });
});
