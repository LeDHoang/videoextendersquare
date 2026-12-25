import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../api/client.js';
import ExploreTile, { formatCompactCount } from '../components/explore/ExploreTile.jsx';
import { DensityToggle, gridClassName, useGridDensity } from '../components/explore/ExploreChrome.jsx';
import PackTile, { packCoverMembers } from '../components/packs/PackTile.jsx';
import ReportDialog from '../components/ReportDialog.jsx';
import { Button, Field, Tabs, ToggleRow } from '../components/ui/controls.jsx';
import Dialog from '../components/ui/Dialog.jsx';
import IconButton from '../components/ui/IconButton.jsx';
import RichText from '../components/ui/RichText.jsx';
import { profilePostUrl } from '../utils/profileLinks.js';
import { stereoLayout, suggestedStereo } from '../utils/mediaFormat.js';
import VrViewPicker from '../components/ui/VrViewPicker.jsx';
import { EmptyState, Mono } from '../components/ui/primitives.jsx';
import { ExploreGridSkeleton } from '../components/ui/Skeleton.jsx';
import LoadFailed from '../components/ui/LoadFailed.jsx';
import { useToast } from '../components/ui/Toast.jsx';
import { EditIcon, IndustrialCreditsIcon, MoreIcon, ShareIcon } from '../components/icons/index.jsx';
import useExplorePreviews from '../hooks/useExplorePreviews.js';
import { useAuth } from '../hooks/AuthContext.jsx';
import { useMessaging } from '../hooks/MessagingContext.jsx';
import { useConfigContext } from '../hooks/ConfigContext.jsx';
import useMasonry from '../hooks/useMasonry.js';
import { tileAspect } from '../utils/aspect.js';

const TABS = [
  ['all', 'ALL POSTS'],
  ['video', 'REELS'],
  ['image', 'PHOTOS'],
  ['packs', 'PACKS'],
];
const PUBLIC_TABS = TABS.map(([value]) => value);
const SORTS = [
  { label: 'NEWEST FIRST', value: 'newest' },
  { label: 'MOST VIEWED', value: 'views' },
  { label: 'MOST LIKED', value: 'likes' },
];
const HIGHLIGHT_LIMIT = 12;
const NO_POSTS = [];

function joinedLabel(iso) {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return 'JOINED ' + date.toLocaleDateString('en-US', { month: 'short', year: 'numeric' }).toUpperCase();
}

function highlightCover(pack) {
  const post = packCoverMembers(pack)[0];
  if (!post) return pack?.cover_url || '';
  return post.poster_url || post.preview_url || (post.media_type === 'image' ? post.url : '') || pack?.cover_url || '';
}

function Avatar({ user, large = false }) {
  const label = (user?.display_name || user?.username || '?').trim();
  return (
    <span
      className={'sx-profile-avatar' + (large ? ' sx-profile-avatar--large' : '')}
      style={{ backgroundColor: user?.avatar_color || 'var(--sx-accent)' }}
      aria-hidden="true"
    >
      {user?.avatar_url ? <img src={user.avatar_url} alt="" /> : label.slice(0, 2).toUpperCase()}
    </span>
  );
}

function PeopleDialog({ title, username, kind, onClose }) {
  const [rows, setRows] = useState(null);
  const [cursor, setCursor] = useState(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async (nextCursor = null, append = false) => {
    if (append) setLoadingMore(true);
    else setFailed(false);
    try {
      const result = await api.get('/api/users/' + encodeURIComponent(username) + '/' + kind, {
        cursor: nextCursor,
        limit: 24,
      });
      setRows((current) => append ? (current || []).concat(result.users || []) : result.users || []);
      setCursor(result.next_cursor || null);
    } catch {
      if (!append) {
        setRows([]);
        setFailed(true);
      }
    } finally {
      setLoadingMore(false);
    }
  }, [username, kind]);

  useEffect(() => {
    setRows(null);
    setCursor(null);
    load();
  }, [load]);

  return (
    <Dialog className="sx-modal-backdrop" aria-label={title} onClose={onClose}>
      <section className="sx-people-dialog">
        <div className="sx-people-dialog-head">
          <strong>{title}</strong>
          <IconButton variant="plain" label="Close" data-dialog-close onClick={onClose}>×</IconButton>
        </div>
        <div className="sx-people-list">
          {rows === null ? <span>LOADING…</span> : rows.map((person) => (
            <Link key={person.id} to={'/profile/' + person.username} onClick={onClose}>
              <Avatar user={person} />
              <span><strong>{person.username}</strong><small>{person.display_name}</small></span>
            </Link>
          ))}
          {failed ? (
            <>
              <span role="alert">COULD NOT LOAD THIS LIST</span>
              <button type="button" className="sx-people-more" onClick={() => { setRows(null); load(); }}>RETRY</button>
            </>
          ) : rows?.length === 0 ? <span>NO USERS YET</span> : null}
          {cursor ? (
            <button type="button" className="sx-people-more" disabled={loadingMore} onClick={() => load(cursor, true)}>
              {loadingMore ? 'LOADING…' : 'LOAD MORE'}
            </button>
          ) : null}
        </div>
      </section>
    </Dialog>
  );
}

export default function ProfilePage() {
  const { username = '' } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get('tab') || 'all';
  const { user: viewer } = useAuth();
  const messaging = useMessaging();
  const toast = useToast();
  const { config } = useConfigContext();
  const packCreationEnabled = config?.features?.reel_packs?.creation !== false;
  const packDiscoveryEnabled = config?.features?.reel_packs?.discovery !== false;
  const [profile, setProfile] = useState(null);
  const [items, setItems] = useState([]);
  // The owner's dual-fisheye posts not published yet: converting, or failed.
  const [pending, setPending] = useState([]);
  const [highlights, setHighlights] = useState([]);
  const [savedKind, setSavedKind] = useState('reels');
  const [sort, setSort] = useState('newest');
  const [density, setDensity] = useGridDensity();
  const [cursor, setCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  // The first page of the grid failed: say so, with RETRY, instead of "no posts".
  const [postsError, setPostsError] = useState(null);
  const [editError, setEditError] = useState('');
  const [reportOpen, setReportOpen] = useState(false);
  const [dialog, setDialog] = useState('');
  const [followBusy, setFollowBusy] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState('');
  const [editing, setEditing] = useState(null);
  const [editForm, setEditForm] = useState({ title: '', caption: '', tags: '', visibility: 'public', comments_enabled: true });

  // The active tab is derived from the URL. SAVED is private: it resolves to
  // a real tab only when the viewer is looking at their own profile, so a
  // crafted ?tab=saved on someone else's profile falls back to ALL POSTS and
  // never issues a saved-content request.
  const isOwner = !!profile?.is_me;
  const tab = requestedTab === 'saved'
    ? (isOwner ? 'saved' : 'all')
    : PUBLIC_TABS.includes(requestedTab) ? requestedTab : 'all';
  const savedPacks = tab === 'saved' && savedKind === 'packs';
  const packGrid = tab === 'packs' || savedPacks;

  // Same gallery pipeline as the Explore page: tiles paint instantly from
  // posters while missing previews/posters are generated in the background.
  const { items: galleryItems, previewMessage } = useExplorePreviews(packGrid ? NO_POSTS : items);
  const masonryRef = useMasonry(packGrid ? [] : galleryItems.map((post) => ({ key: post.id, aspect: tileAspect(post) })), density);

  const loadProfile = useCallback(async () => {
    setError('');
    try {
      const result = await api.get('/api/users/' + encodeURIComponent(username));
      setProfile(result.user);
    } catch (requestError) {
      setError(requestError.message || 'Profile not found.');
    }
  }, [username]);

  const loadPosts = useCallback(async (nextCursor = null, append = false) => {
    if (append) setLoadingMore(true);
    else {
      setLoading(true);
      setPostsError(null);
    }
    try {
      const result = tab === 'packs'
        ? await api.get('/api/users/' + encodeURIComponent(username) + '/packs')
        : savedPacks
          ? await api.get('/api/users/me/saved-packs', { offset: nextCursor || 0, limit: 24 })
          : tab === 'saved'
            ? await api.get('/api/users/me/saved', { cursor: nextCursor, limit: 24 })
            : await api.get('/api/users/' + encodeURIComponent(username) + '/posts', {
              media: tab,
              sort,
              cursor: nextCursor,
              limit: 24,
            });
      setItems((current) => append ? current.concat(result.items || []) : result.items || []);
      if (!append) setPending(result.pending || []);
      setCursor(result.next_cursor ?? result.next_offset ?? null);
    } catch (requestError) {
      if (append) setError(requestError.message || 'Could not load posts.');
      else {
        setItems([]);
        setPostsError(requestError);
      }
    } finally {
      setLoading(false);
      setLoadingMore(false);
    }
  }, [username, tab, savedPacks, sort]);

  // Reload the profile when the route user or the signed-in account changes
  // (login/logout flips is_me and therefore what the viewer may see).
  useEffect(() => {
    setProfile(null);
    setItems([]);
    setHighlights([]);
    setCursor(null);
    setLoading(true);
    setSavedKind('reels');
    setSort('newest');
    loadProfile();
  }, [username, viewer?.id, loadProfile]);

  useEffect(() => {
    if (!profile) return;
    setItems([]);
    setCursor(null);
    setError('');
    loadPosts();
  }, [profile?.id, tab, savedPacks, sort, loadPosts]);

  // A video post stays hidden until the media worker has made its copies. While
  // one is getting ready, ask every few seconds; once it is live, its tile joins
  // the grid and the post count updates, with no reload.
  const gettingReady = pending.some((post) => post.processing);
  const postsTab = !packGrid && tab !== 'saved';
  useEffect(() => {
    if (!gettingReady || !postsTab || !profile?.username) return undefined;
    let alive = true;
    const timer = setInterval(async () => {
      try {
        const result = await api.get('/api/users/' + encodeURIComponent(profile.username) + '/posts', {
          media: tab, sort, cursor: null, limit: 24,
        });
        if (!alive) return;
        const nextPending = result.pending || [];
        setPending(nextPending);
        const waiting = new Set(nextPending.map((post) => post.id));
        if (pending.some((post) => post.processing && !waiting.has(post.id))) {
          const fresh = result.items || [];
          const ids = new Set(fresh.map((item) => item.id));
          setItems((current) => fresh.concat(current.filter((item) => !ids.has(item.id))));
          const updated = await api.get('/api/users/' + encodeURIComponent(profile.username));
          if (alive) setProfile(updated.user);
        }
      } catch {
        // Try again on the next tick.
      }
    }, 3000);
    return () => { alive = false; clearInterval(timer); };
  }, [gettingReady, postsTab, profile?.username, tab, sort, pending]);

  // Reel Packs double as the profile "highlights" strip.
  useEffect(() => {
    if (!profile?.id || !(packDiscoveryEnabled || profile.is_me)) {
      setHighlights([]);
      return undefined;
    }
    let alive = true;
    api.get('/api/users/' + encodeURIComponent(profile.username) + '/packs')
      .then((result) => {
        if (alive) setHighlights((result.items || []).filter((pack) => pack.status === 'published'));
      })
      .catch(() => { if (alive) setHighlights([]); });
    return () => { alive = false; };
  }, [profile?.id, profile?.username, profile?.is_me, packDiscoveryEnabled]);

  const selectTab = (value) => {
    const next = new URLSearchParams(searchParams);
    if (value === 'all') next.delete('tab');
    else next.set('tab', value);
    setSearchParams(next, { replace: true });
  };

  const selectSavedKind = (value) => {
    if (value === savedKind) return;
    setSavedKind(value);
  };

  const shareProfile = async () => {
    const url = window.location.origin + '/profile/' + encodeURIComponent(profile.username);
    if (navigator.share) {
      try {
        await navigator.share({ title: '@' + profile.username + ' on ECHO', url });
        return;
      } catch (shareError) {
        // Cancelling the share sheet is a choice, not a failure.
        if (shareError?.name === 'AbortError') return;
      }
    }
    try {
      await navigator.clipboard.writeText(url);
      toast('Link copied.');
    } catch {
      // Nothing was copied: show the link to copy by hand, and claim nothing.
      window.prompt('Copy profile link', url);
    }
  };

  const toggleFollow = async () => {
    if (followBusy) return;
    if (!viewer) {
      try {
        sessionStorage.setItem('echo:pending-action', JSON.stringify({
          kind: 'follow',
          username,
          created_at: Date.now(),
        }));
      } catch {
        // Continue to authentication even if storage is unavailable.
      }
      navigate('/login?next=' + encodeURIComponent('/profile/' + username));
      return;
    }
    const wasFollowing = profile.is_following;
    setFollowBusy(true);
    setProfile((current) => ({
      ...current,
      is_following: !wasFollowing,
      follower_count: Math.max(0, current.follower_count + (wasFollowing ? -1 : 1)),
    }));
    try {
      const result = wasFollowing
        ? await api.delete('/api/users/' + encodeURIComponent(username) + '/follow')
        : await api.put('/api/users/' + encodeURIComponent(username) + '/follow');
      setProfile((current) => ({ ...current, is_following: result.following, follower_count: result.follower_count }));
    } catch (requestError) {
      setProfile((current) => ({
        ...current,
        is_following: wasFollowing,
        follower_count: Math.max(0, current.follower_count + (wasFollowing ? 1 : -1)),
      }));
      setError(requestError.message || 'Could not update follow status.');
    } finally {
      setFollowBusy(false);
    }
  };

  const openPost = (post) => {
    navigate(profilePostUrl(post, profile.username, tab));
  };

  const updatePack = (updated) => {
    setItems((current) => current.map((item) => item.id === updated.id ? updated : item));
  };

  const beginEditPost = (post) => {
    setEditing(post);
    setEditError('');
    setEditForm({
      title: post.title || '',
      caption: post.caption || '',
      tags: (post.tags || []).join(', '),
      visibility: post.visibility || 'public',
      comments_enabled: post.comments_enabled !== false,
      projection: post.projection || 'flat',
      stereo_layout: stereoLayout(post),
      stereo_half: post.stereo_half ?? null,
    });
  };

  const saveEditedPost = async () => {
    if (!editing) return;
    setActionBusy(editing.id);
    setEditError('');
    try {
      const result = await api.patch('/api/posts/' + encodeURIComponent(editing.id), {
        title: editForm.title,
        caption: editForm.caption,
        tags: editForm.tags.split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 5),
        visibility: editForm.visibility,
        comments_enabled: editForm.comments_enabled,
        ...(editForm.projection !== (editing.projection || 'flat') ? { projection: editForm.projection } : {}),
        ...(editForm.stereo_layout !== stereoLayout(editing) ? { stereo_layout: editForm.stereo_layout } : {}),
        ...(editForm.stereo_half !== (editing.stereo_half ?? null)
          ? { stereo_half: editForm.stereo_half === null ? 'auto' : editForm.stereo_half ? 'half' : 'full' } : {}),
      });
      setItems((current) => current.map((item) => item.id === editing.id ? { ...item, ...result.post } : item));
      setEditing(null);
    } catch (requestError) {
      setEditError(requestError.message || 'Could not update post.');
    } finally {
      setActionBusy('');
    }
  };

  const deletePost = async (post) => {
    if (!window.confirm('Delete this post? This cannot be undone from the profile.')) return;
    setActionBusy(post.id);
    setError('');
    try {
      await api.delete('/api/posts/' + encodeURIComponent(post.id));
      setItems((current) => current.filter((item) => item.id !== post.id));
      setProfile((current) => ({ ...current, post_count: Math.max(0, current.post_count - 1) }));
    } catch (requestError) {
      setError(requestError.message || 'Could not delete post.');
    } finally {
      setActionBusy('');
    }
  };

  const deletePending = async (post) => {
    if (!window.confirm('Delete this post? This cannot be undone.')) return;
    setActionBusy(post.id);
    setError('');
    try {
      await api.delete('/api/posts/' + encodeURIComponent(post.id));
      setPending((current) => current.filter((item) => item.id !== post.id));
    } catch (requestError) {
      setError(requestError.message || 'Could not delete post.');
    } finally {
      setActionBusy('');
    }
  };

  const reportProfile = () => {
    if (!viewer) {
      navigate('/login?next=' + encodeURIComponent('/profile/' + username));
      return;
    }
    setReportOpen(true);
  };

  const submitProfileReport = async ({ reason, details }) => {
    await api.post('/api/reports', { target_type: 'user', target_id: profile.id, reason, details });
    toast('Report submitted. Thank you — our moderators will review it.');
  };

  const blockProfile = async () => {
    if (!viewer) {
      navigate('/login?next=' + encodeURIComponent('/profile/' + username));
      return;
    }
    if (!window.confirm('Block @' + profile.username + '? You will no longer see each other’s content.')) return;
    try {
      await api.put('/api/users/' + encodeURIComponent(profile.username) + '/block');
      navigate('/reels');
    } catch (requestError) {
      setError(requestError.message || 'Could not block this profile.');
    }
  };

  if (error && !profile) {
    return (
      <EmptyState title="PROFILE UNAVAILABLE" text={error} hint={'@' + username}>
        <Button as={Link} to="/explore">BACK TO EXPLORE</Button>
      </EmptyState>
    );
  }

  return (
    <div className="sx-wide-page">
      {profile ? (
        <>
          <section className="sx-pf-hero" aria-label="Creator profile">
            <div className="sx-pf-hero-main">
              <Avatar user={profile} large />
              <div className="sx-pf-identity">
                <div className="sx-pf-namerow">
                  <h1 className="sx-pf-name">{profile.display_name || profile.username}</h1>
                  {profile.account_type !== 'real' ? <span className="sx-profile-demo">DEMO PROFILE</span> : null}
                </div>
                <p className="sx-pf-handle">
                  @{profile.username}
                  {joinedLabel(profile.created_at) ? <span> · {joinedLabel(profile.created_at)}</span> : null}
                </p>
                {profile.bio ? <p className="sx-pf-bio"><RichText text={profile.bio} /></p> : null}
                {profile.website ? (
                  <a className="sx-pf-link" href={profile.website} target="_blank" rel="noreferrer noopener">
                    {profile.website.replace(/^https?:\/\//, '')} ↗
                  </a>
                ) : null}
              </div>
            </div>
            <div className="sx-pf-actions">
              {profile.is_me ? (
                <>
                  <button type="button" className="sx-xh-btn sx-xh-btn--primary sx-pf-icon-btn" onClick={() => navigate('/settings/profile')} aria-label="Edit profile" title="Edit profile">
                    <EditIcon className="sx-pf-icon" />
                  </button>
                  {/* Credits are private to the account owner: this button only renders on your own profile. */}
                  <button type="button" className="sx-xh-btn sx-pf-icon-btn" onClick={() => navigate('/wallet')} aria-label="Credits" title="Credits">
                    <IndustrialCreditsIcon className="sx-pf-icon" />
                  </button>
                  <button type="button" className="sx-xh-btn sx-pf-icon-btn" onClick={shareProfile} aria-label="Share profile" title="Share profile">
                    <ShareIcon className="sx-pf-icon" />
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={'sx-xh-btn' + (profile.is_following ? '' : ' sx-xh-btn--primary')}
                    disabled={followBusy}
                    aria-pressed={profile.is_following}
                    onClick={toggleFollow}
                  >
                    {followBusy ? '…' : profile.is_following ? 'FOLLOWING' : 'FOLLOW +'}
                  </button>
                  <button type="button" className="sx-xh-btn" onClick={() => navigate('/messages?user=' + encodeURIComponent(profile.username))}>MESSAGE</button>
                  <button type="button" className="sx-xh-btn sx-pf-icon-btn" onClick={shareProfile} aria-label="Share profile" title="Share profile">
                    <ShareIcon className="sx-pf-icon" />
                  </button>
                  {/* Phones keep one row of actions: REPORT and BLOCK sit behind a More key there (CSS). */}
                  <button
                    type="button"
                    className="sx-xh-btn sx-pf-icon-btn sx-pf-more-toggle"
                    aria-expanded={moreOpen}
                    aria-controls="sx-pf-more"
                    aria-label="More actions"
                    title="More actions"
                    onClick={() => setMoreOpen((open) => !open)}
                  >
                    <MoreIcon className="sx-pf-icon" />
                  </button>
                  <div id="sx-pf-more" className={'sx-pf-more' + (moreOpen ? ' sx-open' : '')}>
                    <button type="button" className="sx-xh-btn sx-pf-quiet" onClick={reportProfile}>REPORT</button>
                    <button type="button" className="sx-xh-btn sx-pf-quiet" onClick={blockProfile}>BLOCK</button>
                  </div>
                </>
              )}
            </div>
            <div className="sx-pf-stats" role="group" aria-label="Profile statistics">
              <button type="button" className="sx-pf-stat sx-pf-stat--link" onClick={() => setDialog('followers')}>
                <span className="sx-pf-stat-value">{formatCompactCount(profile.follower_count)}</span>
                <span className="sx-pf-stat-label">FOLLOWERS</span>
              </button>
              <button type="button" className="sx-pf-stat sx-pf-stat--link" onClick={() => setDialog('following')}>
                <span className="sx-pf-stat-value">{formatCompactCount(profile.following_count)}</span>
                <span className="sx-pf-stat-label">FOLLOWING</span>
              </button>
              <div className="sx-pf-stat">
                <span className="sx-pf-stat-value sx-pf-stat-value--accent">{formatCompactCount(profile.like_count)}</span>
                <span className="sx-pf-stat-label">LIKES</span>
              </div>
              <div className="sx-pf-stat">
                <span className="sx-pf-stat-value">{formatCompactCount(profile.post_count)}</span>
                <span className="sx-pf-stat-label">POSTS</span>
              </div>
            </div>
          </section>

          {(highlights.length || (profile.is_me && packCreationEnabled)) ? (
            <section className="sx-pf-highlights" aria-label="Highlighted Reel Packs">
              <div className="sx-pf-section-head">
                <h2><span aria-hidden="true" />HIGHLIGHTED REEL PACKS</h2>
                {highlights.length ? (
                  <button type="button" onClick={() => selectTab('packs')}>VIEW ALL ({highlights.length}) →</button>
                ) : null}
              </div>
              <div className="sx-pf-highlight-row">
                {highlights.slice(0, HIGHLIGHT_LIMIT).map((pack) => {
                  const cover = highlightCover(pack);
                  return (
                    <button key={pack.id} type="button" className="sx-pf-highlight" onClick={() => navigate('/packs/' + encodeURIComponent(pack.id))} title={pack.title}>
                      <span className="sx-pf-highlight-cover">
                        {cover ? <img src={cover} alt="" loading="lazy" /> : <b>{(pack.title || 'PACK').slice(0, 4).toUpperCase()}</b>}
                        {pack.reel_count ? <small>{pack.reel_count}</small> : null}
                      </span>
                      <span className="sx-pf-highlight-title">{pack.title}</span>
                    </button>
                  );
                })}
                {profile.is_me && packCreationEnabled ? (
                  <button type="button" className="sx-pf-highlight sx-pf-highlight--new" onClick={() => navigate('/packs/new')}>
                    <span className="sx-pf-highlight-cover"><b aria-hidden="true">+</b></span>
                    <span className="sx-pf-highlight-title">NEW PACK</span>
                  </button>
                ) : null}
              </div>
            </section>
          ) : null}

          <div className="sx-pf-controls">
            <Tabs
              className="sx-pf-tabs"
              ariaLabel="Profile content"
              tabs={TABS.filter(([value]) => value !== 'packs' || packDiscoveryEnabled || profile.is_me).concat(profile.is_me ? [['saved', 'SAVED']] : []).map(([value, label]) => ({ value, label }))}
              value={tab}
              onChange={selectTab}
            />
            {!packGrid && tab !== 'saved' ? (
              <div className="sx-pf-tools">
                <label className="sx-xh-ctl">
                  <span className="sx-xh-ctl-label">SORT:</span>
                  <select className="sx-pf-select" value={sort} onChange={(event) => setSort(event.target.value)} aria-label="Sort posts">
                    {SORTS.map((row) => <option key={row.value} value={row.value}>{row.label}</option>)}
                  </select>
                </label>
                <DensityToggle value={density} onChange={setDensity} />
              </div>
            ) : null}
          </div>

          {tab === 'saved' ? (
            <div className="sx-pf-private" role="note">
              <span>PRIVATE · ONLY YOU CAN SEE WHAT YOU SAVE</span>
            </div>
          ) : null}

          {tab === 'saved' ? (
            <Tabs
              className="sx-profile-saved-tabs"
              ariaLabel="Saved content type"
              tabs={[{ value: 'reels', label: 'REELS' }, { value: 'packs', label: 'PACKS' }]}
              value={savedKind}
              onChange={selectSavedKind}
            />
          ) : null}

          {profile.is_me && tab === 'packs' && packCreationEnabled ? (
            <div className="sx-profile-pack-create">
              <Button variant="primary" onClick={() => navigate('/packs/new')}>+ CREATE REEL PACK</Button>
            </div>
          ) : null}

          {profile.is_me && pending.length && !packGrid && tab !== 'saved' ? (
            <ul className="sx-pf-pending" aria-label="Not published yet">
              {pending.map((post) => (
                <li key={post.id} className={post.processing ? '' : 'sx-pf-pending-failed'}>
                  <span className="sx-pf-pending-state">{post.processing ? 'GETTING READY' : 'FAILED'}</span>
                  <strong>{post.title || 'Untitled'}</strong>
                  <span className="sx-pf-pending-note">
                    {post.processing
                      ? 'Getting ready… Only you see it until it goes live.'
                      : 'Couldn’t prepare this video. Upload it again.'}
                  </span>
                  <Button onClick={() => deletePending(post)} disabled={actionBusy === post.id} aria-label={`Delete ${post.title || 'Untitled'}`}>DELETE</Button>
                </li>
              ))}
            </ul>
          ) : null}

          {previewMessage && !packGrid ? <Mono>{previewMessage}</Mono> : null}
          {error ? <div className="sx-error-box" role="alert">{error}</div> : null}
          {loading ? (
            <ExploreGridSkeleton label={packGrid ? 'Loading Reel Packs' : 'Loading profile posts'} />
          ) : postsError ? (
            <LoadFailed title={packGrid ? 'CAN’T LOAD REEL PACKS' : 'CAN’T LOAD POSTS'} error={postsError} onRetry={() => loadPosts()} />
          ) : items.length ? (
            <>
              <div ref={masonryRef} className={packGrid ? 'sx-pack-grid' : gridClassName(density) + ' sx-profile-grid'}>
                {(packGrid ? items : galleryItems).map((item) => (
                  packGrid ? (
                    <PackTile
                      key={item.id}
                      pack={item}
                      onOpen={(pack) => navigate('/packs/' + encodeURIComponent(pack.id))}
                      onShare={(target) => messaging.openShare(target)}
                      onChanged={updatePack}
                      ownerActions={profile.is_me && tab === 'packs'}
                      source={tab === 'saved' ? 'saved_packs' : 'profile_packs'}
                    />
                  ) : (
                    <ExploreTile
                      key={item.id}
                      video={item}
                      onOpen={openPost}
                      onShare={(post) => messaging.openShare({ ...post, kind: 'reel' })}
                      onEdit={item.viewer_state?.can_edit ? beginEditPost : undefined}
                      onDelete={item.viewer_state?.can_edit && actionBusy !== item.id ? deletePost : undefined}
                    />
                  )
                ))}
              </div>
              {cursor ? (
                <div className="sx-pf-more">
                  <button type="button" className="sx-pf-more-btn" disabled={loadingMore} onClick={() => loadPosts(cursor, true)}>
                    {loadingMore ? 'LOADING…' : '[ LOAD MORE ]'}
                  </button>
                </div>
              ) : null}
              <div className="sx-pf-end">{'END OF LIST · ' + items.length + ' SHOWN' + (cursor ? ' · MORE AVAILABLE' : '')}</div>
            </>
          ) : (
            <EmptyState
              title={tab === 'saved' ? `NO SAVED ${savedKind.toUpperCase()}` : tab === 'packs' ? 'NO REEL PACKS YET' : 'NO POSTS YET'}
              text={savedPacks
                ? 'Packs you save will appear here. Saving a pack never saves its individual reels.'
                : tab === 'saved' ? 'Reels and photos you save will appear here. Only you can see them.'
                : profile.is_me ? 'Published images, reels, and Reel Packs will appear here.' : 'This creator has not published anything in this category.'}
            />
          )}

          {editing ? (
            <Dialog className="sx-modal-backdrop" aria-label="Edit post" onClose={() => setEditing(null)}>
              <section className="sx-people-dialog sx-post-editor">
                <div className="sx-people-dialog-head">
                  <strong>EDIT POST</strong>
                  <IconButton variant="plain" label="Close" data-dialog-close onClick={() => setEditing(null)}>×</IconButton>
                </div>
                <div className="sx-post-editor-fields">
                  <Field label="TITLE">
                    <input className="sx-input" maxLength={100} value={editForm.title} onChange={(event) => setEditForm({ ...editForm, title: event.target.value })} />
                  </Field>
                  <Field label="CAPTION">
                    <textarea className="sx-textarea" maxLength={2200} value={editForm.caption} onChange={(event) => setEditForm({ ...editForm, caption: event.target.value })} />
                  </Field>
                  <Field label="TAGS (COMMA SEPARATED, MAX 5)">
                    <input className="sx-input" value={editForm.tags} onChange={(event) => setEditForm({ ...editForm, tags: event.target.value })} />
                  </Field>
                  <div className="sx-studio-field">
                    <span className="sx-label">VR VIEW</span>
                    <VrViewPicker
                      value={editForm}
                      onChange={(view) => setEditForm({ ...editForm, ...view })}
                      frames={editing.images?.length ? editing.images : [editing]}
                      suggested={suggestedStereo(editing.width, editing.height, editForm.projection)}
                    />
                  </div>
                  <div className="sx-studio-field">
                    <ToggleRow
                      label="PRIVATE POST"
                      checked={editForm.visibility === 'private'}
                      onChange={(on) => setEditForm({ ...editForm, visibility: on ? 'private' : 'public' })}
                    />
                    {editForm.visibility === 'private' ? <Mono>Only you and anyone with the link can see it.</Mono> : null}
                  </div>
                  <div className="sx-studio-field">
                    <ToggleRow
                      label="ALLOW COMMENTS"
                      checked={editForm.comments_enabled}
                      onChange={(on) => setEditForm({ ...editForm, comments_enabled: on })}
                    />
                    {editForm.comments_enabled ? null : <Mono>Nobody can comment. Existing comments are hidden until you turn this back on.</Mono>}
                  </div>
                  {editError ? <div className="sx-error-box" role="alert">{editError}</div> : null}
                  <div className="sx-profile-actions">
                    <Button onClick={() => setEditing(null)}>CANCEL</Button>
                    <Button variant="primary" loading={actionBusy === editing.id} disabled={actionBusy === editing.id} onClick={saveEditedPost}>SAVE POST</Button>
                  </div>
                </div>
              </section>
            </Dialog>
          ) : null}

          {reportOpen ? (
            <ReportDialog title={'REPORT @' + profile.username.toUpperCase()} onSubmit={submitProfileReport} onClose={() => setReportOpen(false)} />
          ) : null}

          {dialog ? <PeopleDialog title={dialog.toUpperCase()} username={profile.username} kind={dialog} onClose={() => setDialog('')} /> : null}
        </>
      ) : (
        <ExploreGridSkeleton label="Loading profile" />
      )}
    </div>
  );
}
