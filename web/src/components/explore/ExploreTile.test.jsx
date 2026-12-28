import { act, cleanup, createEvent, fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ExploreTile from './ExploreTile.jsx';

const video = (extra = {}) => ({
  path: 'a.mp4',
  url: '/media/a.mp4',
  preview_url: '/media/a-explore.mp4',
  media_type: 'video',
  title: 'Reel A',
  filename: 'a.mp4',
  duration_ms: 14967,
  likes: 0,
  views: 0,
  ...extra,
});

function renderTile(props = {}) {
  return render(<MemoryRouter><ExploreTile video={video()} onOpen={() => {}} {...props} /></MemoryRouter>);
}

describe('ExploreTile image kind chip', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows no kind chip on a plain video reel', () => {
    const { container } = renderTile();
    expect(container.querySelector('.sx-explore-kind')).toBeNull();
  });

  it('labels a multi-image post with its image count', () => {
    const images = [{ url: 'a' }, { url: 'b' }, { url: 'c' }];
    const { container } = renderTile({ video: video({ media_type: 'image', poster_url: '/p.jpg', images }) });
    expect(container.querySelector('.sx-explore-kind')).toHaveTextContent(/^3$/);
    expect(container.querySelector('.sx-explore-kind [aria-label="3 images"] .sx-explore-kind-icon')).not.toBeNull();
  });

  it('marks a badge that only repeats the page tag, so phones can drop it', () => {
    const { container } = renderTile({ contextTag: 'cinematic' });
    expect(container.querySelector('.sx-explore-kind')).toHaveTextContent('#cinematic');
    expect(container.querySelector('.sx-explore-kind').hasAttribute('data-context-only')).toBe(true);
    cleanup();
    const stereo = renderTile({ contextTag: 'cinematic', video: video({ stereo_layout: 'sbs', stereo_crop: false }) });
    expect(stereo.container.querySelector('.sx-explore-kind').hasAttribute('data-context-only')).toBe(false);
  });
});

describe('ExploreTile autoplay', () => {
  let observers;
  let play;
  let pause;
  let started;

  beforeEach(() => {
    observers = [];
    vi.stubGlobal('IntersectionObserver', class {
      constructor(cb) { this.cb = cb; observers.push(this); }
      observe() {}
      disconnect() {}
    });
    started = 0;
    // Like a browser: a <video> with no source rejects play() instead of starting.
    play = vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(function () {
      if (!this.getAttribute('src')) return Promise.reject(new DOMException('no source', 'NotSupportedError'));
      started += 1;
      Object.defineProperty(this, 'paused', { value: false, configurable: true });
      return Promise.resolve();
    });
    pause = vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    play.mockRestore();
    pause.mockRestore();
    vi.unstubAllGlobals();
  });

  const show = () => act(() => { observers.forEach((o) => o.cb([{ isIntersecting: true }])); });

  it('plays a tile that is already visible when it mounts, once its source is attached', () => {
    const { container } = renderTile();
    show();
    expect(container.querySelector('video')).toHaveAttribute('src', '/media/a-explore.mp4');
    expect(started).toBe(1);
  });

  it('retries when the browser reports the media ready after an earlier attempt could not play', () => {
    const { container } = renderTile();
    show();
    const el = container.querySelector('video');
    Object.defineProperty(el, 'paused', { value: true, configurable: true });
    act(() => { fireEvent.canPlay(el); });
    expect(started).toBe(2);
  });

  it('plays again from the original file when the preview fails to load', () => {
    const { container } = renderTile();
    show();
    const el = container.querySelector('video');
    Object.defineProperty(el, 'paused', { value: true, configurable: true });
    act(() => { fireEvent.error(el); });
    expect(el).toHaveAttribute('src', '/media/a.mp4');
    expect(started).toBe(2);
  });

  it('names the post by its title, not its file, when neither file plays', () => {
    const { container } = renderTile();
    show();
    act(() => { fireEvent.error(container.querySelector('video')); });
    act(() => { fireEvent.error(container.querySelector('video')); });
    expect(container.querySelector('.sx-explore-fallback')).toHaveTextContent('Reel A');
    expect(container.querySelector('.sx-explore-fallback')).not.toHaveTextContent('a.mp4');
  });

  it('does not play a tile that has not scrolled into view', () => {
    const { container } = renderTile();
    act(() => { observers.forEach((o) => o.cb([{ isIntersecting: false }])); });
    act(() => { fireEvent.canPlay(container.querySelector('video')); });
    expect(play).not.toHaveBeenCalled();
  });
});

describe('ExploreTile 3D posts', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('tags stereo posts as 3D and plays their 2D preview uncropped', () => {
    const { container } = renderTile({ video: video({ stereo_layout: 'sbs', stereo_crop: false, url: '/media/a-mono.mp4' }) });
    expect(container.querySelector('.sx-explore-kind').textContent).toBe('3D');
    expect(container.querySelector('video').className).toBe('sx-explore-video');
  });

  it('crops legacy stereo files without a 2D rendition to the left eye', () => {
    const { container } = renderTile({
      video: video({ stereo_layout: 'tb', stereo_crop: true, poster_url: '/media/a-poster.jpg', media_type: 'image', images: [{}, {}] }),
    });
    expect(container.querySelector('.sx-explore-kind')).toHaveTextContent(/^2 · 3D$/);
    expect(container.querySelector('img').className).toContain('sx-stereo-crop-tb');
  });

  it('keeps mono tiles unbadged', () => {
    const { container } = renderTile({ video: video({ stereo_layout: 'mono' }) });
    expect(container.querySelector('.sx-explore-kind')).toBeNull();
  });

  it('names 3D posts as 3D for screen readers', () => {
    const { getByRole } = renderTile({ video: video({ stereo_layout: 'sbs' }) });
    expect(getByRole('button', { name: 'Open Reel A (3D) in Reels player' })).toBeInTheDocument();
    cleanup();
    const mono = renderTile({ video: video({ stereo_layout: 'mono' }) });
    expect(mono.getByRole('button', { name: 'Open Reel A in Reels player' })).toBeInTheDocument();
  });
});

describe('ExploreTile video loading', () => {
  let observers;

  beforeEach(() => {
    observers = [];
    vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback, options) { this.callback = callback; this.options = options; observers.push(this); }
      observe() {}
      disconnect() {}
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const fire = (observer, isIntersecting = true) => act(() => { observer.callback([{ isIntersecting }]); });
  const near = (index) => observers.filter((o) => o.options.rootMargin === '300px')[index];
  const visible = (index) => observers.filter((o) => o.options.rootMargin === '0px')[index];

  function renderTiles(count, extra = () => ({})) {
    return render(
      <MemoryRouter>
        {Array.from({ length: count }, (_, i) => (
          <ExploreTile key={i} video={video({ path: i + '.mp4', url: '/media/' + i + '.mp4', preview_url: '/media/' + i + '-explore.mp4', ...extra(i) })} onOpen={() => {}} />
        ))}
      </MemoryRouter>,
    );
  }

  const sources = (container) => [...container.querySelectorAll('video')].map((el) => el.getAttribute('src'));

  it('loads the picture of a tile only within 300px of the screen', () => {
    const { container } = renderTiles(2, (i) => ({ poster_url: '/media/' + i + '.jpg' }));
    fire(near(0));
    fire(near(1), false);
    expect([...container.querySelectorAll('img')].map((el) => el.getAttribute('src'))).toEqual(['/media/0.jpg', null]);
  });

  it('leaves the other pictures to the browser once the first ones had their time', () => {
    vi.useFakeTimers();
    try {
      const { container } = renderTiles(1, () => ({ poster_url: '/media/0.jpg' }));
      const picture = container.querySelector('img');
      expect(picture.getAttribute('src')).toBeNull();
      act(() => { vi.advanceTimersByTime(2000); });
      expect(picture.getAttribute('src')).toBe('/media/0.jpg');
      expect(picture.getAttribute('loading')).toBe('lazy');
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads no preview for a tile that is off screen', () => {
    const { container } = renderTiles(2);
    fire(visible(0));
    fire(near(1));
    fire(visible(1), false);
    act(() => { fireEvent.loadedData(container.querySelectorAll('video')[0]); });
    expect(sources(container)).toEqual(['/media/0-explore.mp4', null]);
  });

  it('loads the previews on screen one after the other, from the top', () => {
    const { container } = renderTiles(3);
    for (let i = 0; i < 3; i += 1) fire(visible(i));
    expect(sources(container)).toEqual(['/media/0-explore.mp4', null, null]);
    act(() => { fireEvent.loadedMetadata(container.querySelectorAll('video')[0]); });
    expect(sources(container)[1]).toBeNull();
    act(() => { fireEvent.loadedData(container.querySelectorAll('video')[0]); });
    expect(sources(container)).toEqual(['/media/0-explore.mp4', '/media/1-explore.mp4', null]);
  });

  it('gives the turn of a tile that leaves the screen to the next one', () => {
    const { container } = renderTiles(3);
    for (let i = 0; i < 3; i += 1) fire(visible(i));
    fire(visible(1), false);
    fire(visible(0), false);
    expect(sources(container)).toEqual(['/media/0-explore.mp4', null, '/media/2-explore.mp4']);
    fire(visible(1));
    act(() => { fireEvent.loadedData(container.querySelectorAll('video')[2]); });
    expect(sources(container)[1]).toBe('/media/1-explore.mp4');
  });

  it('shows only the poster under reduced motion', () => {
    vi.stubGlobal('matchMedia', (query) => ({ matches: query.includes('reduce'), addEventListener() {}, removeEventListener() {} }));
    const { container } = renderTiles(1, () => ({ poster_url: '/media/0.jpg' }));
    fire(visible(0));
    expect(sources(container)).toEqual([null]);
  });
});

describe('ExploreTile private posts', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('badges a private post as PRIVATE', () => {
    const { container } = renderTile({ video: video({ visibility: 'private' }) });
    expect(container.querySelector('.sx-explore-kind')).toHaveTextContent('PRIVATE');
  });

  it('leaves a public post without the PRIVATE badge', () => {
    const { container } = renderTile({ video: video({ visibility: 'public' }) });
    expect(container).not.toHaveTextContent('PRIVATE');
  });
});

describe('ExploreTile creator button', () => {
  beforeEach(() => { vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} }); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  it('names the creator button by the handle, which phones hide', () => {
    const { getByRole } = renderTile({ video: video({ creator: { username: 'auravibe', avatar_url: '/a.jpg' } }) });
    expect(getByRole('button', { name: 'Open @auravibe' })).toBeInTheDocument();
  });
});

describe('ExploreTile opening', () => {
  beforeEach(() => { vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} }); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  const post = (extra) => video({ post_id: 'p 1', creator: { username: 'kira' }, location: { city: 'Hanoi' }, ...extra });

  it('holds no control inside another: the link and the chips are siblings', () => {
    const { container, getByRole } = renderTile({ video: post(), onEdit() {}, onDelete() {}, onShare() {} });
    const tile = container.querySelector('.sx-explore-tile');
    expect(tile).not.toHaveAttribute('role');
    expect(tile).not.toHaveAttribute('tabindex');
    expect(container.querySelector('a a, a button, button a, button button, [role="button"] button')).toBeNull();
    expect(container.querySelectorAll('button')).toHaveLength(5);
    expect(getByRole('link', { name: 'Open Reel A in Reels player' })).toHaveAttribute('href', '/reels/p%201');
  });

  it('opens on a plain click and on Space, and leaves modified clicks to the browser', () => {
    const onOpen = vi.fn();
    const item = post();
    const { getByRole } = renderTile({ video: item, onOpen });
    const link = getByRole('link', { name: /Open Reel A/ });
    const click = createEvent.click(link);
    fireEvent(link, click);
    expect(click.defaultPrevented).toBe(true);
    fireEvent.keyDown(link, { key: ' ' });
    expect(onOpen.mock.calls).toEqual([[item], [item]]);
    for (const modifier of ['metaKey', 'ctrlKey', 'shiftKey']) {
      const newTab = createEvent.click(link, { [modifier]: true });
      link.addEventListener('click', (event) => event.preventDefault(), { once: true }); // jsdom cannot navigate
      fireEvent(link, newTab);
    }
    expect(onOpen).toHaveBeenCalledTimes(2);
  });

  it('the chips do their own work and never open the post', () => {
    const calls = { onOpen: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(), onShare: vi.fn() };
    const { getByRole } = renderTile({ video: post(), ...calls });
    fireEvent.click(getByRole('button', { name: 'Edit Reel A' }));
    fireEvent.click(getByRole('button', { name: 'Delete Reel A' }));
    fireEvent.click(getByRole('button', { name: 'Share Reel A' }));
    fireEvent.click(getByRole('button', { name: 'Open @kira' }));
    expect(calls.onEdit).toHaveBeenCalledTimes(1);
    expect(calls.onDelete).toHaveBeenCalledTimes(1);
    expect(calls.onShare).toHaveBeenCalledTimes(1);
    expect(calls.onOpen).not.toHaveBeenCalled();
  });

  it('links a profile post by its id, and opens a library file, which has no address, with a button', () => {
    const profile = renderTile({ video: video({ id: 'x9' }) });
    expect(profile.getByRole('link', { name: /Open Reel A/ })).toHaveAttribute('href', '/reels/x9');
    cleanup();
    const onOpen = vi.fn();
    const library = renderTile({ onOpen });
    fireEvent.click(library.getByRole('button', { name: 'Open Reel A in Reels player' }));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });
});
