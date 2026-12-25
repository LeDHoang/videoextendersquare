import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';
import Footer from './Footer.jsx';

afterEach(cleanup);

const renderFooter = () => render(<MemoryRouter><Footer /></MemoryRouter>);

describe('Footer', () => {
  it('is the page contentinfo landmark with the company line and current year', () => {
    renderFooter();
    expect(screen.getByRole('contentinfo')).toBeInTheDocument();
    expect(screen.getByText(`© ${new Date().getFullYear()} ECHO Inc.`, { exact: false })).toBeInTheDocument();
  });

  it('marks the ECHO wordmark to pulse like the logo on hover', () => {
    renderFooter();
    expect(screen.getByText('ECHO')).toHaveClass('sx-wordmark');
    expect(screen.getByText('ECHO')).toHaveAttribute('data-echo', 'ECHO');
    expect(screen.getByText('ECHO').previousElementSibling).toHaveClass('sx-echo-mark');
  });

  it('links home through the brand and to About, the two landing pages, the Terms, Privacy Policy, Community rules, Pricing and Support (the top bar already carries the navigation)', () => {
    renderFooter();
    expect(screen.queryByRole('navigation')).toBeNull();
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(11);
    expect(links[0]).toHaveAttribute('href', '/reels');
    expect(screen.getByRole('link', { name: 'ABOUT' })).toHaveAttribute('href', '/about');
    expect(screen.getByRole('link', { name: 'SHARE VR180 & 360° VIDEO' })).toHaveAttribute('href', '/share-vr180-360-video');
    expect(screen.getByRole('link', { name: 'VR SOCIAL MEDIA' })).toHaveAttribute('href', '/vr-social-media');
    expect(screen.getByRole('link', { name: 'TERMS' })).toHaveAttribute('href', '/terms');
    expect(screen.getByRole('link', { name: 'PRIVACY' })).toHaveAttribute('href', '/privacy');
    expect(screen.getByRole('link', { name: 'RULES' })).toHaveAttribute('href', '/rules');
    expect(screen.getByRole('link', { name: 'CHILD SAFETY' })).toHaveAttribute('href', '/child-safety');
    expect(screen.getByRole('link', { name: 'DELETE ACCOUNT' })).toHaveAttribute('href', '/delete-account');
    expect(screen.getByRole('link', { name: 'PRICING' })).toHaveAttribute('href', '/pricing');
    expect(screen.getByRole('link', { name: 'SUPPORT' })).toHaveAttribute('href', '/support');
  });
});
