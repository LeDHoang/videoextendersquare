import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import GUIDES from '../content/guides.json';
import GuidePage, { GuidesPage } from './GuidePage.jsx';

vi.mock('../hooks/AuthContext.jsx', () => ({ useAuth: () => ({ user: null }) }));
const show = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/guides" element={<GuidesPage />} />
      <Route path="/guides/:slug" element={<GuidePage />} />
    </Routes>
  </MemoryRouter>,
);
afterEach(cleanup);

describe('guides', () => {
  it('lists every guide', () => {
    show('/guides');
    for (const guide of GUIDES) expect(screen.getByRole('link', { name: guide.heading })).toHaveAttribute('href', `/guides/${guide.slug}`);
  });

  it.each(GUIDES)('$slug: shows every part of its text', (guide) => {
    const { container } = show(`/guides/${guide.slug}`);
    expect(screen.getByRole('heading', { level: 1, name: guide.heading })).toBeInTheDocument();
    for (const section of guide.sections) {
      expect(screen.getByRole('heading', { level: 2, name: section.heading })).toBeInTheDocument();
      for (const text of [...(section.paragraphs || []), ...(section.steps || []), ...(section.after || []), ...(section.code ? [section.code] : [])]) {
        expect(container).toHaveTextContent(text);
      }
      for (const row of section.table?.rows || []) for (const text of row) expect(screen.getAllByText(text).length).toBeGreaterThan(0);
      for (const [text, href] of section.links || []) expect(screen.getByRole('link', { name: text })).toHaveAttribute('href', href);
    }
    for (const [question, answer] of guide.faq || []) {
      expect(screen.getByText(question)).toBeInTheDocument();
      expect(screen.getByText(answer)).toBeInTheDocument();
    }
  });

  it('an unknown guide is the not-found page', () => {
    show('/guides/nope');
    expect(screen.queryByRole('link', { name: 'All guides' })).toBeNull();
  });
});
