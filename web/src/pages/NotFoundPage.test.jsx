import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import NotFoundPage from './NotFoundPage.jsx';

describe('NotFoundPage', () => {
  afterEach(cleanup);

  it('has a level-one heading for screen readers', () => {
    render(<MemoryRouter initialEntries={['/settings']}><NotFoundPage /></MemoryRouter>);
    expect(screen.getByRole('heading', { level: 1, name: 'PAGE NOT FOUND' })).toBeTruthy();
    expect(screen.getByText('/settings')).toBeTruthy();
  });
});
