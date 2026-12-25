import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import ChildSafetyPage from './ChildSafetyPage.jsx';
import DeleteAccountPage from './DeleteAccountPage.jsx';
import { LEGAL } from '../components/legal/LegalKit.jsx';

afterEach(cleanup);

// Both stores link to these pages, so they must work signed out: no session is set up here.
describe('pages the app stores link to', () => {
  it('says how to delete an account, also without signing in, and what is kept', () => {
    render(<MemoryRouter><DeleteAccountPage /></MemoryRouter>);
    expect(screen.getByRole('heading', { level: 1, name: 'DELETE YOUR ACCOUNT' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Profile settings' })).toHaveAttribute('href', '/settings/profile');
    expect(screen.getByRole('link', { name: 'Send us a request' })).toHaveAttribute('href', '/support?category=privacy');
    expect(screen.getByRole('heading', { name: /What we keep/ }).closest('section')).toHaveTextContent('Purchase and credit records');
  });

  it('states the child safety standards, how to report and whom to contact', () => {
    render(<MemoryRouter><ChildSafetyPage /></MemoryRouter>);
    expect(screen.getByRole('heading', { level: 1, name: 'CHILD SAFETY' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'send us the link' })).toHaveAttribute('href', '/support?category=report_content');
    expect(screen.getByRole('heading', { name: /Contact/ }).closest('section')).toHaveTextContent(LEGAL.contactEmail);
  });
});
